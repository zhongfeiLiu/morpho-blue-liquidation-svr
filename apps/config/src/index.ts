import dotenv from "dotenv";
import { getAddress, isAddress, isHex, size, type Chain } from "viem";
import { base } from "viem/chains";

import { chainConfigs } from "./config";
import { resolveRpcUrl } from "./rpc";
import { runtimeFlashblocksConfig } from "./runtimeFlashblocks";
import { runtimeLiquidationReportsConfig } from "./runtimeLiquidationReports";
import { runtimeSafetyConfig } from "./runtimeSafety";
import type {
  ChainConfig,
  DataProviderName,
  FlashblocksConfig,
  LiquidationReportsConfig,
  LiquidityVenueName,
  PricerName,
  SafetyLimits,
} from "./types";

dotenv.config();

export const BASE_CHAIN_ID = base.id;

export function chainConfig(chainId: number): ChainConfig {
  if (chainId !== BASE_CHAIN_ID) {
    throw new Error(`This safety profile only supports Base (chainId ${BASE_CHAIN_ID})`);
  }

  const config = chainConfigs[chainId];
  if (!config) {
    throw new Error(`No config found for chainId ${chainId}`);
  }

  const runtimeSafety = runtimeSafetyConfig(chainId);
  const flashblocks = runtimeFlashblocksConfig(chainId);
  // Undefined unless LIQUIDATION_REPORTS_ENABLED=true; never alters execution safety.
  const liquidationReports = runtimeLiquidationReportsConfig();
  const { rpcUrl, executorAddress, liquidationPrivateKey } = getSecrets(chainId, config.chain);
  return {
    // Hoist all parameters from `options` up 1 level, i.e. flatten the config as much as possible.
    ...(({ options, ...c }) => ({ ...options, ...c }))(config),
    // Market discovery from vaults is deliberately disabled. The runtime allowlist is the
    // complete set of markets the bot may inspect or liquidate.
    vaultWhitelist: [],
    additionalMarketsWhitelist: runtimeSafety.marketIds,
    chainId,
    rpcUrl,
    executorAddress,
    liquidationPrivateKey,
    flashblocks,
    ...(liquidationReports ? { liquidationReports } : {}),
    safety: {
      liveTrading: runtimeSafety.liveTrading,
      maxRepayUsd: runtimeSafety.maxRepayUsd,
      minRepayUsd: runtimeSafety.minRepayUsd,
      marketMaxRepayUsd: runtimeSafety.marketMaxRepayUsd,
      minNetProfitUsd: runtimeSafety.minNetProfitUsd,
      maxGasUsd: runtimeSafety.maxGasUsd,
      allowedAssets: runtimeSafety.allowedAssets,
      executionMode: runtimeSafety.executionMode,
      directGasLimit: runtimeSafety.directGasLimit,
      directAllowGasLoss: runtimeSafety.directAllowGasLoss,
      directFastPath: runtimeSafety.directFastPath,
      directFixedPaths: runtimeSafety.directFixedPaths,
    },
  };
}

export function getSecrets(chainId: number, chain?: Chain) {
  const defaultRpcUrl = chain?.rpcUrls.default.http[0];
  const configuredRpcUrl = process.env[`RPC_URL_${chainId}`];
  const rpcUrl = resolveRpcUrl(chainId, configuredRpcUrl, defaultRpcUrl);
  const executorAddress = process.env[`EXECUTOR_ADDRESS_${chainId}`];
  const liquidationPrivateKey = process.env[`LIQUIDATION_PRIVATE_KEY_${chainId}`];

  if (!executorAddress) {
    throw new Error(`No executor address found for chainId ${chainId}`);
  }
  if (!liquidationPrivateKey) {
    throw new Error(`No liquidation private key found for chainId ${chainId}`);
  }
  if (!isAddress(executorAddress)) {
    throw new Error(`Invalid executor address for chainId ${chainId}`);
  }
  if (!isHex(liquidationPrivateKey, { strict: true }) || size(liquidationPrivateKey) !== 32) {
    throw new Error(`Invalid liquidation private key format for chainId ${chainId}`);
  }
  return {
    rpcUrl,
    executorAddress: getAddress(executorAddress),
    liquidationPrivateKey,
  };
}

