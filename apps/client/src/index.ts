import {
  BASE_CHAIN_ID,
  DEFAULT_FLASHBLOCKS_SCAN_DUAL_READ,
  DEFAULT_FLASHBLOCKS_SECONDARY_READ_TIMEOUT_MS,
  MARKETS_FETCHING_COOLDOWN_PERIOD,
  POSITION_LIQUIDATION_COOLDOWN_ENABLED,
  POSITION_LIQUIDATION_COOLDOWN_PERIOD,
  type ChainConfig,
} from "@morpho-blue-liquidation-bot/config";
import type { DataProvider } from "@morpho-blue-liquidation-bot/data-providers";
import { createLiquidityVenue } from "@morpho-blue-liquidation-bot/liquidity-venues";
import { createPricer } from "@morpho-blue-liquidation-bot/pricers";
import { createPublicClient, createWalletClient, Hex, http, webSocket } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { getBalance, getCode, watchBlocks } from "viem/actions";

import { LiquidationBot, type LiquidationBotInputs } from "./bot";
import { FlashblocksRaceRunner, PendingCandidateScanner } from "./flashblocks";
import { setHealthProbe } from "./health";
import {
  MarketsFetchingCooldownMechanism,
  PositionLiquidationCooldownMechanism,
} from "./utils/cooldownMechanisms";
import {
  createLiquidationReportRuntime,
  startWithLiquidationReports,
} from "./utils/liquidationReportRuntime";
import { PendingHeadTracker } from "./utils/pendingFreshness";
import { ProviderQuotaCircuit, quotaAwareHttp } from "./utils/providerQuotaCircuit";
import { createRpcFetchWithBodyDeadline } from "./utils/rpcFetchDeadline";
import { isProviderQuotaReady, rpcEndpointHost } from "./utils/rpcObservability";
import { StandardBlockWatcher } from "./utils/standardBlockWatcher";

