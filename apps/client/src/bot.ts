import {
  BASE_CHAIN_ID,
  chainConfigs,
  DEFAULT_FLASHBLOCKS_MAX_PENDING_LAG_SECONDS,
  DEFAULT_FLASHBLOCKS_PENDING_BLOCK_TOLERANCE,
  DEFAULT_FLASHBLOCKS_PENDING_FRESHNESS_ATTEMPTS,
  getMarketMaxRepayUsd,
  uniswapV3SwapRouter02Addresses,
  type SafetyLimits,
} from "@morpho-blue-liquidation-bot/config";
import type { DataProvider } from "@morpho-blue-liquidation-bot/data-providers";
import type { LiquidityVenue } from "@morpho-blue-liquidation-bot/liquidity-venues";
import type { Pricer } from "@morpho-blue-liquidation-bot/pricers";
import {
  AccrualPosition,
  ChainAddresses,
  getChainAddresses,
  type IMarketParams,
  MarketUtils,
  type MarketId,
} from "@morpho-org/blue-sdk";
import { fetchMarket } from "@morpho-org/blue-sdk-viem";
import { executorAbi } from "executooor-viem";
import {
  erc20Abi,
  decodeErrorResult,
  encodeFunctionData,
  formatUnits,
  getAddress,
  LocalAccount,
  parseGwei,
  parseAbi,
  parseUnits,
  type Account,
  type Address,
  type BlockTag,
  type Chain,
  type Hex,
  type TransactionSerializedEIP1559,
  type Transport,
  type WalletClient,
  WaitForTransactionReceiptTimeoutError,
} from "viem";
import {
  estimateFeesPerGas,
  getCode,
  getBalance,
  getGasPrice,
  getTransactionCount,
  readContract,
  sendRawTransaction,
  simulateBlocks,
  waitForTransactionReceipt,
} from "viem/actions";
import { estimateL1Fee } from "viem/op-stack";

import { AttemptTiming } from "./utils/attemptTiming.js";
import { selectCompetitiveFees } from "./utils/competitiveFees.js";
import { conciseError } from "./utils/conciseError.js";
import {
  MarketsFetchingCooldownMechanism,
  PositionLiquidationCooldownMechanism,
} from "./utils/cooldownMechanisms.js";
import { dynamicGrossProfitFloorUsd, paddedRebuildFloor } from "./utils/dynamicProfitFloor.js";
import type { ExecutionLease } from "./utils/executionLease.js";
import { GasFundingGuard } from "./utils/gasFunding.js";
import { LiquidationEncoder } from "./utils/LiquidationEncoder.js";
import type {
  LiquidationReportQueue,
  SubmittedLiquidation,
} from "./utils/liquidationReportQueue.js";
import {
  findMaxSeizedAssets,
  usdToAssetAmountDown,
  usdToAssetAmountStrictlyAbove,
  usdToAssetAmountUp,
} from "./utils/liquidationSizing.js";
import { DEFAULT_LIQUIDATION_BUFFER_BPS, WAD, wMulDown } from "./utils/maths.js";
import { MultiRpcBroadcaster } from "./utils/multiRpcBroadcaster.js";
import {
  isFreshPendingSnapshot,
  PendingHeadTracker,
  readFreshest,
  type PendingSnapshotMeta,
} from "./utils/pendingFreshness.js";
import { withReadDeadline } from "./utils/readDeadline.js";
import { formatReceiptFees } from "./utils/receiptFees.js";
import { calculateSimulatedExecutionFee } from "./utils/simulatedFee.js";
import { SubmissionNonceCoordinator } from "./utils/submissionNonce.js";

const REPAY_CAP_HEADROOM_BPS = 9_900n;
// Oracle movement changes repaidShares linearly with collateral price. Keep a
// modest 2% margin beyond the collateral seizure buffer so ordinary pending
// price drift does not turn Morpho's share subtraction into panic 0x11.
const REPAY_SHARES_HEADROOM_BPS = 9_800n;
const BPS = 10_000n;
const PANIC_RETRY_NUMERATOR = 7n;
const PANIC_RETRY_DENOMINATOR = 10n;
// Each recovery gets its own budget: a share-race resize must not use up the
// rebuild that every opportunity needs to encode its fee-based profit floor.
const MAX_PANIC_RESIZES = 2;
const MAX_FLOOR_REBUILDS = 2;
// Direct mode: bounded fee/floor fixpoint rounds. Each round is one L1/operator
// fee-oracle read, never a transaction simulation.
const MAX_DIRECT_FEE_ROUNDS = 3;
// Mirrors apps/config validation so programmatic clients cannot bypass it.
const DIRECT_GAS_LIMIT_MIN = 21_000n;
const DIRECT_GAS_LIMIT_MAX = 5_000_000n;
const DIRECT_FEE_QUOTE_MAX_AGE_MS = 4_000;
// A size envelope, not a cached fee for a different calldata. RLP + signature
// overhead is <512 bytes for the explicit no-access-list EIP-1559 transaction.
const FAST_MAX_CALLDATA_BYTES = 8192;
const fastFeeAbi = parseAbi([
  "function getL1FeeUpperBound(uint256 unsignedTxSize) view returns(uint256)",
  "function getOperatorFee(uint256 gasUsed) view returns(uint256)",
]);
const fastRouterAbi = parseAbi([
  "function exactInput((bytes path,address recipient,uint256 amountIn,uint256 amountOutMinimum) params) payable returns(uint256 amountOut)",
]);
const BACKGROUND_REFRESH_WARN_INTERVAL_MS = 60_000;
// A hung provider must not poison the shared price single-flight indefinitely.
const PRICE_PROVIDER_TIMEOUT_MS = 3_000;
const METADATA_READ_TIMEOUT_MS = 5_000;
const WARMUP_TIMEOUT_MS = 8_000;

type LiquidationCallsBuilder = (
  seizedAssets: bigint,
  minGrossProfitAssets: bigint,
) => Promise<Hex[] | undefined>;

export function isArithmeticPanicData(data: Hex | undefined) {
  if (data === undefined || data === "0x") return false;

  try {
    const decoded = decodeErrorResult({ data });
    return decoded.errorName === "Panic" && decoded.args?.[0] === 17n;
  } catch {
    // Missing or malformed revert data must not trigger a speculative rebuild.
    return false;
  }
}

export function getRepaySharesHeadroomCap(borrowShares: bigint) {
  if (borrowShares <= 0n) return 0n;
  return (borrowShares * REPAY_SHARES_HEADROOM_BPS) / BPS;
}

const operatorFeeAbi = [
  {
    inputs: [{ name: "gasUsed", type: "uint256" }],
    name: "getOperatorFee",
    outputs: [{ name: "", type: "uint256" }],
    stateMutability: "view",
    type: "function",
  },
] as const;

export interface LiquidationBotInputs {
  logTag: string;
  chainId: number;
  client: WalletClient<Transport, Chain, Account>;
  wNative: Address;
  vaultWhitelist: Address[] | "morpho-api";
  additionalMarketsWhitelist: Hex[];
  executorAddress: Address;
  treasuryAddress: Address;
  dataProvider: DataProvider;
  liquidityVenues: LiquidityVenue[];
  safety?: SafetyLimits;
  priceCacheMs?: number;
  broadcastRpcUrls?: string[];
  broadcastTimeoutMs?: number;
  priorityFeeMultiplier?: number;
  minPriorityFeeGwei?: number;
  maxPriorityFeeGwei?: number;
  /** @deprecated Kept only for source compatibility; bad debt never bypasses safety checks. */
  alwaysRealizeBadDebt?: boolean;
  pricers?: Pricer[];
  positionLiquidationCooldownMechanism?: PositionLiquidationCooldownMechanism;
  marketsFetchingCooldownMechanism: MarketsFetchingCooldownMechanism;
  flashbotAccount?: LocalAccount;
  /**
   * Shared with the pending scanner so a simulation never runs on state older
   * than a snapshot the scanner has already acted on.
   */
  pendingHeadTracker?: PendingHeadTracker;
  maxPendingLagSeconds?: number;
  pendingFreshnessAttempts?: number;
  pendingBlockTolerance?: number;
  /**
   * Optional report queue. It receives only broadcast-acknowledged submissions,
   * detached and failure-isolated, so it can never affect execution.
   */
  liquidationReporter?: Pick<LiquidationReportQueue, "track">;
}

interface ProfitMetrics {
  grossProfitUsd: number;
  estimatedGasUsd: number;
  netProfitUsd: number;
}

interface CompetitiveFeeQuote {
  suggestedPriorityFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
  maxFeePerGas: bigint;
  fetchedAt: number;
}

interface LiquidationPlan {
  seizedAssets: bigint;
  expectedRepaidAssets: bigint;
  hardRepayCapAssets: bigint;
  minNetProfitAssets: bigint;
  estimatedRepayUsd: number;
  partial: boolean;
}

/**
 * Direct-mode pre-trade estimate. Not a simulation result: profit is unverified
 * off-chain and enforced only by the atomic on-chain floor; the fee is an
 * estimate, not a guarantee of the actual future fee.
 */
interface DirectExecutionEstimate {
  gasLimit: bigint;
  estimatedFeeWei: bigint;
  estimatedFeeUsd: number;
  requiredFloorAssets: bigint;
  atomicFloorAssets: bigint;
  feeRounds: number;
}

type TxOutcome =
  | { kind: "skipped"; reason: string; metrics?: ProfitMetrics }
  | { kind: "dry-run"; metrics: ProfitMetrics; direct?: undefined }
  | { kind: "dry-run"; metrics?: undefined; direct: DirectExecutionEstimate }
  | {
      kind: "submitted";
      metrics: ProfitMetrics;
      direct?: undefined;
      transactionId: string;
      nonce?: number;
    }
  | {
      kind: "submitted";
      metrics?: undefined;
      direct: DirectExecutionEstimate;
      transactionId: string;
      nonce?: number;
    };

