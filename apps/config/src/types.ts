import type { Address, Chain, Hex } from "viem";

export type LiquidityVenueName =
  | "1inch"
  | "erc20Wrapper"
  | "erc4626"
  | "lifi"
  | "liquidSwap"
  | "midas"
  | "pendlePT"
  | "uniswapV3"
  | "uniswapV4"
  | "zeroEx";

export type PricerName = "chainlink" | "defillama" | "morphoApi" | "uniswapV3";

export type DataProviderName = "morphoApi" | "hyperIndex";

export interface Config {
  chain: Chain;
  wNative: Address;
  options: Options;
}

export interface Options {
  dataProvider: DataProviderName;
  vaultWhitelist: Address[] | "morpho-api";
  additionalMarketsWhitelist: Hex[];
  liquidityVenues: LiquidityVenueName[];
  pricers?: PricerName[];
  treasuryAddress?: Address;
  liquidationBufferBps?: number;
  useFlashbots: boolean;
  blockInterval?: number;
  watchBlocksRetryDelayMs?: number;
}

/** `simulated` (default) keeps the whole-transaction pending simulation before signing. */
export type LiquidationExecutionMode = "simulated" | "direct";

export interface SafetyLimits {
  /**
   * The only switch that permits the liquidation client to broadcast a transaction.
   * It is deliberately `false` unless explicitly enabled at runtime.
   */
  liveTrading: boolean;
  maxRepayUsd: number;
  /** Skip uneconomic dust before routing/signing; runtime defaults to $1 repayment. */
  minRepayUsd?: number;
  /** Optional stricter repayment caps for thin-liquidity markets; never raises the global cap. */
  marketMaxRepayUsd?: Partial<Record<Hex, number>>;
  minNetProfitUsd: number;
  maxGasUsd: number;
  allowedAssets: Address[];
  /**
   * Absent means `simulated`. `direct` skips the whole-transaction pre-simulation
   * and relies on the atomic on-chain profit floor; it must be enabled explicitly.
   */
  executionMode?: LiquidationExecutionMode;
  /** Explicit signed gas limit required by `direct` mode (21000..5000000). */
  directGasLimit?: bigint;
  /** Explicitly accept gas loss, while still requiring repayment from new proceeds. */
  directAllowGasLoss?: boolean;
  /** Opt-in fixed-path, warmed-fee execution; never enabled by changing liveTrading. */
  directFastPath?: boolean;
  directFixedPaths?: Partial<Record<Hex, Hex>>;
}

export interface FlashblocksConfig {
  /**
   * Uses filtered pending logs from a Flashblocks-aware WebSocket provider and
   * paired `"pending"` state reads.
   */
  enabled: boolean;
  wsUrl?: string;
  /**
   * HTTP endpoint backed by the same Flashblocks state as `wsUrl`. Pending
   * reads and simulations use this endpoint so a fast WSS signal is never
   * combined with stale state from an unrelated RPC.
   */
  pendingRpcUrl?: string;
  /**
   * Credential-free HTTP endpoint used only after the primary provider reports
   * a terminal monthly quota error. It does not provide Flashblocks signals.
   */
  fallbackRpcUrl?: string;
  /**
   * `pendingLogs` is the preferred low-bandwidth trigger. Unfiltered
   * transaction/full-block subscriptions are retained only for diagnostics.
   */
  wsSubscription:
    | "httpPolling"
    | "pendingLogs"
    | "newHeads"
    | "newFlashblocks"
    | "newFlashblockTransactions";
  candidateMaxHealthFactor: number;
  candidateRefreshMs: number;
  /** Maximum discovery retry delay after repeated or partial API failures. */
  candidateRefreshMaxBackoffMs?: number;
  maxCandidates: number;
  /**
   * Minimum delay between pending-state scans. This preserves the newest
   * Flashblock trigger while keeping free-tier RPC throughput below its cap.
   */
  minScanIntervalMs: number;
  /** Low-CU polling interval while no cached account is close to liquidation. */
  idleScanIntervalMs: number;
  /** Temporary polling interval while the lowest on-chain HF is near one. */
  armedScanIntervalMs: number;
  /** Enter armed polling when the minimum pending-state HF is at or below this value. */
  armedMaxHealthFactor: number;
  /** Bounded armed window; only a fresh filtered event or new threshold crossing reopens it. */
  armedDurationMs: number;
  priceCacheMs: number;
  priorityFeeMultiplier: number;
  minPriorityFeeGwei: number;
  maxPriorityFeeGwei: number;
  /**
   * Additional HTTP RPC endpoints that receive the exact same signed
   * transaction. The primary RPC URL is always included automatically.
   */
  broadcastRpcUrls: string[];
  broadcastTimeoutMs: number;
  /**
   * Public Base RPCs load-balance `"pending"` calls across backends that can
   * trail the head by several blocks. A pending read or simulation whose block
   * timestamp trails the wall clock by more than this is read again. Optional
   * so hand-built configs keep compiling; the runtime parser always sets it.
   */
  maxPendingLagSeconds?: number;
  /** Total reads (first try included) a pending simulation spends looking for fresh state. */
  pendingFreshnessAttempts?: number;
  /**
   * Total reads per pending scan. Defaults to 1: scans repeat every 250ms-1s,
   * and re-reading them multiplies load on rate-limited public RPCs.
   */
  scanFreshnessAttempts?: number;
  /** Blocks a read may trail the newest block already seen before it counts as stale. */
  pendingBlockTolerance?: number;
  /**
   * Read each scan snapshot from `fallbackRpcUrl` too, in parallel, and keep the
   * fresher one whole. Snapshots are never merged across providers.
   */
  scanDualRead?: boolean;
  /** Timeout for that secondary read; it only matters when the primary is stale. */
  secondaryReadTimeoutMs?: number;
  /** After a stale answer, how long a scan waits for a fresher provider. */
  scanStaleGraceMs?: number;
  /** A scan's reads settle by this deadline; kept below the 15s process watchdog. */
  scanReadDeadlineMs?: number;
}

/**
 * Optional Telegram liquidation-report settings, present only when
 * LIQUIDATION_REPORTS_ENABLED=true. Configuration only: no wallet, client or execution
 * setting. `botToken` is a secret and must never be logged.
 */
export interface LiquidationReportsConfig {
  /** Absolute report state directory; there is no working-directory default. */
  readonly directory: string;
  readonly botToken: string;
  /** Signed integer chat id or `@username`. */
  readonly chatId: string;
  readonly pollIntervalMs: number;
  readonly timeoutMs: number;
}

export type ChainConfig = Omit<Config, "options"> &
  Options & {
    chainId: number;
    rpcUrl: string;
    executorAddress: Address;
    liquidationPrivateKey: Hex;
    safety: SafetyLimits;
    flashblocks: FlashblocksConfig;
    /** Absent unless reporting is explicitly enabled; never affects execution. */
    liquidationReports?: LiquidationReportsConfig;
  };
