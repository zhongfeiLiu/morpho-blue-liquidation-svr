import { getAddress, isAddress, isHex, size, zeroAddress, type Address, type Hex } from "viem";

import type { LiquidationExecutionMode, SafetyLimits } from "./types";

export const DEFAULT_MAX_REPAY_USD = 50;
export const DEFAULT_MIN_NET_PROFIT_USD = 0.25;
export const DEFAULT_MAX_GAS_USD = 1;

export interface RuntimeSafetyConfig extends SafetyLimits {
  marketIds: Hex[];
}

function parseCsv(name: string) {
  const value = process.env[name];
  if (value === undefined || value.trim() === "") {
    throw new Error(`${name} must contain an explicit comma-separated allowlist`);
  }
  const items = [
    ...new Set(
      value
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean),
    ),
  ];
  if (items.length === 0) {
    throw new Error(`${name} must contain an explicit comma-separated allowlist`);
  }
  return items;
}

function parseMarketIds(chainId: number) {
  const marketIds = parseCsv(`MARKET_IDS_${chainId}`).map((marketId) => {
    if (!isHex(marketId, { strict: true }) || size(marketId) !== 32) {
      throw new Error(`Invalid market ID in MARKET_IDS_${chainId}: ${marketId}`);
    }
    return marketId.toLowerCase() as Hex;
  });
  return [...new Set(marketIds)];
}

function parseAllowedAssets(chainId: number) {
  const assets = parseCsv(`ALLOWED_ASSETS_${chainId}`).map((asset) => {
    if (!isAddress(asset)) {
      throw new Error(`Invalid asset address in ALLOWED_ASSETS_${chainId}: ${asset}`);
    }
    const address = getAddress(asset);
    if (address === zeroAddress) {
      throw new Error(`Zero address is not allowed in ALLOWED_ASSETS_${chainId}`);
    }
    return address;
  });

  const uniqueAssets = [...new Set(assets)] as Address[];
  if (uniqueAssets.length < 2) {
    throw new Error(`ALLOWED_ASSETS_${chainId} must contain at least two assets`);
  }

  return uniqueAssets;
}

function parseLiveTrading() {
  const value = process.env.LIVE_TRADING;
  if (value === undefined) return false;
  if (value === "true") return true;
  if (value === "false") return false;
  throw new Error("LIVE_TRADING must be exactly 'true' or 'false'");
}

function parseUsdLimit(name: string, fallback: number, allowZero: boolean) {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;

  const value = Number(raw);
  if (!Number.isFinite(value) || (allowZero ? value < 0 : value <= 0)) {
    throw new Error(`${name} must be a finite ${allowZero ? "non-negative" : "positive"} number`);
  }
  return value;
}

export const DIRECT_GAS_LIMIT_MIN = 21_000n;
export const DIRECT_GAS_LIMIT_MAX = 5_000_000n;

function parseExecutionMode(): LiquidationExecutionMode {
  const value = process.env.LIQUIDATION_EXECUTION_MODE;
  if (value === undefined) return "simulated";
  if (value === "simulated" || value === "direct") return value;
  throw new Error("LIQUIDATION_EXECUTION_MODE must be exactly 'simulated' or 'direct'");
}

/** Required only by direct mode; never read or applied in the default simulated mode. */
function parseDirectGasLimit(mode: LiquidationExecutionMode) {
  if (mode !== "direct") return undefined;
  const raw = process.env.DIRECT_GAS_LIMIT;
  if (raw === undefined || !/^[1-9][0-9]*$/.test(raw)) {
    throw new Error(
      "DIRECT_GAS_LIMIT must be an explicit decimal integer when LIQUIDATION_EXECUTION_MODE=direct",
    );
  }
  const gasLimit = BigInt(raw);
  if (gasLimit < DIRECT_GAS_LIMIT_MIN || gasLimit > DIRECT_GAS_LIMIT_MAX) {
    throw new Error(
      `DIRECT_GAS_LIMIT must be between ${DIRECT_GAS_LIMIT_MIN} and ${DIRECT_GAS_LIMIT_MAX}`,
    );
  }
  return gasLimit;
}