export class LiquidationBot {
  private logTag: string;
  private chainId: number;
  private client: WalletClient<Transport, Chain, Account>;
  private chainAddresses: ChainAddresses;
  private wNative: Address;
  private vaultWhitelist: Address[] | "morpho-api";
  private additionalMarketsWhitelist: Hex[];
  private executorAddress: Address;
  private treasuryAddress: Address;
  private dataProvider: DataProvider;
  private liquidityVenues: LiquidityVenue[];
  private pricers?: Pricer[];
  private positionLiquidationCooldownMechanism?: PositionLiquidationCooldownMechanism;
  private marketsFetchingCooldownMechanism: MarketsFetchingCooldownMechanism;
  private flashbotAccount?: LocalAccount;
  private coveredMarkets: Hex[];
  private safety: SafetyLimits;
  private allowedMarkets: Set<string>;
  private allowedAssets: Set<string>;
  private validatedMarkets: Set<string>;
  private priceCacheMs: number;
  private usdPriceCache = new Map<string, { price: number; fetchedAt: number }>();
  private priceRefreshes = new Map<string, Promise<number | undefined>>();
  private decimalsCache = new Map<string, number>();
  private decimalsRefreshes = new Map<string, Promise<number>>();
  private fastPathWarmup?: Promise<void>;
  private broadcaster?: MultiRpcBroadcaster;
  private priorityFeeMultiplier: number;
  private minPriorityFeePerGas: bigint;
  private maxPriorityFeePerGas: bigint;
  private readonly pendingHeadTracker: PendingHeadTracker;
  private readonly maxPendingLagSeconds: bigint;
  private readonly pendingFreshnessAttempts: number;
  private readonly pendingBlockTolerance: bigint;
  private feeQuote?: CompetitiveFeeQuote;
  private feeQuoteRefresh?: Promise<CompetitiveFeeQuote>;
  private fastFeeEnvelope?: {
    gasLimit: bigint;
    overheadWei: bigint;
    fetchedAt: number;
  };
  private fastFeeRefresh?: Promise<void>;
  private backgroundRefreshWarnings = new Map<string, { lastAt: number; suppressed: number }>();
  private readonly submissionNonce = new SubmissionNonceCoordinator();
  private readonly liquidationReporter: Pick<LiquidationReportQueue, "track"> | undefined;

  constructor(inputs: LiquidationBotInputs) {
    this.logTag = inputs.logTag;
    this.chainId = inputs.chainId;
    this.client = inputs.client;
    this.chainAddresses = getChainAddresses(inputs.chainId);
    this.wNative = inputs.wNative;
    this.vaultWhitelist = inputs.vaultWhitelist;
    this.additionalMarketsWhitelist = inputs.additionalMarketsWhitelist;
    this.executorAddress = inputs.executorAddress;
    this.treasuryAddress = inputs.treasuryAddress;
    this.dataProvider = inputs.dataProvider;
    this.liquidityVenues = inputs.liquidityVenues;
    this.pricers = inputs.pricers;
    this.positionLiquidationCooldownMechanism = inputs.positionLiquidationCooldownMechanism;
    this.marketsFetchingCooldownMechanism = inputs.marketsFetchingCooldownMechanism;
    this.flashbotAccount = inputs.flashbotAccount;
    this.liquidationReporter = inputs.liquidationReporter;
    this.coveredMarkets = [];
    this.safety = inputs.safety ?? {
      liveTrading: false,
      maxRepayUsd: 0,
      minNetProfitUsd: Number.POSITIVE_INFINITY,
      maxGasUsd: 0,
      allowedAssets: [],
    };
    this.allowedMarkets = new Set(
      inputs.additionalMarketsWhitelist.map((marketId) => marketId.toLowerCase()),
    );
    this.allowedAssets = new Set(
      this.safety.allowedAssets.map((asset) => getAddress(asset).toLowerCase()),
    );
    this.validatedMarkets = new Set();
    this.priceCacheMs = inputs.priceCacheMs ?? 10_000;
    if (inputs.broadcastRpcUrls && inputs.broadcastRpcUrls.length > 0) {
      this.broadcaster = new MultiRpcBroadcaster(
        this.client.chain,
        inputs.broadcastRpcUrls,
        inputs.broadcastTimeoutMs ?? 1_500,
      );
    }
    this.priorityFeeMultiplier = inputs.priorityFeeMultiplier ?? 1;
    this.minPriorityFeePerGas = parseGwei(String(inputs.minPriorityFeeGwei ?? 0));
    this.maxPriorityFeePerGas = parseGwei(String(inputs.maxPriorityFeeGwei ?? 100));
    this.pendingHeadTracker = inputs.pendingHeadTracker ?? new PendingHeadTracker();
    this.maxPendingLagSeconds = BigInt(
      inputs.maxPendingLagSeconds ?? DEFAULT_FLASHBLOCKS_MAX_PENDING_LAG_SECONDS,
    );
    this.pendingFreshnessAttempts =
      inputs.pendingFreshnessAttempts ?? DEFAULT_FLASHBLOCKS_PENDING_FRESHNESS_ATTEMPTS;
    this.pendingBlockTolerance = BigInt(
      inputs.pendingBlockTolerance ?? DEFAULT_FLASHBLOCKS_PENDING_BLOCK_TOLERANCE,
    );
  }

  private nativeGasFunding?: GasFundingGuard;

  private get gasFundingGuard() {
    return (this.nativeGasFunding ??= new GasFundingGuard(() =>
      getBalance(this.client, { address: this.client.account.address, blockTag: "pending" }),
    ));
  }

  gasFundingStatus() {
    if (!this.safety.liveTrading) return { ready: true, state: "dry-run" as const };
    return this.gasFundingGuard.snapshot();
  }

  private async checkGasFunding(requiredWei?: bigint) {
    return this.gasFundingGuard.check(
      requiredWei,
      this.safety.directFastPath === true && requiredWei === undefined,
    );
  }

  async run() {
    // StandardBlockWatcher has no warmup timer. Refresh even without eligible
    // positions, so failed/stale funding observations can recover after funding.
    if (this.safety.liveTrading) {
      const checkedAt = this.gasFundingGuard.snapshot().checkedAt;
      const age = checkedAt === undefined ? Infinity : Date.now() - checkedAt;
      if (age < 0 || age >= 30_000) await this.checkGasFunding();
    }
    await this.fetchMarkets();

    const { liquidatablePositions, preLiquidatablePositions } =
      await this.dataProvider.fetchLiquidatablePositions(this.client, this.coveredMarkets);

    await this.runPositions(liquidatablePositions);
    if (preLiquidatablePositions.length > 0) {
      // The standard Morpho path below has exact sizing, a hard repayment
      // allowance, and an atomic profit floor. Pre-liquidation contracts have
      // different repayment semantics, so fail closed instead of silently
      // bypassing those protections if a future provider starts returning them.
      console.warn(
        `${this.logTag}[教学][安全跳过] pre-liquidation support is disabled (${preLiquidatablePositions.length} position(s))`,
      );
    }
  }

  async runPositions(
    positions: AccrualPosition[],
    blockTag?: BlockTag,
    lease?: ExecutionLease,
    snapshotMeta?: PendingSnapshotMeta,
  ) {
    lease?.setPhase("market-refresh");
    await this.fetchMarkets();
    lease?.assertActive();

    // A price move can make several accounts liquidatable in the same Flashblock.
    // Rank by executable repay value so dust positions cannot delay the valuable
    // opportunity. The price lookup is normally served by the warmed cache.
    lease?.setPhase("ranking");
    const candidates = await Promise.all(
      positions.map(async (position, index) => {
        try {
          const fullSeizable = position.seizableCollateral ?? 0n;
          const safeSeizable = this.decreaseSeizableCollateral(
            fullSeizable,
            fullSeizable === position.collateral,
          );
          const repayUsd =
            safeSeizable > 0n ? await this.estimateRepayUsd(position, safeSeizable) : undefined;
          return {
            position,
            index,
            executableRepayUsd:
              repayUsd === undefined ? -1 : Math.min(repayUsd, this.maxRepayUsdFor(position)),
          };
        } catch (error) {
          console.error(`${this.logTag}Failed to rank ${position.user}: ${conciseError(error)}`);
          return undefined;
        }
      }),
    );
    lease?.assertActive();
    const ranked = candidates.filter((candidate) => candidate !== undefined);
    ranked.sort((a, b) => b.executableRepayUsd - a.executableRepayUsd || a.index - b.index);

    // A single EOA submits transactions sequentially to avoid nonce races and to make
    // each teaching log correspond to one complete decision.
    for (const { position } of ranked) {
      lease?.assertActive();
      try {
        // Real scan metadata is forwarded only when known so the simulated-mode
        // call shape is unchanged; direct mode requires it.
        if (snapshotMeta) await this.liquidate(position, blockTag, lease, snapshotMeta);
        else if (lease) await this.liquidate(position, blockTag, lease);
        else await this.liquidate(position, blockTag);
      } catch (error) {
        // Validation and sizing use independent RPC reads before handleTx's
        // catch. One failed account must not discard the remaining batch.
        console.error(
          `${this.logTag}Failed to prepare liquidation for ${position.user}: ${conciseError(error)}`,
        );
      }
    }
  }

  async warmFastPath() {
    // A slow provider must not make interval-driven warmups pile up. Only
    // immutable route metadata is warmed; executable quotes stay pending/amount-specific.
    if (this.fastPathWarmup) return this.fastPathWarmup;
    this.fastPathWarmup = withReadDeadline(
      () => this.refreshFastPath(),
      WARMUP_TIMEOUT_MS,
      "read-only fast-path warmup",
    ).finally(() => {
      this.fastPathWarmup = undefined;
    });
    return this.fastPathWarmup;
  }