export * from "./chains";
export { resolveRpcUrl } from "./rpc";
export {
  chainConfigs,
  type ChainConfig,
  type DataProviderName,
  type FlashblocksConfig,
  type LiquidationReportsConfig,
  type LiquidityVenueName,
  type PricerName,
  type SafetyLimits,
};
export {
  DEFAULT_MAX_GAS_USD,
  DEFAULT_MAX_REPAY_USD,
  DEFAULT_MIN_NET_PROFIT_USD,
  getMarketMaxRepayUsd,
  runtimeSafetyConfig,
  type RuntimeSafetyConfig,
} from "./runtimeSafety";
export {
  DEFAULT_BROADCAST_TIMEOUT_MS,
  DEFAULT_FLASHBLOCKS_CANDIDATE_MAX_HF,
  DEFAULT_FLASHBLOCKS_CANDIDATE_REFRESH_MS,
  DEFAULT_FLASHBLOCKS_CANDIDATE_REFRESH_MAX_BACKOFF_MS,
  DEFAULT_FLASHBLOCKS_ARMED_DURATION_MS,
  DEFAULT_FLASHBLOCKS_ARMED_MAX_HF,
  DEFAULT_FLASHBLOCKS_ARMED_SCAN_INTERVAL_MS,
  DEFAULT_FLASHBLOCKS_IDLE_SCAN_INTERVAL_MS,
  DEFAULT_FLASHBLOCKS_MAX_CANDIDATES,
  DEFAULT_FLASHBLOCKS_MAX_PENDING_LAG_SECONDS,
  DEFAULT_FLASHBLOCKS_PENDING_BLOCK_TOLERANCE,
  DEFAULT_FLASHBLOCKS_PENDING_FRESHNESS_ATTEMPTS,
  DEFAULT_FLASHBLOCKS_SCAN_FRESHNESS_ATTEMPTS,
  DEFAULT_FLASHBLOCKS_SCAN_DUAL_READ,
  DEFAULT_FLASHBLOCKS_SECONDARY_READ_TIMEOUT_MS,
  DEFAULT_FLASHBLOCKS_SCAN_STALE_GRACE_MS,
  DEFAULT_FLASHBLOCKS_SCAN_READ_DEADLINE_MS,
  DEFAULT_FLASHBLOCKS_MIN_SCAN_INTERVAL_MS,
  DEFAULT_FLASHBLOCKS_MAX_PRIORITY_FEE_GWEI,
  DEFAULT_FLASHBLOCKS_MIN_PRIORITY_FEE_GWEI,
  DEFAULT_FLASHBLOCKS_PRICE_CACHE_MS,
  DEFAULT_FLASHBLOCKS_PRIORITY_FEE_MULTIPLIER,
  parseFlashblocksSubscriptionMode,
  runtimeFlashblocksConfig,
  type FlashblocksSubscriptionMode,
} from "./runtimeFlashblocks";
export {
  DEFAULT_LIQUIDATION_REPORTS_POLL_INTERVAL_MS,
  DEFAULT_LIQUIDATION_REPORTS_TIMEOUT_MS,
  runtimeLiquidationReportsConfig,
} from "./runtimeLiquidationReports";
export * from "./dataProviders";
export * from "./liquidityVenues";
export * from "./pricers";
export {
  POSITION_LIQUIDATION_COOLDOWN_PERIOD,
  POSITION_LIQUIDATION_COOLDOWN_ENABLED,
  MARKETS_FETCHING_COOLDOWN_PERIOD,
  ALWAYS_REALIZE_BAD_DEBT,
} from "./config";