/** Resolve a tighter per-market cap, including for programmatic bot clients. */
export function getMarketMaxRepayUsd(safety: SafetyLimits, marketId: Hex): number {
  let cap = safety.maxRepayUsd;
  if (!Number.isFinite(cap) || cap <= 0) return 0;
  for (const [key, value] of Object.entries(safety.marketMaxRepayUsd ?? {})) {
    if (key.toLowerCase() !== marketId.toLowerCase()) continue;
    if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return 0;
    cap = Math.min(cap, value);
  }
  return cap;
}

function parseMarketRepayCaps(chainId: number, marketIds: Hex[], globalCap: number) {
  const name = `MARKET_MAX_REPAY_USD_${chainId}`;
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return undefined;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error(`${name} must be a JSON object of allowlisted market IDs to USD limits`);
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${name} must be a JSON object`);
  }
  const caps: Partial<Record<Hex, number>> = {};
  for (const [key, limit] of Object.entries(value)) {
    const id = key.toLowerCase() as Hex;
    if (!isHex(key, { strict: true }) || size(key) !== 32 || !marketIds.includes(id)) {
      throw new Error(`${name} contains a non-allowlisted or invalid market ID: ${key}`);
    }
    if (Object.hasOwn(caps, id)) throw new Error(`${name} contains duplicate normalized IDs`);
    if (typeof limit !== "number" || !Number.isFinite(limit) || limit <= 0 || limit > globalCap) {
      throw new Error(`${name} limits must be positive numbers no greater than MAX_REPAY_USD`);
    }
    caps[id] = limit;
  }
  return caps;
}

export function runtimeSafetyConfig(chainId: number): RuntimeSafetyConfig {
  const marketIds = parseMarketIds(chainId);
  const maxRepayUsd = parseUsdLimit("MAX_REPAY_USD", DEFAULT_MAX_REPAY_USD, false);
  const executionMode = parseExecutionMode();
  const flag = (name: string) => {
    const value = process.env[name];
    if (value !== undefined && value !== "true" && value !== "false")
      throw new Error(`Invalid ${name}`);
    return value === "true";
  };
  const directAllowGasLoss = flag("DIRECT_ALLOW_GAS_LOSS");
  const directFastPath = flag("DIRECT_FAST_PATH");
  const minNetProfitUsd = parseUsdLimit("MIN_NET_PROFIT_USD", DEFAULT_MIN_NET_PROFIT_USD, true);
  if (directAllowGasLoss && (executionMode !== "direct" || minNetProfitUsd !== 0))
    throw new Error("DIRECT_ALLOW_GAS_LOSS requires direct mode and MIN_NET_PROFIT_USD=0");
  if (directFastPath && !directAllowGasLoss)
    throw new Error("DIRECT_FAST_PATH requires DIRECT_ALLOW_GAS_LOSS=true");
  let directFixedPaths: Partial<Record<Hex, Hex>> | undefined;
  if (directFastPath) {
    const raw = process.env[`DIRECT_FIXED_PATHS_${chainId}`];
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw ?? "null");
    } catch {
      throw new Error("Invalid DIRECT_FIXED_PATHS JSON");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
      throw new Error("DIRECT_FIXED_PATHS required");
    directFixedPaths = {};
    for (const [key, value] of Object.entries(parsed)) {
      const id = key.toLowerCase() as Hex;
      if (
        !marketIds.includes(id) ||
        typeof value !== "string" ||
        !/^0x[0-9a-fA-F]+$/.test(value) ||
        ![88, 134, 180].includes(value.length) ||
        Object.hasOwn(directFixedPaths, id)
      )
        throw new Error("Invalid or non-allowlisted DIRECT_FIXED_PATHS entry");
      directFixedPaths[id] = value as Hex;
    }
    if (marketIds.some((id) => !directFixedPaths![id]))
      throw new Error("A fixed path is required for every market");
  }
  return {
    directAllowGasLoss,
    directFastPath,
    directFixedPaths,
    liveTrading: parseLiveTrading(),
    maxRepayUsd,
    minRepayUsd: parseUsdLimit("MIN_LIQUIDATION_REPAY_USD", 1, false),
    marketMaxRepayUsd: parseMarketRepayCaps(chainId, marketIds, maxRepayUsd),
    minNetProfitUsd,
    maxGasUsd: parseUsdLimit("MAX_GAS_USD", DEFAULT_MAX_GAS_USD, false),
    marketIds,
    allowedAssets: parseAllowedAssets(chainId),
    executionMode,
    directGasLimit: parseDirectGasLimit(executionMode),
  };
}