  private async refreshFastPath() {
    await this.fetchMarkets();

    const warmMarket = async (marketId: Hex) => {
      try {
        const market = await fetchMarket(marketId as MarketId, this.client, {
          chainId: this.chainId,
          deployless: false,
        });
        if (!(await this.validateMarket(market.params))) return;

        const warmed = await Promise.allSettled([
          ...this.liquidityVenues
            .filter(() => !this.safety.directFastPath)
            .map(async (venue) => {
              try {
                // A wrapper reporting support is not necessarily the final swap.
                // Warm every adapter, using isolated encoders and no convert calls.
                await venue.supportsRoute(
                  new LiquidationEncoder(this.executorAddress, this.client),
                  getAddress(market.params.collateralToken),
                  getAddress(market.params.loanToken),
                );
              } catch (error) {
                console.warn(
                  `${this.logTag}[Flashblocks][路由预热失败] market=${marketId} venue=${venue.constructor.name}: ${conciseError(error)}`,
                );
              }
            }),
          ...(this.pricers?.length
            ? [
                this.refreshUsdPrice(getAddress(market.params.loanToken), this.pricers),
                this.refreshUsdPrice(this.wNative, this.pricers),
                this.getDecimals(getAddress(market.params.loanToken)),
                this.getDecimals(this.wNative),
              ]
            : []),
        ]);
        for (const result of warmed) {
          if (result.status === "rejected") throw result.reason;
        }
      } catch (error) {
        console.warn(
          `${this.logTag}[Flashblocks][预热失败] market=${marketId}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    };
    // Bound metadata concurrency rather than serializing all markets or
    // flooding the provider when the allowlist grows.
    const markets = this.coveredMarkets.values();
    const results = await Promise.allSettled([
      ...Array.from({ length: Math.min(4, this.coveredMarkets.length) }, async () => {
        for (const marketId of markets) await warmMarket(marketId);
      }),
      this.warmFeeQuote(),
      this.safety.liveTrading ? this.refreshSubmissionNonce() : Promise.resolve(),
      this.safety.liveTrading ? this.checkGasFunding() : Promise.resolve(),
    ]);
    for (const result of results) {
      if (result.status === "rejected") throw result.reason;
    }
  }

  get usesDirectFastPath() {
    return this.safety.directFastPath === true;
  }

  async warmFeeQuote() {
    // The fixed-path hot path never waits for price APIs. Keep already-discovered
    // loan/native prices fresh independently of the heavier market warmup timer.
    if (this.safety.directFastPath && this.pricers?.length) {
      for (const [asset, cached] of this.usdPriceCache) {
        if (Date.now() - cached.fetchedAt >= this.priceCacheMs) {
          void this.refreshUsdPrice(getAddress(asset), this.pricers).catch((error: unknown) => {
            this.warnBackgroundRefresh(`fast-price:${asset}`, conciseError(error));
          });
        }
      }
    }
    await Promise.all([
      this.refreshFeeQuote(),
      this.safety.directFastPath ? this.warmDirectFeeEnvelope() : Promise.resolve(),
      this.safety.directFastPath &&
      this.safety.liveTrading &&
      Date.now() - (this.gasFundingGuard.snapshot().checkedAt ?? 0) >= 10_000
        ? this.checkGasFunding()
        : Promise.resolve(),
    ]);
    // The warmed envelope already supplies the next transaction's gas funding
    // requirement; publish readiness without waiting for the first opportunity.
    if (
      this.safety.directFastPath &&
      this.safety.liveTrading &&
      this.feeQuote &&
      this.fastFeeEnvelope
    ) {
      const now = Date.now();
      if (
        now - this.feeQuote.fetchedAt >= 0 &&
        now - this.feeQuote.fetchedAt < DIRECT_FEE_QUOTE_MAX_AGE_MS &&
        now - this.fastFeeEnvelope.fetchedAt >= 0 &&
        now - this.fastFeeEnvelope.fetchedAt < DIRECT_FEE_QUOTE_MAX_AGE_MS
      ) {
        this.gasFundingGuard.cachedCheck(
          this.fastFeeEnvelope.gasLimit * this.feeQuote.maxFeePerGas +
            this.fastFeeEnvelope.overheadWei,
        );
      }
    }
  }

  private async warmDirectFeeEnvelope() {
    if (this.fastFeeRefresh) return this.fastFeeRefresh;
    const gasLimit = this.safety.directGasLimit;
    const config = this.client.chain.contracts?.gasPriceOracle;
    if (!gasLimit || !config || !("address" in config))
      throw new Error("direct fee oracle missing");
    const startedAt = Date.now();
    this.fastFeeRefresh = (async () => {
      const [l1, operator] = await withReadDeadline(
        () =>
          Promise.all([
            readContract(this.client, {
              address: config.address,
              abi: fastFeeAbi,
              functionName: "getL1FeeUpperBound",
              args: [BigInt(FAST_MAX_CALLDATA_BYTES + 512)],
              blockTag: "pending",
            }),
            readContract(this.client, {
              address: config.address,
              abi: fastFeeAbi,
              functionName: "getOperatorFee",
              args: [gasLimit],
              blockTag: "pending",
            }),
          ]),
        METADATA_READ_TIMEOUT_MS,
        "fee envelope read",
      );
      // Bound at observation time; future L1/operator changes remain an estimate,
      // just as in the old per-transaction fee oracle. Keep extra headroom + TTL.
      this.fastFeeEnvelope = {
        gasLimit,
        overheadWei: ((l1 + operator) * 125n + 99n) / 100n,
        fetchedAt: startedAt,
      };
    })().finally(() => {
      this.fastFeeRefresh = undefined;
    });
    return this.fastFeeRefresh;
  }

  private async liquidate(
    position: AccrualPosition,
    blockTag?: BlockTag,
    lease?: ExecutionLease,
    snapshotMeta?: PendingSnapshotMeta,
  ) {
    lease?.setPhase("validation");
    const marketParams = position.market.params;
    const marketId = MarketUtils.getMarketId(marketParams);
    const timing = new AttemptTiming((stage, ms) => {
      console.log(
        `${this.logTag}[Flashblocks][阶段耗时] market=${marketId} borrower=${position.user} stage=${stage} ms=${ms}`,
      );
    });
    if (!(await this.validateMarket(marketParams))) return;
    lease?.assertActive();

    const fullSeizableCollateral = position.seizableCollateral ?? 0n;
    if (fullSeizableCollateral <= 0n) {
      this.logSkip(position.user, marketId, "seizable collateral is zero");
      return;
    }
    const badDebtPosition = fullSeizableCollateral === position.collateral;

    if (!this.checkCooldown(marketId, position.user)) return;

    // Apply the stale-state/front-run buffer to the amount Morpho actually seizes,
    // not merely to the callback swap. This also prevents collateral residue from
    // accumulating in the executor.
    const safeSeizableCollateral = this.decreaseSeizableCollateral(
      fullSeizableCollateral,
      badDebtPosition,
    );
    lease?.setPhase("sizing");
    const plan = await this.planLiquidation(position, safeSeizableCollateral);
    lease?.assertActive();
    if (plan === undefined) {
      this.logSkip(position.user, marketId, "could not build a liquidation within safety limits");
      return;
    }
    console.log(
      `${this.logTag}[教学][发现] market=${marketId} borrower=${position.user} badDebt=${badDebtPosition} partial=${plan.partial} estimatedRepayUsd=${plan.estimatedRepayUsd.toFixed(4)}`,
    );

    const { client, executorAddress } = this;

    const encoder = new LiquidationEncoder(executorAddress, client);
    let cachedCore: { seizedAssets: bigint; calls: Hex[] } | undefined;
    const buildCalls: LiquidationCallsBuilder = async (seizedAssets, minGrossProfitAssets) => {
      lease?.setPhase("route");
      let coreCalls = cachedCore?.seizedAssets === seizedAssets ? cachedCore.calls : undefined;
      if (coreCalls === undefined) {
        const core = new LiquidationEncoder(executorAddress, client);

        // Remove any old loan-token balance before enforcing the atomic profit floor,
        // otherwise residue from a previous transaction could subsidize this attempt.
        core.erc20Skim(marketParams.loanToken, this.treasuryAddress);

        if (
          !(await timing.measure("route", () =>
            this.convertCollateralToLoan(marketParams, seizedAssets, core),
          ))
        ) {
          return undefined;
        }

        lease?.assertActive();

        // The allowance is the on-chain hard repayment cap. If pending state moves far
        // enough that Morpho tries to pull more, the transaction reverts atomically.
        core.erc20Approve(
          marketParams.loanToken,
          this.chainAddresses.morpho,
          plan.hardRepayCapAssets,
        );

        core.morphoBlueLiquidate(
          this.chainAddresses.morpho,
          {
            loanToken: marketParams.loanToken,
            collateralToken: marketParams.collateralToken,
            oracle: marketParams.oracle,
            irm: marketParams.irm,
            lltv: BigInt(marketParams.lltv),
          },
          position.user,
          seizedAssets,
          0n,
          core.flush(),
        );
        coreCalls = core.flush();
        // Fee-only floor rebuilds are the normal path. Reuse the amount-specific
        // callback so they do not repeat routing or Quoter RPC work; a panic resize
        // changes seizedAssets and therefore deliberately misses this cache.
        cachedCore = { seizedAssets, calls: coreCalls };
      }
      const tail = new LiquidationEncoder(executorAddress, client);
      // After Morpho pulls repayment, only profit remains. This transfer is the
      // atomic net-profit floor; the amount is rebuilt from the simulated
      // worst-case transaction fee before the final pending simulation.
      // Even MIN_NET_PROFIT_USD=0 maps to one minimum token unit, so this never
      // emits a non-standard-token-sensitive transfer(0).
      tail.erc20Transfer(marketParams.loanToken, this.treasuryAddress, minGrossProfitAssets);
      tail.erc20Skim(marketParams.loanToken, this.treasuryAddress);
      return [...coreCalls, ...tail.flush()];
    };

    try {
      let calls: Hex[] | undefined;
      try {
        calls = await buildCalls(plan.seizedAssets, plan.minNetProfitAssets);
      } catch (error) {
        this.logSkip(
          position.user,
          marketId,
          `could not encode liquidation calls: ${conciseError(error)}`,
        );
        return;
      }
      if (calls === undefined) {
        this.logSkip(
          position.user,
          marketId,
          "no liquidity venue could convert collateral to loan token",
        );
        return;
      }

      try {
        const outcome =
          snapshotMeta === undefined
            ? await this.handleTx(
                encoder,
                calls,
                marketParams,
                blockTag,
                buildCalls,
                plan.seizedAssets,
                plan.minNetProfitAssets,
                timing,
                lease,
              )
            : await this.handleTx(
                encoder,
                calls,
                marketParams,
                blockTag,
                buildCalls,
                plan.seizedAssets,
                plan.minNetProfitAssets,
                timing,
                lease,
                snapshotMeta,
              );
        if (outcome.kind === "submitted") {
          this.markPositionSubmitted(marketId, position.user);
          this.watchSubmittedTransaction(marketId, position.user, outcome);
          // Detached and failure-isolated; it cannot affect nonce, cooldown or the watcher.
          this.trackSubmittedLiquidation(
            marketId,
            position.user,
            marketParams.loanToken,
            outcome.transactionId,
          );
        }
        this.logOutcome(position.user, marketId, outcome);
      } catch (error) {
        console.error(
          `${this.logTag}Failed to liquidate ${position.user} on ${marketId}: ${conciseError(error)}`,
        );
      }
    } finally {
      console.log(
        `${this.logTag}[Flashblocks][执行耗时] market=${marketId} borrower=${position.user} ${JSON.stringify(timing.snapshot())}`,
      );
    }
  }

  /**
   * Hands one broadcast-acknowledged liquidation to the optional report queue.
   * A queued entry is pending bookkeeping, not proof that the liquidation
   * succeeded. The call is detached and every failure is swallowed here, so
   * reporting never delays this or later candidates and never reaches nonce,
   * cooldown or receipt-watcher handling; the queue tracks receipts itself.
   */
  private trackSubmittedLiquidation(
    marketId: Hex,
    borrower: Address,
    loanToken: Address,
    transactionId: unknown,
  ): void {
    const reporter = this.liquidationReporter;
    if (reporter === undefined) return;
    if (typeof transactionId !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(transactionId)) return;
    try {
      const context: SubmittedLiquidation = {
        chainId: this.chainId,
        hash: transactionId as Hex,
        marketId,
        borrower,
        executor: this.executorAddress,
        treasury: this.treasuryAddress,
        morpho: this.chainAddresses.morpho,
        loanToken,
        sender: this.client.account.address,
        // Observed after the broadcast ACK; not a block or confirmation time.
        submittedAt: new Date(Date.now()).toISOString(),
      };
      // Never awaited: queue persistence and HTTP must not block execution.
      Promise.resolve(reporter.track(context)).catch(() => {
        this.warnLiquidationReportNotQueued();
      });
    } catch {
      this.warnLiquidationReportNotQueued();
    }
  }

  private warnLiquidationReportNotQueued(): void {
    // Static text only: reporter errors can carry paths, URLs or credentials.
    console.warn(
      `${this.logTag}[report] Liquidation report was not queued; transaction handling is unaffected.`,
    );
  }

  private async handleTx(
    encoder: LiquidationEncoder,
    calls: Hex[],
    marketParams: IMarketParams,
    blockTag?: BlockTag,
    rebuildCalls?: LiquidationCallsBuilder,
    initialSeizedAssets?: bigint,
    initialProfitFloorAssets = 0n,
    timing = new AttemptTiming(),
    lease?: ExecutionLease,
    snapshotMeta?: PendingSnapshotMeta,
  ): Promise<TxOutcome> {
    lease?.assertActive();
    if (this.safety.executionMode === "direct") {
      // Opt-in only; the default simulated path below is unchanged.
      return this.handleDirectTx(
        encoder,
        calls,
        marketParams,
        rebuildCalls,
        initialSeizedAssets,
        initialProfitFloorAssets,
        timing,
        lease,
        snapshotMeta,
      );
    }
    let workingCalls = calls;
    let workingSeizedAssets = initialSeizedAssets;
    let atomicProfitFloorAssets = initialProfitFloorAssets;
    const simulationBlockTag = blockTag ?? "pending";
    let panicResizes = 0;
    let floorRebuilds = 0;

    // Both recoveries are bounded, so stale pending state cannot create an
    // unbounded retry path: at most one simulation per resize or rebuild.
    for (let attempt = 0; attempt <= MAX_PANIC_RESIZES + MAX_FLOOR_REBUILDS; attempt++) {
      lease?.assertActive();
      const functionData = {
        abi: executorAbi,
        functionName: "exec_606BaXt",
        args: [workingCalls],
      } as const;
      const data = encodeFunctionData(functionData);

      // In HTTP fallback the fee cache is often cold. Read fees alongside the
      // pending simulation, not after it. Attach both handlers immediately: a
      // healthy/reverted simulation can return without ever consuming the quote.
      const prefetchedFees =
        this.chainId === BASE_CHAIN_ID
          ? timing
              .measure("feeQuote", () => this.getFeeQuote())
              .then(
                (quote) => ({ ok: true as const, quote }),
                (error: unknown) => ({ ok: false as const, error }),
              )
          : undefined;
      lease?.setPhase("simulation");
      const simulation = await timing.measure("simulation", () =>
        readFreshest(
          () =>
            simulateBlocks(this.client, {
              blockTag: simulationBlockTag,
              blocks: [
                {
                  // Let eth_simulateV1 derive a monotonic timestamp from the pending
                  // base header. Flashblocks can already contain a preconfirmed
                  // oracle update for the next L2 block; replacing its timestamp with
                  // the local wall clock can move time backwards and make otherwise
                  // valid oracle/Morpho arithmetic underflow.
                  calls: [
                    {
                      account: this.client.account.address,
                      to: marketParams.loanToken,
                      abi: erc20Abi,
                      functionName: "balanceOf",
                      args: [this.treasuryAddress],
                    },
                    {
                      account: this.client.account.address,
                      to: marketParams.loanToken,
                      abi: erc20Abi,
                      functionName: "balanceOf",
                      args: [encoder.address],
                    },
                    {
                      account: this.client.account.address,
                      to: encoder.address,
                      ...functionData,
                    },
                    {
                      account: this.client.account.address,
                      to: marketParams.loanToken,
                      abi: erc20Abi,
                      functionName: "balanceOf",
                      args: [this.treasuryAddress],
                    },
                    {
                      account: this.client.account.address,
                      to: marketParams.loanToken,
                      abi: erc20Abi,
                      functionName: "balanceOf",
                      args: [encoder.address],
                    },
                  ],
                },
              ],
            }),
          ([block]) =>
            block?.number != null && block.timestamp != null
              ? // The simulated block is the one built on top of the base state,
                // so its parent is what compares with the scanner's snapshots.
                { blockNumber: block.number - 1n, timestamp: block.timestamp }
              : undefined,
          {
            maxLagSeconds: this.maxPendingLagSeconds,
            // An explicit block tag pins the base state on purpose; only
            // "pending" is subject to backend lag worth re-reading.
            maxAttempts: simulationBlockTag === "pending" ? this.pendingFreshnessAttempts : 1,
            minBlockNumber: this.pendingHeadTracker.minimumAcceptableBlock(
              this.pendingBlockTolerance,
            ),
          },
        ),
      );
      if (simulation.meta) this.pendingHeadTracker.observe(simulation.meta.blockNumber);
      if (simulation.attempts > 1 || !simulation.fresh) {
        console.log(
          `${this.logTag}[Flashblocks][模拟新鲜度] reads=${simulation.attempts} fresh=${simulation.fresh} base=${simulation.meta?.blockNumber ?? "n/a"} lag=${simulation.lagSeconds ?? "n/a"}s newestSeen=${this.pendingHeadTracker.highestBlock ?? "n/a"}`,
        );
      }
      const [simulatedBlock] = simulation.value;
      if (!simulatedBlock) {
        return { kind: "skipped", reason: "transaction simulation returned no block" };
      }
      const results = simulatedBlock.calls;
      const executionResult = results[2];
      if (!executionResult || executionResult.status !== "success") {
        const error =
          executionResult?.status === "failure" ? executionResult.error : "missing result";
        if (
          executionResult?.status === "failure" &&
          isArithmeticPanicData(executionResult.data) &&
          rebuildCalls !== undefined &&
          workingSeizedAssets !== undefined &&
          panicResizes < MAX_PANIC_RESIZES
        ) {
          const reducedSeizedAssets =
            (workingSeizedAssets * PANIC_RETRY_NUMERATOR) / PANIC_RETRY_DENOMINATOR;
          if (reducedSeizedAssets > 0n && reducedSeizedAssets < workingSeizedAssets) {
            let rebuilt: Hex[] | undefined;
            try {
              rebuilt = await rebuildCalls(reducedSeizedAssets, atomicProfitFloorAssets);
            } catch (rebuildError) {
              return {
                kind: "skipped",
                reason: `liquidation call rebuild after panic 0x11 failed: ${conciseError(rebuildError)}`,
              };
            }
            if (rebuilt === undefined || rebuilt.length === 0) {
              return {
                kind: "skipped",
                reason: "liquidation call rebuild after panic 0x11 returned no executable calls",
              };
            }
            panicResizes++;
            console.warn(
              `${this.logTag}[Flashblocks][缩量重试] panic=0x11 attempt=${panicResizes} seizedAssets=${workingSeizedAssets}->${reducedSeizedAssets}`,
            );
            workingSeizedAssets = reducedSeizedAssets;
            workingCalls = rebuilt;
            continue;
          }
        }
        return { kind: "skipped", reason: `transaction simulation failed: ${String(error)}` };
      }

      const balance = (index: number) => {
        const result = results[index];
        if (!result || result.status !== "success" || typeof result.result !== "bigint") {
          return undefined;
        }
        return result.result;
      };
      const treasuryBefore = balance(0);
      const executorBefore = balance(1);
      const treasuryAfter = balance(3);
      const executorAfter = balance(4);
      if (
        treasuryBefore === undefined ||
        executorBefore === undefined ||
        treasuryAfter === undefined ||
        executorAfter === undefined
      ) {
        return { kind: "skipped", reason: "simulation did not return all loan-token balances" };
      }
      if (executorAfter !== 0n) {
        return {
          kind: "skipped",
          reason: `executor retained ${executorAfter} loan-token units after simulation`,
        };
      }

      const gasLimit = (executionResult.gasUsed * 120n) / 100n;
      let estimatedFeeWei: bigint;
      let feeQuote: CompetitiveFeeQuote | undefined;
      try {
        if (this.chainId === BASE_CHAIN_ID) {
          const prefetched = await prefetchedFees;
          // A failed speculative read is not a permanent veto: the ordinary
          // final read may now have a warm quote or a recovered provider.
          const quote = prefetched?.ok ? prefetched.quote : undefined;
          const age = quote ? Date.now() - quote.fetchedAt : Number.POSITIVE_INFINITY;
          // A slow simulation cannot extend the existing 4-second fee TTL.
          feeQuote = quote && age >= 0 && age < 4_000 ? quote : await this.getFeeQuote();
          estimatedFeeWei = await timing.measure("totalFee", () =>
            this.estimateBaseFeeFromPendingSimulation(encoder.address, data, gasLimit, feeQuote!),
          );
        } else {
          estimatedFeeWei = executionResult.gasUsed * (await getGasPrice(this.client));
        }
      } catch (error) {
        return {
          kind: "skipped",
          reason: `total transaction fee estimate failed: ${error instanceof Error ? error.message : String(error)}`,
        };
      }

      const profitDecision = await this.checkProfit(
        marketParams.loanToken,
        {
          beforeTx: treasuryBefore + executorBefore,
          afterTx: treasuryAfter + executorAfter,
        },
        estimatedFeeWei,
      );
      if (!profitDecision.ok) return profitDecision.outcome;

      const requiredFloor = await this.requiredGrossProfitAssets(
        getAddress(marketParams.loanToken),
        profitDecision.metrics.estimatedGasUsd,
      );
      if (requiredFloor === undefined) {
        return { kind: "skipped", reason: "could not encode dynamic atomic profit floor" };
      }
      const simulatedGrossProfitAssets =
        treasuryAfter + executorAfter - (treasuryBefore + executorBefore);
      if (simulatedGrossProfitAssets < requiredFloor) {
        return {
          kind: "skipped",
          reason: `simulated gross loan-token profit ${simulatedGrossProfitAssets} is below dynamic floor ${requiredFloor}`,
          metrics: profitDecision.metrics,
        };
      }
      if (rebuildCalls && requiredFloor > atomicProfitFloorAssets) {
        if (floorRebuilds >= MAX_FLOOR_REBUILDS) {
          return { kind: "skipped", reason: "dynamic profit floor did not converge" };
        }
        if (workingSeizedAssets === undefined) {
          return { kind: "skipped", reason: "liquidation size is unavailable for call rebuild" };
        }
        const rebuildFloor = paddedRebuildFloor(requiredFloor, simulatedGrossProfitAssets);
        let rebuilt: Hex[] | undefined;
        try {
          rebuilt = await rebuildCalls(workingSeizedAssets, rebuildFloor);
        } catch (error) {
          return {
            kind: "skipped",
            reason: `dynamic profit floor call rebuild failed: ${conciseError(error)}`,
          };
        }
        if (rebuilt === undefined || rebuilt.length === 0) {
          return {
            kind: "skipped",
            reason: "dynamic profit floor call rebuild returned no executable calls",
          };
        }
        floorRebuilds++;
        atomicProfitFloorAssets = rebuildFloor;
        workingCalls = rebuilt;
        console.log(
          `${this.logTag}[Flashblocks][原子利润线] rebuild=${floorRebuilds} floorAssets=${rebuildFloor} required=${requiredFloor}`,
        );
        continue;
      }

      console.log(
        `${this.logTag}[教学][模拟] gross=$${profitDecision.metrics.grossProfitUsd.toFixed(4)} gas=$${profitDecision.metrics.estimatedGasUsd.toFixed(4)} net=$${profitDecision.metrics.netProfitUsd.toFixed(4)}`,
      );
      if (feeQuote) {
        console.log(
          `${this.logTag}[Flashblocks][竞价] suggestedTip=${formatUnits(feeQuote.suggestedPriorityFeePerGas, 9)}gwei selectedTip=${formatUnits(feeQuote.maxPriorityFeePerGas, 9)}gwei maxFee=${formatUnits(feeQuote.maxFeePerGas, 9)}gwei`,
        );
      }

      if (!this.safety.liveTrading) {
        return { kind: "dry-run", metrics: profitDecision.metrics };
      }
      if (this.submissionNonce.isPaused()) {
        return {
          kind: "skipped",
          reason: "previous broadcast outcome is still uncertain; waiting for nonce reconciliation",
        };
      }
      if (this.flashbotAccount) {
        return {
          kind: "skipped",
          reason: "Flashbots bundle delivery is disabled in the Base-only safety profile",
        };
      }
      if (!feeQuote) {
        return { kind: "skipped", reason: "EIP-1559 fee quote is unavailable" };
      }

      // Keep stale snapshots useful for discovery/dry-run diagnostics, but never
      // pay for a LIVE pending attempt whose profitable simulation is unverified
      // or expired. Fee/pricer/nonce/signing awaits can age a previously fresh
      // result, so freshness is checked at the actual signing/delivery boundary.
      const pendingSimulationIsCurrent = () =>
        this.chainId !== BASE_CHAIN_ID ||
        simulationBlockTag !== "pending" ||
        (simulation.meta !== undefined &&
          isFreshPendingSnapshot(
            simulation.meta,
            BigInt(Math.floor(Date.now() / 1_000)),
            this.maxPendingLagSeconds,
            this.pendingHeadTracker.minimumAcceptableBlock(this.pendingBlockTolerance),
          ));
      const staleOutcome = {
        kind: "skipped" as const,
        reason: "pending simulation metadata is missing or stale; no transaction broadcast",
        metrics: profitDecision.metrics,
      };
      if (!pendingSimulationIsCurrent()) return staleOutcome;

      // Include the already estimated L1/operator fee, not just L2 gas. This
      // read is before nonce reservation and signing; failure is a safe skip.
      const funding = await timing.measure("gasBalance", () =>
        this.checkGasFunding(estimatedFeeWei),
      );
      lease?.assertActive();
      if (!funding.ready) {
        return {
          kind: "skipped",
          reason: `gas funding ${funding.state}: balanceWei=${funding.balanceWei ?? "unknown"} requiredWei=${funding.requiredWei}; no transaction signed`,
          metrics: profitDecision.metrics,
        };
      }
      if (!pendingSimulationIsCurrent()) return staleOutcome;

      // Sign exactly once after the final dynamic-floor simulation. Explicit
      // local reservation avoids an extra eth_fillTransaction/chainId roundtrip
      // and prevents a fast secondary ACK from causing nonce reuse.
      // The runner may detach only before this sticky boundary. Once a nonce
      // or signature is in flight, timeout means unhealthy/locked, not retry.
      lease?.enterSubmission();
      lease?.setPhase("nonce");
      const nonce = await this.reserveSubmissionNonce();
      lease?.assertActive();
      if (!pendingSimulationIsCurrent()) return staleOutcome;
      const signer = this.client.account.signTransaction;
      if (!signer) throw new Error("liquidation account cannot sign transactions locally");
      lease?.setPhase("sign");
      const serializedTransaction = (await timing.measure("sign", () =>
        signer({
          chainId: this.chainId,
          type: "eip1559",
          nonce,
          to: encoder.address,
          data,
          gas: gasLimit,
          maxFeePerGas: feeQuote.maxFeePerGas,
          maxPriorityFeePerGas: feeQuote.maxPriorityFeePerGas,
          value: 0n,
        }),
      )) as TransactionSerializedEIP1559;
      lease?.assertActive();
      if (!pendingSimulationIsCurrent()) return staleOutcome;

      lease?.setPhase("broadcast");
      if (this.broadcaster) {
        let result;
        try {
          result = await timing.measure("broadcast", () =>
            this.broadcaster!.broadcast(serializedTransaction),
          );
        } catch (error) {
          this.markSubmissionUncertain();
          throw error;
        }
        this.commitSubmissionNonce(nonce);
        console.log(
          `${this.logTag}[Flashblocks][广播] identicalRawTx endpoints=${this.broadcaster.endpointCount} firstAckEndpoint=${result.endpointIndex} ackMs=${result.latencyMs.toFixed(1)}`,
        );
        return {
          kind: "submitted",
          metrics: profitDecision.metrics,
          transactionId: result.hash,
          nonce,
        };
      }
      let hash: Hex;
      try {
        hash = await timing.measure("broadcast", () =>
          sendRawTransaction(this.client, { serializedTransaction }),
        );
      } catch (error) {
        this.markSubmissionUncertain();
        throw error;
      }
      this.commitSubmissionNonce(nonce);
      return { kind: "submitted", metrics: profitDecision.metrics, transactionId: hash, nonce };
    }

    return { kind: "skipped", reason: "dynamic profit floor loop exhausted" };
  }

  private async convertCollateralToLoan(
    marketParams: IMarketParams,
    seizableCollateral: bigint,
    encoder: LiquidationEncoder,
  ) {
    let toConvert = {
      src: getAddress(marketParams.collateralToken),
      dst: getAddress(marketParams.loanToken),
      srcAmount: seizableCollateral,
    };

    if (toConvert.src === toConvert.dst) return true;

    if (this.safety?.directFastPath) {
      if (this.safety.executionMode !== "direct" || !this.safety.directAllowGasLoss)
        throw new Error("fixed route requires explicit direct gas-loss mode");
      const path =
        this.safety.directFixedPaths?.[MarketUtils.getMarketId(marketParams).toLowerCase() as Hex];
      const router = uniswapV3SwapRouter02Addresses[this.chainId];
      if (
        !path ||
        !router ||
        !/^0x[0-9a-fA-F]+$/.test(path) ||
        ![88, 134, 180].includes(path.length) ||
        path.slice(2, 42).toLowerCase() !== toConvert.src.slice(2).toLowerCase() ||
        path.slice(-40).toLowerCase() !== toConvert.dst.slice(2).toLowerCase()
      )
        throw new Error("fixed swap path missing or endpoints mismatch");
      encoder.erc20Approve(toConvert.src, router, seizableCollateral);
      encoder.pushCall(
        router,
        0n,
        encodeFunctionData({
          abi: fastRouterAbi,
          functionName: "exactInput",
          args: [
            {
              path,
              recipient: encoder.address,
              amountIn: seizableCollateral,
              amountOutMinimum: 1n,
            },
          ],
        }),
      );
      // Morpho repayment + the final one-unit transfer atomically require enough
      // newly swapped loan tokens. A bad route reverts, charging only bounded gas.
      return true;
    }

    for (const venue of this.liquidityVenues) {
      try {
        toConvert = await encoder.withRollback(async () => {
          if (await venue.supportsRoute(encoder, toConvert.src, toConvert.dst)) {
            console.log(
              `${this.logTag}[教学][路由] ${toConvert.src} -> ${toConvert.dst} via ${venue.constructor.name}`,
            );
            // Venue adapters may mutate their input before failing as well as
            // append calls; neither mutation belongs in a fallback route.
            return venue.convert(encoder, { ...toConvert });
          }
          return toConvert;
        });
      } catch (error) {
        console.error(
          `${this.logTag}Error converting ${toConvert.src} to ${toConvert.dst}: ${conciseError(error)}`,
        );
        continue;
      }

      if (toConvert.src === toConvert.dst) return true;
    }

    return false;
  }

  private async price(asset: Address, amount: bigint, pricers: Pricer[]) {
    const [price, decimals] = await Promise.all([
      this.getUsdPrice(asset, pricers),
      this.getDecimals(asset),
    ]);
    if (price === undefined) return undefined;

    if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36) return undefined;

    const value = parseFloat(formatUnits(amount, decimals)) * price;
    return Number.isFinite(value) && value >= 0 ? value : undefined;
  }

  /**
   * Opt-in direct execution (LIQUIDATION_EXECUTION_MODE=direct). It never runs a
   * whole-transaction simulateBlocks/simulateContract/estimateGas. The calls keep
   * the cached route quote, the hard repayment allowance and the final treasury
   * transfer floor, so an unprofitable inclusion reverts atomically, but a revert
   * still pays gas. Fees come from the explicit gas limit, the competitive fee
   * quote and L1/operator fee-oracle reads: an estimate, never a guarantee of the
   * actual future fee. No simulated profit is reported.
   */
  private async handleDirectTx(
    encoder: LiquidationEncoder,
    calls: Hex[],
    marketParams: IMarketParams,
    rebuildCalls: LiquidationCallsBuilder | undefined,
    seizedAssets: bigint | undefined,
    initialFloorAssets: bigint,
    timing: AttemptTiming,
    lease: ExecutionLease | undefined,
    snapshotMeta: PendingSnapshotMeta | undefined,
  ): Promise<TxOutcome> {
    const skip = (reason: string): TxOutcome => ({ kind: "skipped", reason: `direct: ${reason}` });
    if (this.chainId !== BASE_CHAIN_ID) return skip("direct execution is Base-only");
    const gasLimit = this.safety.directGasLimit;
    if (
      gasLimit === undefined ||
      gasLimit < DIRECT_GAS_LIMIT_MIN ||
      gasLimit > DIRECT_GAS_LIMIT_MAX
    ) {
      return skip("DIRECT_GAS_LIMIT is missing or outside 21000..5000000");
    }
    if (lease === undefined) return skip("an execution lease is required");
    if (snapshotMeta === undefined) return skip("pending scan snapshot metadata is missing");
    if (rebuildCalls === undefined || seizedAssets === undefined || initialFloorAssets <= 0n) {
      return skip("atomic profit floor cannot be rebuilt");
    }
    const pricers = this.pricers;
    if (pricers === undefined || pricers.length === 0) return skip("no USD pricer configured");
    const meta = snapshotMeta;
    const stale = () => skip("scan snapshot or fee quote is stale; no transaction broadcast");
    if (!this.isDirectSnapshotCurrent(meta)) return stale();

    lease.setPhase("direct-fee");
    const fast = this.safety.directFastPath === true;
    if (this.safety.directAllowGasLoss && this.safety.minNetProfitUsd !== 0)
      return skip("gas-loss mode requires MIN_NET_PROFIT_USD=0");
    if (fast && !this.safety.directAllowGasLoss)
      return skip("fast path requires explicit gas-loss consent");
    const feeQuote = fast
      ? this.feeQuote
      : await timing.measure("feeQuote", () => this.getFeeQuote());
    if (!feeQuote) return skip("fee cache not ready");
    lease.assertActive();
    if (!this.isDirectSnapshotCurrent(meta, feeQuote)) return stale();

    const loanToken = getAddress(marketParams.loanToken);
    let workingCalls = calls;
    let floorAssets = initialFloorAssets;
    if (this.safety.directAllowGasLoss && floorAssets !== 1n) {
      const rebuilt = await rebuildCalls(seizedAssets, 1n);
      lease.assertActive();
      if (!rebuilt?.length) return skip("gas-loss floor rebuild returned no calls");
      workingCalls = rebuilt;
      floorAssets = 1n;
    }
    let ready: { data: Hex; estimate: DirectExecutionEstimate } | undefined;
    for (let round = 1; round <= MAX_DIRECT_FEE_ROUNDS; round++) {
      const roundData = encodeFunctionData({
        abi: executorAbi,
        functionName: "exec_606BaXt",
        args: [workingCalls],
      });
      let feeWei: bigint;
      try {
        if (fast) {
          const envelope = this.fastFeeEnvelope;
          const age = envelope ? Date.now() - envelope.fetchedAt : Infinity;
          if (
            !envelope ||
            envelope.gasLimit !== gasLimit ||
            age < 0 ||
            age >= DIRECT_FEE_QUOTE_MAX_AGE_MS
          )
            return skip("fee envelope not ready or stale");
          if ((roundData.length - 2) / 2 > FAST_MAX_CALLDATA_BYTES)
            return skip("calldata exceeds warmed fee envelope");
          feeWei = gasLimit * feeQuote.maxFeePerGas + envelope.overheadWei;
        } else {
          feeWei = await timing.measure("totalFee", () =>
            this.estimateBaseFeeFromPendingSimulation(
              encoder.address,
              roundData,
              gasLimit,
              feeQuote,
            ),
          );
        }
      } catch (error) {
        return skip(`total transaction fee estimate failed: ${conciseError(error)}`);
      }
      lease.assertActive();
      const cachedNative = this.usdPriceCache.get(this.wNative.toLowerCase());
      const priceAge = cachedNative ? Date.now() - cachedNative.fetchedAt : Infinity;
      const feeUsd = fast
        ? cachedNative && priceAge >= 0 && priceAge < this.priceCacheMs * 2
          ? Number(formatUnits(feeWei, 18)) * cachedNative.price
          : undefined
        : await this.price(this.wNative, feeWei, pricers);
      lease.assertActive();
      if (feeUsd === undefined || !Number.isFinite(feeUsd) || feeUsd < 0) {
        return skip("gas USD price is unavailable");
      }
      if (feeUsd > this.safety.maxGasUsd) {
        return skip(
          `estimated fee $${feeUsd.toFixed(4)} exceeds MAX_GAS_USD=$${this.safety.maxGasUsd}`,
        );
      }
      // Strictly above MIN_NET_PROFIT_USD + estimated full fee (+1 loan unit).
      const requiredFloor = this.safety.directAllowGasLoss
        ? 1n
        : await this.requiredGrossProfitAssets(loanToken, feeUsd);
      lease.assertActive();
      if (requiredFloor === undefined || requiredFloor <= 0n) {
        return skip("could not encode dynamic atomic profit floor");
      }
      if (floorAssets >= requiredFloor) {
        ready = {
          data: roundData,
          estimate: {
            gasLimit,
            estimatedFeeWei: feeWei,
            estimatedFeeUsd: feeUsd,
            requiredFloorAssets: requiredFloor,
            atomicFloorAssets: floorAssets,
            feeRounds: round,
          },
        };
        break;
      }
      if (round === MAX_DIRECT_FEE_ROUNDS) break;
      // A larger floor changes calldata and therefore the L1 fee. Rebuild from
      // the cached route (no re-quote) with a strictly larger floor plus
      // ceil(10%) headroom, then estimate again.
      const nextFloor = requiredFloor + (requiredFloor + 9n) / 10n;
      let rebuilt: Hex[] | undefined;
      try {
        rebuilt = await rebuildCalls(seizedAssets, nextFloor);
      } catch (error) {
        return skip(`atomic floor call rebuild failed: ${conciseError(error)}`);
      }
      lease.assertActive();
      if (rebuilt === undefined || rebuilt.length === 0) {
        return skip("atomic floor call rebuild returned no executable calls");
      }
      floorAssets = nextFloor;
      workingCalls = rebuilt;
    }
    if (ready === undefined) return skip("atomic profit floor did not converge");
    const { data, estimate } = ready;
    console.log(
      `${this.logTag}[Flashblocks][direct][费用估算] gasLimit=${gasLimit} estimatedFeeUsd≈${estimate.estimatedFeeUsd.toFixed(4)} requiredFloor=${estimate.requiredFloorAssets} atomicFloor=${estimate.atomicFloorAssets} rounds=${estimate.feeRounds} allowGasLoss=${this.safety.directAllowGasLoss === true} selectedTip=${formatUnits(feeQuote.maxPriorityFeePerGas, 9)}gwei maxFee=${formatUnits(feeQuote.maxFeePerGas, 9)}gwei（未做整笔预模拟；费用为估算，不保证实际费用；利润仅由链上原子利润线约束）`,
    );

    if (!this.safety.liveTrading) return { kind: "dry-run", direct: estimate };
    if (this.submissionNonce.isPaused()) {
      return skip(
        "previous broadcast outcome is still uncertain; waiting for nonce reconciliation",
      );
    }
    if (this.flashbotAccount) {
      return skip("Flashbots bundle delivery is disabled in the Base-only safety profile");
    }
    // The scan snapshot (wall clock, max lag, head tracker) and the 4-second fee
    // quote TTL are re-checked before nonce, after nonce and after signing.
    const current = () => this.isDirectSnapshotCurrent(meta, feeQuote);
    if (!current()) return stale();

    const funding = fast
      ? this.gasFundingGuard.cachedCheck(estimate.estimatedFeeWei)
      : await timing.measure("gasBalance", () => this.checkGasFunding(estimate.estimatedFeeWei));
    lease.assertActive();
    if (!funding.ready) {
      return skip(
        `gas funding ${funding.state}: balanceWei=${funding.balanceWei ?? "unknown"} requiredWei=${funding.requiredWei}; no transaction signed`,
      );
    }
    if (!current()) return stale();

    lease.enterSubmission();
    lease.setPhase("nonce");
    const nonce = await this.reserveSubmissionNonce();
    lease.assertActive();
    if (!current()) return stale();
    const signer = this.client.account.signTransaction;
    if (!signer) throw new Error("liquidation account cannot sign transactions locally");
    lease.setPhase("sign");
    const serializedTransaction = (await timing.measure("sign", () =>
      signer({
        chainId: this.chainId,
        type: "eip1559",
        nonce,
        to: encoder.address,
        data,
        gas: gasLimit,
        maxFeePerGas: feeQuote.maxFeePerGas,
        maxPriorityFeePerGas: feeQuote.maxPriorityFeePerGas,
        value: 0n,
      }),
    )) as TransactionSerializedEIP1559;
    lease.assertActive();
    if (!current()) return stale();

    lease.setPhase("broadcast");
    const broadcaster = this.broadcaster;
    if (broadcaster) {
      let result;
      try {
        result = await timing.measure("broadcast", () =>
          broadcaster.broadcast(serializedTransaction),
        );
      } catch (error) {
        this.markSubmissionUncertain();
        throw error;
      }
      this.commitSubmissionNonce(nonce);
      console.log(
        `${this.logTag}[Flashblocks][direct][广播] identicalRawTx endpoints=${broadcaster.endpointCount} firstAckEndpoint=${result.endpointIndex} ackMs=${result.latencyMs.toFixed(1)}`,
      );
      return { kind: "submitted", direct: estimate, transactionId: result.hash, nonce };
    }
    let hash: Hex;
    try {
      hash = await timing.measure("broadcast", () =>
        sendRawTransaction(this.client, { serializedTransaction }),
      );
    } catch (error) {
      this.markSubmissionUncertain();
      throw error;
    }
    this.commitSubmissionNonce(nonce);
    return { kind: "submitted", direct: estimate, transactionId: hash, nonce };
  }

  /** Scan's own pending block metadata vs wall clock; Date.now is never the snapshot time. */
  private isDirectSnapshotCurrent(meta: PendingSnapshotMeta, feeQuote?: CompetitiveFeeQuote) {
    const nowMs = Date.now();
    if (feeQuote !== undefined) {
      const age = nowMs - feeQuote.fetchedAt;
      if (!(age >= 0 && age < DIRECT_FEE_QUOTE_MAX_AGE_MS)) return false;
    }
    return isFreshPendingSnapshot(
      meta,
      BigInt(Math.floor(nowMs / 1_000)),
      this.maxPendingLagSeconds,
      this.pendingHeadTracker.minimumAcceptableBlock(this.pendingBlockTolerance),
    );
  }

  private async getFeeQuote() {
    if (this.feeQuote) {
      const age = Date.now() - this.feeQuote.fetchedAt;
      if (age >= 0 && age < 2_000) return this.feeQuote;
      if (age >= 0 && age < 4_000) {
        // The cached quote is deliberately still usable while a refresh runs.
        // A transient RPC failure must not turn that background refresh into the
        // process-wide unhandled rejection used by the standalone daemon.
        void this.refreshFeeQuote().catch((error: unknown) => {
          this.warnBackgroundRefresh(
            "fee-quote",
            `cached fee quote retained: ${conciseError(error)}`,
          );
        });
        return this.feeQuote;
      }
    }
    return this.refreshFeeQuote();
  }

  /**
   * Prices the exact calldata without replaying the stateful liquidation on
   * `latest`. `simulateBlocks(..., blockTag: "pending")` above already supplied
   * gasUsed; a second eth_estimateGas can fail after another bot liquidates the
   * account and adds an avoidable RPC round trip to the race path.
   */
  private async estimateBaseFeeFromPendingSimulation(
    to: Address,
    data: Hex,
    gasLimit: bigint,
    feeQuote: CompetitiveFeeQuote,
  ) {
    const transaction = {
      account: this.client.account,
      to,
      data,
      gas: gasLimit,
      maxFeePerGas: feeQuote.maxFeePerGas,
      maxPriorityFeePerGas: feeQuote.maxPriorityFeePerGas,
    } as const;
    const gasPriceOracleConfig = this.client.chain.contracts?.gasPriceOracle;
    const gasPriceOracle =
      gasPriceOracleConfig && "address" in gasPriceOracleConfig
        ? gasPriceOracleConfig.address
        : undefined;
    if (!gasPriceOracle) throw new Error("Base chain config has no GasPriceOracle address");

    // Ask the canonical oracle to apply the active fork's operator-fee formula.
    // Jovian changed the scalar multiplier from /1e6 to *100. Do not cache
    // parameters across opportunities or interpret an unsupported read as zero.
    // These independent read-only calls run in parallel, not another simulation.
    const [rawL1Fee, operatorFee] = await Promise.all([
      estimateL1Fee(this.client, transaction),
      readContract(this.client, {
        address: gasPriceOracle,
        abi: operatorFeeAbi,
        functionName: "getOperatorFee",
        args: [gasLimit],
        blockTag: "pending",
      }),
    ]);
    // The calldata estimate uses viem's placeholder envelope fields; this 10%
    // headroom is an estimate, not a guarantee against future L1 fee changes.
    const l1Fee = (rawL1Fee * 110n + 99n) / 100n;

    // Bound L2 execution by the signed gas limit and maxFeePerGas, adding the
    // separately charged L1 and operator fees to the atomic profit floor.
    return calculateSimulatedExecutionFee(gasLimit, feeQuote.maxFeePerGas, l1Fee, operatorFee);
  }

  private async refreshFeeQuote() {
    if (this.feeQuoteRefresh) return this.feeQuoteRefresh;

    this.feeQuoteRefresh = (async () => {
      const fees = await withReadDeadline(
        () => estimateFeesPerGas(this.client, { type: "eip1559" }),
        METADATA_READ_TIMEOUT_MS,
        "fee quote read",
      );
      const suggestedPriorityFeePerGas = fees.maxPriorityFeePerGas;
      const selection = selectCompetitiveFees(
        suggestedPriorityFeePerGas,
        fees.maxFeePerGas,
        this.priorityFeeMultiplier,
        this.minPriorityFeePerGas,
        this.maxPriorityFeePerGas,
      );

      const quote = {
        suggestedPriorityFeePerGas,
        ...selection,
        fetchedAt: Date.now(),
      };
      this.feeQuote = quote;
      return quote;
    })().finally(() => {
      this.feeQuoteRefresh = undefined;
    });

    return this.feeQuoteRefresh;
  }

  private async reserveSubmissionNonce() {
    const cachedNonce = this.submissionNonce.current();
    if (cachedNonce !== undefined) return cachedNonce;
    return this.refreshSubmissionNonce();
  }

  private async refreshSubmissionNonce() {
    // Only a read issued after the uncertain pause can reconcile the nonce.
    // A timed-out warmup must never commit its late pending-count response.
    const observationEpoch = this.submissionNonce.beginObservation();
    const rpcNonce = await withReadDeadline(
      () =>
        getTransactionCount(this.client, {
          address: this.client.account.address,
          blockTag: "pending",
        }),
      METADATA_READ_TIMEOUT_MS,
      "submission nonce read",
    );
    return this.submissionNonce.reserve(rpcNonce, observationEpoch);
  }

  private commitSubmissionNonce(nonce: number) {
    this.submissionNonce.commit(nonce);
  }

  private markSubmissionUncertain() {
    // An HTTP timeout can occur after a node accepted the bytes. Freeze new
    // submissions for more than two Base blocks, then re-read pending nonce.
    this.submissionNonce.markUncertain(5_000);
  }

  private async getUsdPrice(asset: Address, pricers: Pricer[]) {
    const key = getAddress(asset).toLowerCase();
    const cached = this.usdPriceCache.get(key);
    const age = cached ? Date.now() - cached.fetchedAt : Number.POSITIVE_INFINITY;

    if (cached && age < this.priceCacheMs) return cached.price;
    if (cached && age < this.priceCacheMs * 2) {
      void this.refreshUsdPrice(asset, pricers).catch((error: unknown) => {
        this.warnBackgroundRefresh(
          `usd-price:${key}`,
          `cached USD price retained: ${conciseError(error)}`,
        );
      });
      return cached.price;
    }
    return this.refreshUsdPrice(asset, pricers);
  }

  private warnBackgroundRefresh(channel: string, message: string) {
    const timestamp = Date.now();
    const state = this.backgroundRefreshWarnings.get(channel);
    if (state && timestamp - state.lastAt < BACKGROUND_REFRESH_WARN_INTERVAL_MS) {
      state.suppressed++;
      return;
    }

    const suppressed = state?.suppressed ?? 0;
    this.backgroundRefreshWarnings.set(channel, { lastAt: timestamp, suppressed: 0 });
    console.warn(
      `${this.logTag}[后台刷新失败] channel=${channel} suppressed=${suppressed} ${message}`,
    );
  }

  private async refreshUsdPrice(asset: Address, pricers: Pricer[]) {
    const key = getAddress(asset).toLowerCase();
    const inProgress = this.priceRefreshes.get(key);
    if (inProgress) return inProgress;

    const refresh = (async () => {
      for (const pricer of pricers) {
        try {
          const candidate = await withReadDeadline(
            () => pricer.price(this.client, asset),
            PRICE_PROVIDER_TIMEOUT_MS,
            "USD price provider",
          );
          if (candidate !== undefined && Number.isFinite(candidate) && candidate > 0) {
            this.usdPriceCache.set(key, { price: candidate, fetchedAt: Date.now() });
            return candidate;
          }
        } catch (error) {
          console.warn(
            `${this.logTag}[教学][价格] pricer failed for ${asset}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      return undefined;
    })().finally(() => {
      this.priceRefreshes.delete(key);
    });

    this.priceRefreshes.set(key, refresh);
    return refresh;
  }

  private async getDecimals(asset: Address) {
    const normalized = getAddress(asset);
    const key = normalized.toLowerCase();
    const cached = this.decimalsCache.get(key);
    if (cached !== undefined) return cached;

    const pending = this.decimalsRefreshes.get(key);
    if (pending) return pending;
    const refresh = (async () => {
      const decimals =
        key === this.wNative.toLowerCase()
          ? 18
          : await withReadDeadline(
              () =>
                readContract(this.client, {
                  address: normalized,
                  abi: erc20Abi,
                  functionName: "decimals",
                }),
              METADATA_READ_TIMEOUT_MS,
              "token decimals read",
            );
      if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36) {
        throw new Error(`invalid decimals for ${normalized}`);
      }
      this.decimalsCache.set(key, decimals);
      return decimals;
    })().finally(() => this.decimalsRefreshes.delete(key));
    this.decimalsRefreshes.set(key, refresh);
    return refresh;
  }