export const launchBot = async (config: ChainConfig, dataProvider: DataProvider) => {
  if (config.chainId !== BASE_CHAIN_ID) {
    throw new Error(`This safety profile only supports Base (chainId ${BASE_CHAIN_ID})`);
  }

  const logTag = `[${config.chain.name} client]: `;
  const executionRpcUrl =
    config.flashblocks.enabled && config.flashblocks.pendingRpcUrl
      ? config.flashblocks.pendingRpcUrl
      : config.rpcUrl;
  const publicFallbackRpcUrl =
    config.flashblocks.fallbackRpcUrl ?? config.chain.rpcUrls.default.http[0];
  const quotaCircuit = new ProviderQuotaCircuit();
  const broadcastRpcUrls = [
    executionRpcUrl,
    publicFallbackRpcUrl,
    config.rpcUrl,
    ...config.flashblocks.broadcastRpcUrls,
  ].filter((url): url is string => typeof url === "string" && url.length > 0);

  const client = createWalletClient({
    chain: config.chain,
    transport: quotaAwareHttp(executionRpcUrl, publicFallbackRpcUrl, quotaCircuit),
    account: privateKeyToAccount(config.liquidationPrivateKey),
  });
  if (config.safety.liveTrading) {
    const [executorCode, nativeBalance] = await Promise.all([
      getCode(client, { address: config.executorAddress }),
      getBalance(client, { address: client.account.address }),
    ]);
    if (!executorCode || executorCode === "0x") {
      throw new Error(
        `[LIVE readiness] executor ${config.executorAddress} has no deployed bytecode`,
      );
    }
    if (nativeBalance === 0n) {
      throw new Error(`[LIVE readiness] EOA ${client.account.address} has no Base ETH for gas`);
    }
  }

  // LIQUIDITY VENUES
  const liquidityVenues = config.liquidityVenues.map((liquidityVenueName) =>
    createLiquidityVenue(liquidityVenueName),
  );

  // PRICERS
  const pricers = config.pricers
    ? config.pricers.map((pricerName) => createPricer(pricerName))
    : undefined;

  // FlASHBOTS

  let flashbotAccount = undefined;
  if (config.useFlashbots) {
    const flashbotsPrivateKey = process.env.FLASHBOTS_PRIVATE_KEY;

    if (flashbotsPrivateKey === undefined) {
      throw new Error(`${logTag} FLASHBOTS_PRIVATE_KEY is not set`);
    }

    flashbotAccount = privateKeyToAccount(process.env.FLASHBOTS_PRIVATE_KEY as Hex);
  }

  let positionLiquidationCooldownMechanism = undefined;
  if (POSITION_LIQUIDATION_COOLDOWN_ENABLED) {
    positionLiquidationCooldownMechanism = new PositionLiquidationCooldownMechanism(
      POSITION_LIQUIDATION_COOLDOWN_PERIOD,
      config.safety.liveTrading ? process.env.POSITION_FAILURE_STATE_PATH : undefined,
    );
  }

  const marketsFetchingCooldownMechanism = new MarketsFetchingCooldownMechanism(
    MARKETS_FETCHING_COOLDOWN_PERIOD,
  );

  // REPORTS: live-only. The queue starts stopped (no report disk, HTTP, or
  // timers) and is started only after trading itself has started.
  const reportRuntime = createLiquidationReportRuntime({
    settings: config.liquidationReports,
    liveTrading: config.safety.liveTrading,
    client,
    pricers,
    wNative: config.wNative,
  });

  // One head marker for scanning and simulation: neither may act on state older
  // than something the other has already observed.
  const pendingHeadTracker = new PendingHeadTracker();
  const inputs: LiquidationBotInputs = {
    logTag,
    chainId: config.chainId,
    client,
    wNative: config.wNative,
    vaultWhitelist: config.vaultWhitelist,
    additionalMarketsWhitelist: config.additionalMarketsWhitelist,
    executorAddress: config.executorAddress,
    treasuryAddress: config.treasuryAddress ?? client.account.address,
    dataProvider,
    liquidityVenues,
    pricers,
    marketsFetchingCooldownMechanism,
    positionLiquidationCooldownMechanism,
    flashbotAccount,
    safety: config.safety,
    priceCacheMs: config.flashblocks.priceCacheMs,
    // Detection and simulation can move permanently to the public fallback
    // after a terminal quota response. Raw transaction fan-out must include
    // the same endpoint or recovery would stop immediately before submission.
    broadcastRpcUrls,
    broadcastTimeoutMs: config.flashblocks.broadcastTimeoutMs,
    priorityFeeMultiplier: config.flashblocks.priorityFeeMultiplier,
    minPriorityFeeGwei: config.flashblocks.minPriorityFeeGwei,
    maxPriorityFeeGwei: config.flashblocks.maxPriorityFeeGwei,
    pendingHeadTracker,
    maxPendingLagSeconds: config.flashblocks.maxPendingLagSeconds,
    pendingFreshnessAttempts: config.flashblocks.pendingFreshnessAttempts,
    pendingBlockTolerance: config.flashblocks.pendingBlockTolerance,
    liquidationReporter: reportRuntime?.reporter,
  };

  const bot = new LiquidationBot(inputs);
  const mode = config.safety.liveTrading ? "LIVE" : "DRY-RUN";
  console.log(`${logTag}[教学][启动] 模式=${mode}，chainId=${config.chainId}`);
  const liquidationExecutionMode = config.safety.executionMode ?? "simulated";
  console.log(
    liquidationExecutionMode === "direct"
      ? `${logTag}[教学][启动] 清算执行模式=direct DIRECT_GAS_LIMIT=${config.safety.directGasLimit ?? "missing"} DIRECT_FAST_PATH=${config.safety.directFastPath === true} DIRECT_ALLOW_GAS_LOSS=${config.safety.directAllowGasLoss === true} FIXED_PATHS=${Object.keys(config.safety.directFixedPaths ?? {}).length}：不做整笔交易预模拟；保留链上偿还约束；费用为估算，回滚仍付gas。`
      : `${logTag}[教学][启动] 清算执行模式=simulated：签名前做整笔 pending 预模拟。`,
  );
  console.log(
    `${logTag}[教学][启动] EOA=${client.account.address} executor=${config.executorAddress} treasury=${inputs.treasuryAddress}`,
  );
  console.log(
    `${logTag}[教学][RPC] configuredHost=${rpcEndpointHost(config.rpcUrl)} executionHost=${rpcEndpointHost(executionRpcUrl)} fallbackHost=${rpcEndpointHost(publicFallbackRpcUrl)} broadcastHosts=${[...new Set(broadcastRpcUrls.map(rpcEndpointHost))].join(",")}`,
  );
  console.log(
    `${logTag}[教学][启动] markets=${config.additionalMarketsWhitelist.join(",")} assets=${config.safety.allowedAssets.join(",")}`,
  );
  console.log(
    `${logTag}[教学][风控] MAX_REPAY_USD=${config.safety.maxRepayUsd} MIN_LIQUIDATION_REPAY_USD=${config.safety.minRepayUsd ?? 0} FAILURE_BACKOFF=5m/30m/24h FAILURE_STATE_PERSISTED=${Boolean(config.safety.liveTrading && process.env.POSITION_FAILURE_STATE_PATH)} MIN_NET_PROFIT_USD=${config.safety.minNetProfitUsd} MAX_GAS_USD=${config.safety.maxGasUsd} MARKET_MAX_REPAY_USD=${JSON.stringify(config.safety.marketMaxRepayUsd ?? {})} FLASHBLOCKS_MAX_CANDIDATES=${config.flashblocks.maxCandidates}`,
  );
  console.log(
    `${logTag}[Flashblocks][竞价上限] multiplier=${config.flashblocks.priorityFeeMultiplier} minTip=${config.flashblocks.minPriorityFeeGwei}gwei maxTip=${config.flashblocks.maxPriorityFeeGwei}gwei broadcastEndpoints=${new Set(broadcastRpcUrls).size}`,
  );
  console.log(
    `${logTag}[Flashblocks][新鲜度] maxPendingLagS=${config.flashblocks.maxPendingLagSeconds ?? "default"} blockTolerance=${config.flashblocks.pendingBlockTolerance ?? "default"} scanReads=${config.flashblocks.scanFreshnessAttempts ?? "default"} simulationReads=${config.flashblocks.pendingFreshnessAttempts ?? "default"}`,
  );
  console.warn(
    `${logTag}[教学][API警告] Morpho API 仅用于发现候选；市场参数、资产白名单和交易模拟以链上结果为准。`,
  );
  if (!config.safety.liveTrading) {
    console.log(`${logTag}[教学][DRY-RUN] LIVE_TRADING=false：不会广播任何清算交易。`);
  } else {
    console.warn(`${logTag}[教学][LIVE] 已启用真实交易广播。`);
  }

  if (config.flashblocks.enabled) {
    if (config.flashblocks.wsSubscription !== "httpPolling" && !config.flashblocks.wsUrl) {
      throw new Error("Flashblocks is enabled but no WebSocket URL was configured");
    }
    const headClient = createPublicClient({
      chain: config.chain,
      transport:
        config.flashblocks.wsSubscription === "httpPolling"
          ? http(executionRpcUrl, {
              fetchFn: createRpcFetchWithBodyDeadline(10_000),
            })
          : webSocket(config.flashblocks.wsUrl, {
              reconnect: true,
              retryCount: 5,
              timeout: 10_000,
            }),
    });
    // A second, independent provider for scan reads. The public fallback is
    // already trusted for recovery; reading it in parallel costs each provider
    // nothing extra and replaces a lagging primary snapshot with a current one.
    const scanDualRead = config.flashblocks.scanDualRead ?? DEFAULT_FLASHBLOCKS_SCAN_DUAL_READ;
    const secondaryReadTimeoutMs =
      config.flashblocks.secondaryReadTimeoutMs ?? DEFAULT_FLASHBLOCKS_SECONDARY_READ_TIMEOUT_MS;
    const secondaryReadClient =
      scanDualRead && publicFallbackRpcUrl && publicFallbackRpcUrl !== executionRpcUrl
        ? createPublicClient({
            chain: config.chain,
            transport: http(publicFallbackRpcUrl, {
              retryCount: 0,
              timeout: secondaryReadTimeoutMs,
              fetchFn: createRpcFetchWithBodyDeadline(secondaryReadTimeoutMs),
            }),
          })
        : undefined;
    console.log(
      `${logTag}[Flashblocks][双读] ${secondaryReadClient ? `enabled secondaryHost=${rpcEndpointHost(publicFallbackRpcUrl)}` : "disabled"} staleGraceMs=${config.flashblocks.scanStaleGraceMs ?? "default"} readDeadlineMs=${config.flashblocks.scanReadDeadlineMs ?? "default"}`,
    );
    const scanner = new PendingCandidateScanner(
      logTag,
      config.chainId,
      client,
      dataProvider,
      config.additionalMarketsWhitelist,
      config.flashblocks,
      () => {
        if (quotaCircuit.isOpen || !quotaCircuit.pendingStateRecovery.recover()) return false;
        console.warn(
          `${logTag}[Flashblocks][状态切换] unusable pending metadata; retrying one complete snapshot on the fallback RPC, primary cooldown=30000ms`,
        );
        return true;
      },
      pendingHeadTracker,
      secondaryReadClient,
    );
    const runner = new FlashblocksRaceRunner(
      logTag,
      headClient,
      scanner,
      bot,
      config.flashblocks,
      quotaCircuit,
    );
    await startWithLiquidationReports(reportRuntime, runner, async () => {
      await bot.warmFastPath();
      await runner.start();
    });
    setHealthProbe(() => {
      const snapshot = runner.snapshot();
      const providerQuotaCircuit = quotaCircuit.snapshot();
      const maxScanAgeMs = Math.max(15_000, config.flashblocks.idleScanIntervalMs * 3);
      const maxCacheAgeMs = Math.max(30_000, config.flashblocks.candidateRefreshMs * 3);
      const gasFunding = bot.gasFundingStatus();
      const ready =
        gasFunding.ready &&
        isProviderQuotaReady(providerQuotaCircuit) &&
        snapshot.running &&
        snapshot.wsConnected &&
        snapshot.subscriptionsReady &&
        snapshot.consecutiveFailures < 5 &&
        !snapshot.executionOverdue &&
        snapshot.consecutiveExecutionFailures < 5 &&
        snapshot.lastScanAgeMs !== undefined &&
        snapshot.lastScanAgeMs <= maxScanAgeMs &&
        snapshot.candidateCacheAgeMs !== undefined &&
        snapshot.candidateCacheAgeMs <= maxCacheAgeMs;
      return {
        ready,
        mode: "flashblocks" as const,
        details: { ...snapshot, providerQuotaCircuit, gasFunding },
      };
    });
    return runner;
  }

  const blockInterval = config.blockInterval ?? 1;
  const watcher = new StandardBlockWatcher({
    logTag,
    blockInterval,
    subscribe: ({ onBlock, onError }) =>
      watchBlocks(client, {
        onBlock,
        onError,
      }),
    run: () => bot.run(),
  });

  await startWithLiquidationReports(reportRuntime, watcher, async () => {
    await bot.warmFastPath();
    watcher.start();
  });
  setHealthProbe(() => {
    const snapshot = watcher.snapshot();
    const providerQuotaCircuit = quotaCircuit.snapshot();
    const now = Date.now();
    const lastBlockAgeMs =
      snapshot.lastBlockAtMs === undefined ? undefined : now - snapshot.lastBlockAtMs;
    const lastSuccessfulRunAgeMs =
      snapshot.lastSuccessfulRunAtMs === undefined
        ? undefined
        : now - snapshot.lastSuccessfulRunAtMs;
    const gasFunding = bot.gasFundingStatus();
    const ready =
      gasFunding.ready &&
      isProviderQuotaReady(providerQuotaCircuit) &&
      snapshot.activeWatchers === 1 &&
      snapshot.consecutivePollingErrors < 5 &&
      lastBlockAgeMs !== undefined &&
      lastBlockAgeMs <= 10_000 &&
      lastSuccessfulRunAgeMs !== undefined &&
      lastSuccessfulRunAgeMs <= 120_000;
    return {
      ready,
      mode: "standard" as const,
      details: {
        ...snapshot,
        lastBlockAgeMs,
        lastSuccessfulRunAgeMs,
        providerQuotaCircuit,
        gasFunding,
      },
    };
  });
  return watcher;
};
