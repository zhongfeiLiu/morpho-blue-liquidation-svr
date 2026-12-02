import type { FlashblocksConfig } from "./types";

export type FlashblocksSubscriptionMode = FlashblocksConfig["wsSubscription"];

export const DEFAULT_FLASHBLOCKS_CANDIDATE_MAX_HF = 1.1;
export const DEFAULT_FLASHBLOCKS_CANDIDATE_REFRESH_MS = 15_000;
export const DEFAULT_FLASHBLOCKS_CANDIDATE_REFRESH_MAX_BACKOFF_MS = 60_000;
export const DEFAULT_FLASHBLOCKS_MAX_CANDIDATES = 50;
export const DEFAULT_FLASHBLOCKS_MIN_SCAN_INTERVAL_MS = 100;
export const DEFAULT_FLASHBLOCKS_IDLE_SCAN_INTERVAL_MS = 5_000;
export const DEFAULT_FLASHBLOCKS_ARMED_SCAN_INTERVAL_MS = 250;
export const DEFAULT_FLASHBLOCKS_ARMED_MAX_HF = 1.03;
export const DEFAULT_FLASHBLOCKS_ARMED_DURATION_MS = 30_000;
export const DEFAULT_FLASHBLOCKS_PRICE_CACHE_MS = 30_000;
export const DEFAULT_FLASHBLOCKS_PRIORITY_FEE_MULTIPLIER = 1.25;
export const DEFAULT_FLASHBLOCKS_MIN_PRIORITY_FEE_GWEI = 0.01;
export const DEFAULT_FLASHBLOCKS_MAX_PRIORITY_FEE_GWEI = 0.1;
export const DEFAULT_BROADCAST_TIMEOUT_MS = 1_500;
// Measured on mainnet-preconf.base.org: a current read already trails the wall
// clock by up to ~3-4s (its block is the latest sealed one), while a lagging
// backend trails by ~10s. 5s separates the two without flagging healthy reads.
export const DEFAULT_FLASHBLOCKS_MAX_PENDING_LAG_SECONDS = 5;
// Load-balanced backends routinely differ by one block; only lag beyond that
// relative to the newest block already seen counts as stale.
export const DEFAULT_FLASHBLOCKS_PENDING_BLOCK_TOLERANCE = 1;
// Simulations are rare, so re-reading past a lagging backend costs little and
// prevents broadcasting on outdated state.
export const DEFAULT_FLASHBLOCKS_PENDING_FRESHNESS_ATTEMPTS = 3;
// Scans are not re-read by default. They repeat every 250ms-1s anyway, and
// re-reading multiplied request volume into public-RPC rate limits (scan p50
// rose from ~0.5s to ~2s in production). A stale scan is counted and logged;
// any liquidation it suggests is still gated by the freshness-checked simulation.
export const DEFAULT_FLASHBLOCKS_SCAN_FRESHNESS_ATTEMPTS = 1;
// Scans read the same snapshot from the fallback provider in parallel and keep
// the fresher one. Measured 2026-09-24: ~46% of mainnet-preconf.base.org
// pending reads were 7-12s behind while other providers sat at the head.
// Each provider sees the same request rate as with a single read.
export const DEFAULT_FLASHBLOCKS_SCAN_DUAL_READ = true;
export const DEFAULT_FLASHBLOCKS_SECONDARY_READ_TIMEOUT_MS = 4_000;
// Once one provider has answered stale, the scan waits this long for a fresher
// snapshot before proceeding with the stale one. Unbounded, a hung primary held
// scans past the 15s process watchdog (43 times on 2026-09-24).
export const DEFAULT_FLASHBLOCKS_SCAN_STALE_GRACE_MS = 1_500;
// Scan reads settle by this deadline -- with the freshest snapshot in hand, or
// as a failed scan -- so the next scan starts well before the 15s watchdog.
export const DEFAULT_FLASHBLOCKS_SCAN_READ_DEADLINE_MS = 8_000;

function parseBoolean(name: string, fallback: boolean) {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  if (raw === "true") return true;
  if (raw === "false") return false;
  throw new Error(`${name} must be exactly 'true' or 'false'`);
}

function parseNumber(
  name: string,
  fallback: number,
  { min, max, integer = false }: { min: number; max: number; integer?: boolean },
) {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;

  const value = Number(raw);
  if (
    !Number.isFinite(value) ||
    value < min ||
    value > max ||
    (integer && !Number.isInteger(value))
  ) {
    throw new Error(
      `${name} must be ${integer ? "an integer" : "a finite number"} between ${min} and ${max}`,
    );
  }
  return value;
}