  private async checkProfit(
    loanAsset: Address,
    loanAssetBalance: {
      beforeTx: bigint;
      afterTx: bigint;
    },
    estimatedFeeWei: bigint,
  ): Promise<
    | { ok: true; metrics: ProfitMetrics }
    | { ok: false; outcome: Extract<TxOutcome, { kind: "skipped" }> }
  > {
    // Profit checks are fail-closed for every position, including bad debt.
    if (this.pricers === undefined || this.pricers.length === 0) {
      return { ok: false, outcome: { kind: "skipped", reason: "no USD pricer configured" } };
    }
    const loanAssetProfit = loanAssetBalance.afterTx - loanAssetBalance.beforeTx;

    if (loanAssetProfit <= 0n) {
      return {
        ok: false,
        outcome: { kind: "skipped", reason: "simulated gross loan-token profit is not positive" },
      };
    }

    const [loanAssetProfitUsd, estimatedGasUsd] = await Promise.all([
      this.price(loanAsset, loanAssetProfit, this.pricers),
      this.price(this.wNative, estimatedFeeWei, this.pricers),
    ]);

    if (loanAssetProfitUsd === undefined || estimatedGasUsd === undefined) {
      return {
        ok: false,
        outcome: { kind: "skipped", reason: "profit or gas USD price is unavailable" },
      };
    }

    const metrics = {
      grossProfitUsd: loanAssetProfitUsd,
      estimatedGasUsd,
      netProfitUsd: loanAssetProfitUsd - estimatedGasUsd,
    };
    if (estimatedGasUsd > this.safety.maxGasUsd) {
      return {
        ok: false,
        outcome: {
          kind: "skipped",
          reason: `estimated gas $${estimatedGasUsd.toFixed(4)} exceeds MAX_GAS_USD=$${this.safety.maxGasUsd}`,
          metrics,
        },
      };
    }
    // For a zero configured net floor, the exact bigint asset-unit comparison
    // in handleTx is authoritative. A JS number cannot reliably distinguish one
    // wei of profit from a similarly-valued gas amount.
    if (this.safety.minNetProfitUsd > 0 && metrics.netProfitUsd < this.safety.minNetProfitUsd) {
      return {
        ok: false,
        outcome: {
          kind: "skipped",
          reason: `estimated net profit $${metrics.netProfitUsd.toFixed(4)} is below MIN_NET_PROFIT_USD=$${this.safety.minNetProfitUsd}`,
          metrics,
        },
      };
    }

    return { ok: true, metrics };
  }

  private async requiredGrossProfitAssets(loanAsset: Address, estimatedGasUsd: number) {
    if (this.pricers === undefined || this.pricers.length === 0) {
      return undefined;
    }
    const floorUsd = dynamicGrossProfitFloorUsd(this.safety.minNetProfitUsd, estimatedGasUsd);
    if (floorUsd === undefined) return undefined;
    const [loanPriceUsd, loanDecimals] = await Promise.all([
      this.getUsdPrice(loanAsset, this.pricers),
      this.getDecimals(loanAsset),
    ]);
    if (loanPriceUsd === undefined) return undefined;
    // Add one minimum loan-token unit after conservative ceil conversion. This
    // makes the on-chain floor strictly greater than min-net + worst-case gas,
    // including when MIN_NET_PROFIT_USD is zero.
    return usdToAssetAmountStrictlyAbove(floorUsd, loanPriceUsd, loanDecimals);
  }

  private async estimateRepayUsd(position: AccrualPosition, seizedCollateral: bigint) {
    if (this.pricers === undefined || this.pricers.length === 0) return undefined;

    const repaidShares = position.market.getLiquidationRepaidShares(seizedCollateral);
    if (repaidShares === undefined || repaidShares <= 0n) return undefined;

    const repaidAssets = position.market.toBorrowAssets(repaidShares, "Up");
    const repayUsd = await this.price(
      getAddress(position.market.params.loanToken),
      repaidAssets,
      this.pricers,
    );
    // A small stale-state/rounding buffer makes MAX_REPAY_USD conservative.
    return repayUsd === undefined ? undefined : repayUsd * 1.01;
  }