function parseUrl(name: string, value: string, protocols: string[]) {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} contains an invalid URL`);
  }
  if (!protocols.includes(url.protocol)) {
    throw new Error(`${name} must use ${protocols.join(" or ")}`);
  }
  return url.toString();
}

function parseOptionalCsvUrls(name: string, protocols: string[]) {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return [];

  return [
    ...new Set(
      raw
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean)
        .map((item) => parseUrl(name, item, protocols)),
    ),
  ];
}

/** Keeps runtime and diagnostic tools on the same accepted subscription modes. */
export function parseFlashblocksSubscriptionMode(
  raw = process.env.FLASHBLOCKS_WSS_SUBSCRIPTION?.trim(),
): FlashblocksSubscriptionMode {
  if (raw === "httpPolling") return "httpPolling";
  if (!raw || raw === "pendingLogs") return "pendingLogs";
  if (raw === "newHeads") return "newHeads";
  if (raw === "newFlashblocks") return "newFlashblocks";
  if (raw === "newFlashblockTransactions") return "newFlashblockTransactions";
  throw new Error(
    "FLASHBLOCKS_WSS_SUBSCRIPTION must be 'httpPolling', 'pendingLogs', 'newHeads', 'newFlashblocks', or 'newFlashblockTransactions'.",
  );
}

export function runtimeFlashblocksConfig(chainId: number): FlashblocksConfig {
  const enabled = parseBoolean("FLASHBLOCKS_ENABLED", false);
  const rawWsUrl = process.env[`FLASHBLOCKS_WS_URL_${chainId}`]?.trim();

  const minPriorityFeeGwei = parseNumber(
    "FLASHBLOCKS_MIN_PRIORITY_FEE_GWEI",
    DEFAULT_FLASHBLOCKS_MIN_PRIORITY_FEE_GWEI,
    { min: 0, max: 10 },
  );
  const maxPriorityFeeGwei = parseNumber(
    "FLASHBLOCKS_MAX_PRIORITY_FEE_GWEI",
    DEFAULT_FLASHBLOCKS_MAX_PRIORITY_FEE_GWEI,
    { min: 0, max: 10 },
  );
  if (maxPriorityFeeGwei < minPriorityFeeGwei) {
    throw new Error(
      "FLASHBLOCKS_MAX_PRIORITY_FEE_GWEI must be greater than or equal to FLASHBLOCKS_MIN_PRIORITY_FEE_GWEI",
    );
  }

  const wsSubscription = parseFlashblocksSubscriptionMode();
  if (enabled && wsSubscription !== "httpPolling" && !rawWsUrl) {
    throw new Error(
      `FLASHBLOCKS_WS_URL_${chainId} is required unless FLASHBLOCKS_WSS_SUBSCRIPTION=httpPolling`,
    );
  }

  const rawPendingRpcUrl = process.env[`FLASHBLOCKS_HTTP_URL_${chainId}`]?.trim();
  const rawFallbackRpcUrl = process.env[`FLASHBLOCKS_FALLBACK_HTTP_URL_${chainId}`]?.trim();
  const pendingRpcUrl = (() => {
    if (rawPendingRpcUrl) {
      return parseUrl(`FLASHBLOCKS_HTTP_URL_${chainId}`, rawPendingRpcUrl, ["http:", "https:"]);
    }
    if (!rawWsUrl) return undefined;

    // Alchemy and other node providers normally expose HTTP and WSS on the
    // same host/path. Deriving the scheme keeps the two state domains paired
    // without duplicating an API key in the environment.
    const url = new URL(rawWsUrl);
    url.protocol = url.protocol === "wss:" ? "https:" : "http:";
    return url.toString();
  })();

  const candidateRefreshMs = parseNumber(
    "FLASHBLOCKS_CANDIDATE_REFRESH_MS",
    DEFAULT_FLASHBLOCKS_CANDIDATE_REFRESH_MS,
    { min: 1_000, max: 300_000, integer: true },
  );
  const candidateRefreshMaxBackoffMs = parseNumber(
    "FLASHBLOCKS_CANDIDATE_REFRESH_MAX_BACKOFF_MS",
    Math.max(candidateRefreshMs, DEFAULT_FLASHBLOCKS_CANDIDATE_REFRESH_MAX_BACKOFF_MS),
    { min: candidateRefreshMs, max: 300_000, integer: true },
  );

  return {
    enabled,
    wsUrl: rawWsUrl
      ? parseUrl(`FLASHBLOCKS_WS_URL_${chainId}`, rawWsUrl, ["ws:", "wss:"])
      : undefined,
    pendingRpcUrl,
    fallbackRpcUrl: rawFallbackRpcUrl
      ? parseUrl(`FLASHBLOCKS_FALLBACK_HTTP_URL_${chainId}`, rawFallbackRpcUrl, ["http:", "https:"])
      : undefined,
    wsSubscription,
    candidateMaxHealthFactor: parseNumber(
      "FLASHBLOCKS_CANDIDATE_MAX_HF",
      DEFAULT_FLASHBLOCKS_CANDIDATE_MAX_HF,
      { min: 1, max: 2 },
    ),
    candidateRefreshMs,
    candidateRefreshMaxBackoffMs,
    maxCandidates: parseNumber("FLASHBLOCKS_MAX_CANDIDATES", DEFAULT_FLASHBLOCKS_MAX_CANDIDATES, {
      min: 1,
      max: 500,
      integer: true,
    }),
    minScanIntervalMs: parseNumber(
      "FLASHBLOCKS_MIN_SCAN_INTERVAL_MS",
      DEFAULT_FLASHBLOCKS_MIN_SCAN_INTERVAL_MS,
      {
        min: 0,
        max: 10_000,
        integer: true,
      },
    ),
    idleScanIntervalMs: parseNumber(
      "FLASHBLOCKS_IDLE_SCAN_INTERVAL_MS",
      DEFAULT_FLASHBLOCKS_IDLE_SCAN_INTERVAL_MS,
      { min: 500, max: 60_000, integer: true },
    ),
    armedScanIntervalMs: parseNumber(
      "FLASHBLOCKS_ARMED_SCAN_INTERVAL_MS",
      DEFAULT_FLASHBLOCKS_ARMED_SCAN_INTERVAL_MS,
      { min: 100, max: 5_000, integer: true },
    ),
    armedMaxHealthFactor: parseNumber(
      "FLASHBLOCKS_ARMED_MAX_HF",
      DEFAULT_FLASHBLOCKS_ARMED_MAX_HF,
      { min: 1, max: 1.2 },
    ),
    armedDurationMs: parseNumber(
      "FLASHBLOCKS_ARMED_DURATION_MS",
      DEFAULT_FLASHBLOCKS_ARMED_DURATION_MS,
      { min: 1_000, max: 300_000, integer: true },
    ),
    priceCacheMs: parseNumber("FLASHBLOCKS_PRICE_CACHE_MS", DEFAULT_FLASHBLOCKS_PRICE_CACHE_MS, {
      min: 1_000,
      max: 300_000,
      integer: true,
    }),
    priorityFeeMultiplier: parseNumber(
      "FLASHBLOCKS_PRIORITY_FEE_MULTIPLIER",
      DEFAULT_FLASHBLOCKS_PRIORITY_FEE_MULTIPLIER,
      { min: 1, max: 10 },
    ),
    minPriorityFeeGwei,
    maxPriorityFeeGwei,
    broadcastRpcUrls: parseOptionalCsvUrls(`BROADCAST_RPC_URLS_${chainId}`, ["http:", "https:"]),
    broadcastTimeoutMs: parseNumber("BROADCAST_TIMEOUT_MS", DEFAULT_BROADCAST_TIMEOUT_MS, {
      min: 250,
      max: 10_000,
      integer: true,
    }),
    maxPendingLagSeconds: parseNumber(
      "FLASHBLOCKS_MAX_PENDING_LAG_SECONDS",
      DEFAULT_FLASHBLOCKS_MAX_PENDING_LAG_SECONDS,
      { min: 1, max: 120, integer: true },
    ),
    pendingFreshnessAttempts: parseNumber(
      "FLASHBLOCKS_PENDING_FRESHNESS_ATTEMPTS",
      DEFAULT_FLASHBLOCKS_PENDING_FRESHNESS_ATTEMPTS,
      { min: 1, max: 5, integer: true },
    ),
    scanFreshnessAttempts: parseNumber(
      "FLASHBLOCKS_SCAN_FRESHNESS_ATTEMPTS",
      DEFAULT_FLASHBLOCKS_SCAN_FRESHNESS_ATTEMPTS,
      { min: 1, max: 5, integer: true },
    ),
    scanDualRead: parseBoolean("FLASHBLOCKS_SCAN_DUAL_READ", DEFAULT_FLASHBLOCKS_SCAN_DUAL_READ),
    secondaryReadTimeoutMs: parseNumber(
      "FLASHBLOCKS_SECONDARY_READ_TIMEOUT_MS",
      DEFAULT_FLASHBLOCKS_SECONDARY_READ_TIMEOUT_MS,
      { min: 500, max: 15_000, integer: true },
    ),
    scanStaleGraceMs: parseNumber(
      "FLASHBLOCKS_SCAN_STALE_GRACE_MS",
      DEFAULT_FLASHBLOCKS_SCAN_STALE_GRACE_MS,
      { min: 0, max: 10_000, integer: true },
    ),
    // Must stay below FLASHBLOCK_PROCESS_WATCHDOG_MS (15s) in the client.
    scanReadDeadlineMs: parseNumber(
      "FLASHBLOCKS_SCAN_READ_DEADLINE_MS",
      DEFAULT_FLASHBLOCKS_SCAN_READ_DEADLINE_MS,
      { min: 1_000, max: 14_000, integer: true },
    ),
    pendingBlockTolerance: parseNumber(
      "FLASHBLOCKS_PENDING_BLOCK_TOLERANCE",
      DEFAULT_FLASHBLOCKS_PENDING_BLOCK_TOLERANCE,
      { min: 0, max: 10, integer: true },
    ),
  };
}