  private maxRepayUsdFor(position: AccrualPosition) {
    if (this.safety.marketMaxRepayUsd === undefined) return this.safety.maxRepayUsd;
    return getMarketMaxRepayUsd(this.safety, MarketUtils.getMarketId(position.market.params));
  }

  private async planLiquidation(
    position: AccrualPosition,
    safeMaxSeizedAssets: bigint,
  ): Promise<LiquidationPlan | undefined> {
    if (safeMaxSeizedAssets <= 0n || this.pricers === undefined || this.pricers.length === 0) {
      return undefined;
    }

    const loanAsset = getAddress(position.market.params.loanToken);
    const [loanPriceUsd, loanDecimals] = await Promise.all([
      this.getUsdPrice(loanAsset, this.pricers),
      this.getDecimals(loanAsset),
    ]);
    if (loanPriceUsd === undefined) return undefined;

    const hardRepayCapAssets = usdToAssetAmountDown(
      this.maxRepayUsdFor(position),
      loanPriceUsd,
      loanDecimals,
    );
    // A configured zero still uses a one-unit provisional transfer. This keeps
    // the first simulation compatible with ERC20s that reject transfer(0), while
    // the fee-derived final floor below remains the authoritative profitability
    // gate.
    const minNetProfitAssets =
      (this.safety.executionMode === "direct" && this.safety.directAllowGasLoss) ||
      this.safety.minNetProfitUsd === 0
        ? usdToAssetAmountStrictlyAbove(0, loanPriceUsd, loanDecimals)
        : usdToAssetAmountUp(this.safety.minNetProfitUsd, loanPriceUsd, loanDecimals);
    if (
      hardRepayCapAssets === undefined ||
      hardRepayCapAssets <= 0n ||
      minNetProfitAssets === undefined ||
      minNetProfitAssets <= 0n
    ) {
      return undefined;
    }

    // Size expected repayment to 99% of the hard allowance. The remaining 1%
    // covers interest accrual, oracle movement and share rounding until inclusion.
    const maxExpectedRepayAssets = (hardRepayCapAssets * REPAY_CAP_HEADROOM_BPS) / BPS;
    const maxExpectedRepaidShares = getRepaySharesHeadroomCap(position.borrowShares);
    const sizing = findMaxSeizedAssets(
      safeMaxSeizedAssets,
      maxExpectedRepayAssets,
      (seizedAssets) => {
        const repaidShares = position.market.getLiquidationRepaidShares(seizedAssets);
        if (
          repaidShares === undefined ||
          repaidShares <= 0n ||
          repaidShares > maxExpectedRepaidShares
        ) {
          return undefined;
        }
        return {
          repaidShares,
          repaidAssets: position.market.toBorrowAssets(repaidShares, "Up"),
        };
      },
    );
    if (sizing === undefined) return undefined;

    const estimatedRepayUsd =
      parseFloat(formatUnits(sizing.repaidAssets, loanDecimals)) * loanPriceUsd * 1.01;
    if (!Number.isFinite(estimatedRepayUsd) || estimatedRepayUsd <= 0) return undefined;
    // Compare the unpadded estimate: the 1% safety buffer must not promote dust.
    const minimumRepayUsd = this.safety.minRepayUsd ?? 0;
    if (!Number.isFinite(minimumRepayUsd) || minimumRepayUsd < 0 ||
      estimatedRepayUsd / 1.01 < minimumRepayUsd) return undefined;

    return {
      seizedAssets: sizing.seizedAssets,
      expectedRepaidAssets: sizing.repaidAssets,
      hardRepayCapAssets,
      minNetProfitAssets,
      estimatedRepayUsd,
      partial: sizing.seizedAssets < safeMaxSeizedAssets,
    };
  }

  private async validateMarket(marketParams: IMarketParams) {
    const marketId = MarketUtils.getMarketId(marketParams);
    const normalizedMarketId = marketId.toLowerCase();
    if (!this.allowedMarkets.has(normalizedMarketId)) {
      console.warn(
        `${this.logTag}[教学][安全跳过] API returned non-allowlisted market ${marketId}`,
      );
      return false;
    }
    if (this.validatedMarkets.has(normalizedMarketId)) return true;

    for (const [role, rawAsset] of [
      ["loan", marketParams.loanToken],
      ["collateral", marketParams.collateralToken],
    ] as const) {
      const asset = getAddress(rawAsset);
      if (!this.allowedAssets.has(asset.toLowerCase())) {
        console.warn(
          `${this.logTag}[教学][安全跳过] ${role} asset ${asset} is not in ALLOWED_ASSETS_${this.chainId}`,
        );
        return false;
      }

      const [bytecode, decimals] = await Promise.all([
        getCode(this.client, { address: asset }),
        readContract(this.client, {
          address: asset,
          abi: erc20Abi,
          functionName: "decimals",
        }),
      ]);
      if (bytecode === undefined || bytecode === "0x") {
        console.warn(`${this.logTag}[教学][安全跳过] ${role} asset ${asset} has no bytecode`);
        return false;
      }
      if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36) {
        console.warn(`${this.logTag}[教学][安全跳过] ${role} asset ${asset} has invalid decimals`);
        return false;
      }
      this.decimalsCache.set(asset.toLowerCase(), decimals);
    }

    this.validatedMarkets.add(normalizedMarketId);
    return true;
  }

  private logSkip(account: Address, marketId: Hex, reason: string, metrics?: ProfitMetrics) {
    const suffix = metrics
      ? ` gross=$${metrics.grossProfitUsd.toFixed(4)} gas=$${metrics.estimatedGasUsd.toFixed(4)} net=$${metrics.netProfitUsd.toFixed(4)}`
      : "";
    console.log(
      `${this.logTag}[教学][跳过] market=${marketId} borrower=${account} reason=${reason}${suffix}`,
    );
  }

  private logOutcome(account: Address, marketId: Hex, outcome: TxOutcome, preLiquidation = false) {
    const action = preLiquidation ? "pre-liquidation" : "liquidation";
    if (outcome.kind === "skipped") {
      this.logSkip(account, marketId, outcome.reason, outcome.metrics);
      return;
    }
    if (outcome.kind === "dry-run") {
      if (outcome.direct !== undefined) {
        console.log(
          `${this.logTag}[教学][DRY-RUN][direct] ${action} 未做整笔预模拟、未签名、未广播；利润未经模拟验证，仅由链上原子利润线 floorAssets=${outcome.direct.atomicFloorAssets} 约束；估计费用≈$${outcome.direct.estimatedFeeUsd.toFixed(4)}（估算，不保证实际费用） market=${marketId} borrower=${account}`,
        );
        return;
      }
      console.log(
        `${this.logTag}[教学][DRY-RUN] ${action} 达到全部阈值但未广播 market=${marketId} borrower=${account}`,
      );
      return;
    }
    console.log(
      `${this.logTag}[教学][LIVE] ${action} 已提交（尚未确认成功） market=${marketId} borrower=${account} id=${outcome.transactionId}`,
    );
  }

  private decreaseSeizableCollateral(seizableCollateral: bigint, badDebtPosition: boolean) {
    if (badDebtPosition) return seizableCollateral;

    const liquidationBufferBps =
      chainConfigs[this.chainId]?.options.liquidationBufferBps ?? DEFAULT_LIQUIDATION_BUFFER_BPS;

    return wMulDown(seizableCollateral, WAD - parseUnits(liquidationBufferBps.toString(), 14));
  }

  private checkCooldown(marketId: Hex, account: Address) {
    if (
      this.positionLiquidationCooldownMechanism !== undefined &&
      !this.positionLiquidationCooldownMechanism.isPositionReady(marketId, account)
    ) {
      return false;
    }
    return true;
  }

  private markPositionSubmitted(marketId: Hex, account: Address) {
    this.positionLiquidationCooldownMechanism?.markPositionSubmitted(marketId, account);
  }

  private watchSubmittedTransaction(
    marketId: Hex,
    account: Address,
    outcome: Extract<TxOutcome, { kind: "submitted" }>,
  ) {
    if (!/^0x[0-9a-fA-F]{64}$/.test(outcome.transactionId)) return;
    const hash = outcome.transactionId as Hex;

    void waitForTransactionReceipt(this.client, {
      hash,
      confirmations: 1,
      timeout: 30_000,
    })
      .then((receipt) => {
        // Reverted or not, the nonce is spent: a lagging pending count read
        // after a later pause must not hand it out again.
        if (outcome.nonce !== undefined) this.submissionNonce.confirmMined(outcome.nonce);
        if (receipt.status === "success") {
          this.positionLiquidationCooldownMechanism?.clearPosition(marketId, account);
        } else {
          // A confirmed failure escalates beyond the normal 30-second race cooldown.
          const backoff = this.positionLiquidationCooldownMechanism?.markPositionFailed(marketId, account, hash);
          console.warn(
            `${this.logTag}[教学][回滚] market=${marketId} borrower=${account} hash=${hash} failures=${backoff?.failures ?? "unknown"} blockedUntil=${backoff ? new Date(backoff.blockedUntil).toISOString() : "unknown"} storageHealthy=${backoff?.storageHealthy ?? false}`,
          );
        }
        console.log(
          `${this.logTag}[教学][确认] market=${marketId} borrower=${account} hash=${hash} status=${receipt.status} gasUsed=${receipt.gasUsed} ${formatReceiptFees(receipt)}`,
        );
      })
      .catch((error: unknown) => {
        // Keep the short submitted cooldown until it naturally expires. A dropped
        // transaction can then be retried without creating an unbounded nonce queue.
        if (error instanceof WaitForTransactionReceiptTimeoutError) {
          // No receipt within the wait: the transaction may have been dropped.
          // Discard the locally committed next nonce; after a short Base
          // reconciliation window, pending RPC decides whether the timed-out
          // nonce was consumed or must be reused.
          this.markSubmissionUncertain();
          console.warn(
            `${this.logTag}[教学][确认超时] market=${marketId} borrower=${account} hash=${hash} ${conciseError(error)}`,
          );
          return;
        }
        // A failed receipt read (429, timeout on a poll) says nothing about the
        // acknowledged transaction. Pausing here would block every liquidation
        // for 5 s and then re-read the nonce from a possibly lagging RPC.
        console.warn(
          `${this.logTag}[教学][确认读取失败] market=${marketId} borrower=${account} hash=${hash} nonce kept: ${conciseError(error)}`,
        );
      });
  }

  private async fetchMarkets() {
    if (this.coveredMarkets.length > 0) return;
    if (!this.marketsFetchingCooldownMechanism.isFetchingReady()) return;

    if (this.vaultWhitelist === "morpho-api" || this.vaultWhitelist.length > 0) {
      throw new Error("Vault-derived market discovery is disabled; use explicit market IDs");
    }
    if (this.additionalMarketsWhitelist.length === 0) {
      throw new Error("At least one explicit market ID is required");
    }

    this.coveredMarkets = [
      ...new Set(this.additionalMarketsWhitelist.map((id) => id.toLowerCase())),
    ] as Hex[];
    console.log(`${this.logTag}[教学][市场白名单] ${this.coveredMarkets.join(",")}`);
  }
}
