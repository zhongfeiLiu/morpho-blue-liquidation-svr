import {
  DEFAULT_FLASHBLOCKS_CANDIDATE_REFRESH_MAX_BACKOFF_MS,
  DEFAULT_FLASHBLOCKS_MAX_PENDING_LAG_SECONDS,
  DEFAULT_FLASHBLOCKS_PENDING_BLOCK_TOLERANCE,
  DEFAULT_FLASHBLOCKS_SCAN_FRESHNESS_ATTEMPTS,
  DEFAULT_FLASHBLOCKS_SCAN_READ_DEADLINE_MS,
  DEFAULT_FLASHBLOCKS_SCAN_STALE_GRACE_MS,
  type FlashblocksConfig,
} from "@morpho-blue-liquidation-bot/config";
import {
  selectNearRiskCandidates,
  type DataProvider,
  type NearRiskCandidate,
  type NearRiskCandidateSnapshot,
} from "@morpho-blue-liquidation-bot/data-providers";
import {
  AccrualPosition,
  getChainAddresses,
  Market,
  MarketUtils,
  type MarketId,
} from "@morpho-org/blue-sdk";
import {
  adaptiveCurveIrmAbi,
  blueAbi,
  blueOracleAbi,
  fetchMarket,
} from "@morpho-org/blue-sdk-viem";
import {
  decodeEventLog,
  formatUnits,
  getAddress,
  isAddress,
  type Account,
  type Address,
  type Chain,
  type Client,
  type ContractFunctionParameters,
  type Hex,
  type Transport,
  toEventSelector,
  zeroAddress,
} from "viem";
import { multicall, watchBlockNumber } from "viem/actions";

import type { LiquidationBot } from "./bot";
import { conciseError } from "./utils/conciseError";
import { ExecutionCancelledError, ExecutionLease } from "./utils/executionLease";
import {
  PendingHeadTracker,
  raceFreshest,
  readFreshest,
  type FreshestRead,
  type RacedRead,
} from "./utils/pendingFreshness";
import { readValidatedPendingState, UnusablePendingStateError } from "./utils/pendingStateRecovery";
import { isTransientProviderError, type ProviderQuotaCircuit } from "./utils/providerQuotaCircuit";

type ChainClient = Client<Transport, Chain, Account>;
type HeadClient = Client<Transport, Chain>;

export interface PendingScanMetrics {
  candidates: number;
  positionsRead: number;
  liquidatable: number;
  readMs: number;
  blockReadMs?: number;
  stateReadMs?: number;
  pendingBlockNumber?: bigint;
  /** `block.timestamp` of the same pending snapshot (never wall-clock time). */
  pendingBlockTimestamp?: bigint;
  minimumHealthFactor?: number;
  pendingClockDeltaSeconds: number;
  staleTimestampClamped: boolean;
  /** Seconds the chosen snapshot trails the wall clock (negative: a pending header). */
  pendingLagSeconds?: number;
  /** Reads spent to obtain the snapshot; more than one means a stale backend answered first. */
  freshnessAttempts?: number;
  /** True when every read was stale and the freshest of them was used anyway. */
  stalePending?: boolean;
  /** Provider whose snapshot the scan used when reads are raced across two. */
  snapshotSource?: "primary" | "secondary";
  /** Reads that failed outright on a provider during this scan. */
  secondaryReadFailures?: number;
  /** Set when the grace window or read deadline, not the last provider, ended the reads. */
  raceCutoff?: "grace" | "deadline";
}

interface PendingScanResult {
  positions: AccrualPosition[];
  metrics: PendingScanMetrics;
}

interface FlashblockTrigger {
  sequence: number;
  blockNumber: bigint;
  receivedAt: number;
  /** Fresh filtered event information may reopen the bounded armed window. */
  forceArm: boolean;
}

type FlashblocksSubscription = FlashblocksConfig["wsSubscription"];

export function usesHttpPolling(
  subscription: FlashblocksSubscription,
  providerQuotaCircuitOpen = false,
) {
  return subscription === "httpPolling" || providerQuotaCircuitOpen;
}

export function shouldRunContinuousFeeWarm(
  subscription: FlashblocksSubscription,
  providerQuotaCircuitOpen = false,
) {
  return !usesHttpPolling(subscription, providerQuotaCircuitOpen);
}

export interface PendingLogFilter {
  label: "morpho-risk" | "oracle";
  address: Address | Address[];
  topics?: (Hex | Hex[] | null)[];
}

export interface PendingLogLike {
  address?: Address;
  data?: Hex;
  topics?: Hex[];
  removed?: boolean;
  blockNumber?: Hex;
}

export function buildPendingLogSubscriptionRequests(filters: readonly PendingLogFilter[]) {
  return filters.map((filter, index) => ({
    jsonrpc: "2.0" as const,
    id: index + 1,
    method: "eth_subscribe" as const,
    params: [
      "pendingLogs",
      {
        address: filter.address,
        ...(filter.topics ? { topics: filter.topics } : {}),
      },
    ] as const,
  }));
}

const morphoChainlinkOracleV2Abi = [
  "BASE_FEED_1",
  "BASE_FEED_2",
  "QUOTE_FEED_1",
  "QUOTE_FEED_2",
  "BASE_VAULT",
  "QUOTE_VAULT",
].map((name) => ({
  inputs: [],
  name,
  outputs: [{ name: "", type: "address" }],
  stateMutability: "view",
  type: "function",
})) as readonly {
  inputs: readonly [];
  name:
    | "BASE_FEED_1"
    | "BASE_FEED_2"
    | "QUOTE_FEED_1"
    | "QUOTE_FEED_2"
    | "BASE_VAULT"
    | "QUOTE_VAULT";
  outputs: readonly [{ readonly name: ""; readonly type: "address" }];
  stateMutability: "view";
  type: "function";
}[];

const chainlinkProxyAbi = [
  {
    inputs: [],
    name: "aggregator",
    outputs: [{ name: "", type: "address" }],
    stateMutability: "view",
    type: "function",
  },
] as const;

const ORACLE_FEED_FUNCTIONS = [
  "BASE_FEED_1",
  "BASE_FEED_2",
  "QUOTE_FEED_1",
  "QUOTE_FEED_2",
  "BASE_VAULT",
  "QUOTE_VAULT",
] as const;

const STARTUP_READ_ATTEMPTS = 3;

/**
 * Retries a startup read in place when the provider, not the contract, failed.
 * Without this one timed-out read failed the whole launch and the startup
 * sequence re-ran every step: on 2026-09-24 three such restarts kept the bot
 * blind for six minutes. Any other error is thrown at once.
 */
async function retryTransientStartupRead<T>(read: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await read();
    } catch (error) {
      if (attempt >= STARTUP_READ_ATTEMPTS || !isTransientProviderError(error)) throw error;
      await new Promise((resolve) => setTimeout(resolve, attempt * 1_000));
    }
  }
}

const MORPHO_RISK_EVENT_TOPICS = [
  "AccrueInterest(bytes32,uint256,uint256,uint256)",
  "Borrow(bytes32,address,address,address,uint256,uint256)",
  "Liquidate(bytes32,address,address,uint256,uint256,uint256,uint256,uint256)",
  "Repay(bytes32,address,address,uint256,uint256)",
  "SupplyCollateral(bytes32,address,address,uint256)",
  "WithdrawCollateral(bytes32,address,address,address,uint256)",
].map((signature) => toEventSelector(signature));

const EVENT_CANDIDATE_TTL_MS = 120_000;
const MAX_PROJECTED_ACCRUAL_CLOCK_DELTA_SECONDS = 120n;
const MAX_USABLE_PENDING_CLOCK_DELTA_SECONDS = 900n;
export const FLASHBLOCK_PROCESS_WATCHDOG_MS = 15_000;

const multicallMetadataAbi = [
  {
    inputs: [],
    name: "getBlockNumber",
    outputs: [{ name: "blockNumber", type: "uint256" }],
    stateMutability: "view",
    type: "function",
  },
  {
    inputs: [],
    name: "getCurrentBlockTimestamp",
    outputs: [{ name: "timestamp", type: "uint256" }],
    stateMutability: "view",
    type: "function",
  },
] as const;

function decodeHexBigInt(value: unknown): bigint | undefined {
  if (typeof value !== "string" || !value.startsWith("0x")) return undefined;
  try {
    return BigInt(value);
  } catch {
    return undefined;
  }
}

function nowMs() {
  return Number(process.hrtime.bigint()) / 1_000_000;
}

export interface AccrualTimestampResolution {
  timestamp: bigint;
  clockDeltaSeconds: bigint;
  clamped: boolean;
}

/** Keeps noisy partial-read failures from suppressing warnings about unrelated failure modes. */
class PartialWarningRateLimiter {
  private readonly channels = new Map<string, { lastAt: number; suppressed: number }>();

  constructor(private readonly intervalMs = 60_000) {}

  record(channel: string, now = Date.now()): number | undefined {
    const state = this.channels.get(channel);
    if (state && now - state.lastAt < this.intervalMs) {
      state.suppressed++;
      return undefined;
    }

    const suppressed = state?.suppressed ?? 0;
    this.channels.set(channel, { lastAt: now, suppressed: 0 });
    return suppressed;
  }
}

/**
 * A modest pending-clock lag is expected when Base roots Flashblocks storage on
 * an older block. Beyond that window, projecting to wall clock can overstate
 * debt, so omit that projection until the pending state is too stale to trust.
 */
/**
 * Whether the pending snapshot is fresh enough to use at all, independent of any
 * individual market. Separated from `resolveAccrualTimestamp` so the read
 * validator can assert usability without inventing a `lastUpdate` it does not
 * have — passing a placeholder there would silently become wrong the day the
 * clamp decision starts depending on that argument.
 */
export function assertUsablePendingClock(
  pendingBlockTimestamp: bigint,
  wallClockTimestamp: bigint,
): bigint {
  const clockDeltaSeconds =
    wallClockTimestamp > pendingBlockTimestamp
      ? wallClockTimestamp - pendingBlockTimestamp
      : pendingBlockTimestamp - wallClockTimestamp;
  if (clockDeltaSeconds > MAX_USABLE_PENDING_CLOCK_DELTA_SECONDS) {
    throw new UnusablePendingStateError(
      `pending block timestamp differs from wall clock by ${clockDeltaSeconds}s; pending state is too stale`,
    );
  }
  return clockDeltaSeconds;
}

export function resolveAccrualTimestamp(
  pendingBlockTimestamp: bigint,
  lastUpdate: bigint,
  wallClockTimestamp: bigint,
): AccrualTimestampResolution {
  const clockDeltaSeconds = assertUsablePendingClock(pendingBlockTimestamp, wallClockTimestamp);

  const clamped = clockDeltaSeconds > MAX_PROJECTED_ACCRUAL_CLOCK_DELTA_SECONDS;
  const timestamps = clamped
    ? [pendingBlockTimestamp, lastUpdate]
    : [pendingBlockTimestamp, lastUpdate, wallClockTimestamp];
  const timestamp = timestamps.reduce((maximum, candidate) =>
    candidate > maximum ? candidate : maximum,
  );

  return { timestamp, clockDeltaSeconds, clamped };
}

export interface ArmedModeObservation {
  armed: boolean;
  armedUntil: number;
  wasArmed: boolean;
  activated: boolean;
}

/**
 * HTTP polling has no fresh event with which to reopen a bounded armed window,
 * so its cadence must follow the latest observed risk for as long as it lasts.
 * Event-driven modes keep their bounded window to avoid polling indefinitely
 * after a single stale signal.
 */
export function shouldUseArmedScanInterval(
  subscription: FlashblocksSubscription,
  providerQuotaCircuitOpen: boolean,
  minimumHealthFactor: number | undefined,
  thresholdHealthFactor: number,
  eventWindowArmed: boolean,
) {
  if (usesHttpPolling(subscription, providerQuotaCircuitOpen)) {
    return minimumHealthFactor !== undefined && minimumHealthFactor <= thresholdHealthFactor;
  }
  return eventWindowArmed;
}

/**
 * Controls the bounded high-frequency polling window.
 *
 * For event-driven subscriptions, a near-risk position opens a window only
 * when it first crosses the threshold. A filtered pendingLogs event is fresh
 * chain information and may explicitly reopen (or extend) the window. Pure
 * HTTP polling chooses its cadence from current risk outside this class.
 */
export class AdaptiveArmedMode {
  private armedUntil = 0;
  private previouslyNear = false;

  constructor(
    private readonly thresholdHealthFactor: number,
    private readonly durationMs: number,
    private readonly clock: () => number = nowMs,
  ) {}

  isArmed() {
    return this.clock() < this.armedUntil;
  }

  observe(minimumHealthFactor: number | undefined, forceArm = false): ArmedModeObservation {
    const now = this.clock();
    const wasArmed = now < this.armedUntil;
    const near =
      minimumHealthFactor !== undefined && minimumHealthFactor <= this.thresholdHealthFactor;
    const crossedIntoNear = near && !this.previouslyNear;

    if (near && (crossedIntoNear || forceArm)) {
      this.armedUntil = now + this.durationMs;
    }
    this.previouslyNear = near;

    const armed = now < this.armedUntil;
    return {
      armed,
      armedUntil: this.armedUntil,
      wasArmed,
      activated: armed && (!wasArmed || forceArm),
    };
  }
}

class FlashblockProcessTimeoutError extends Error {
  constructor(readonly phase: "pending scan" | "position execution") {
    super(`${phase} exceeded the ${FLASHBLOCK_PROCESS_WATCHDOG_MS}ms process watchdog`);
    this.name = "FlashblockProcessTimeoutError";
  }
}

async function beforeProcessDeadline<T>(
  operation: Promise<T>,
  deadlineAt: number,
  phase: FlashblockProcessTimeoutError["phase"],
): Promise<T> {
  const remainingMs = Math.max(0, deadlineAt - nowMs());
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new FlashblockProcessTimeoutError(phase));
        }, remainingMs);
        timer.unref();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function percentile(samples: number[], percentileValue: number) {
  if (samples.length === 0) return undefined;
  const sorted = [...samples].sort((a, b) => a - b);
  const index = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((percentileValue / 100) * sorted.length) - 1),
  );
  return sorted[index];
}

function healthFactorNumber(position: AccrualPosition) {
  const value = position.healthFactor;
  if (value === undefined) return undefined;
  const parsed = Number(formatUnits(value, 18));
  return Number.isFinite(parsed) ? parsed : undefined;
}

export function decodeMorphoRiskCandidate(
  log: PendingLogLike,
  morpho: Address,
  allowedMarketIds: readonly Hex[],
): NearRiskCandidate | undefined {
  if (log.removed || !log.address || !log.data || !log.topics) return undefined;
  if (log.address.toLowerCase() !== morpho.toLowerCase()) return undefined;

  try {
    const decoded = decodeEventLog({
      abi: blueAbi,
      data: log.data,
      topics: log.topics as [Hex, ...Hex[]],
      strict: false,
    }) as { eventName: string; args: Record<string, unknown> };
    const rawMarketId = decoded.args.id;
    if (typeof rawMarketId !== "string") return undefined;
    const marketId = rawMarketId as Hex;
    if (!allowedMarketIds.some((allowed) => allowed.toLowerCase() === marketId.toLowerCase())) {
      return undefined;
    }

    const rawUser =
      decoded.eventName === "Liquidate" ? decoded.args.borrower : decoded.args.onBehalf;
    if (typeof rawUser !== "string") return undefined;
    return { marketId, user: getAddress(rawUser) };
  } catch {
    return undefined;
  }
}

/**
 * The API only maintains a bounded address cache. Every liquidation decision is
 * reconstructed from Morpho + oracle state at the RPC's `"pending"` tag.
 */
export class PendingCandidateScanner {
  private apiCandidates: NearRiskCandidate[] = [];
  private eventCandidates = new Map<string, { candidate: NearRiskCandidate; expiresAt: number }>();
  private readonly marketRefreshedAt = new Map<string, number>();
  private refreshInProgress?: Promise<void>;
  private refreshTimer?: NodeJS.Timeout;
  private refreshGeneration = 0;
  private consecutiveRefreshFailures = 0;
  private marketDefinitions = new Map<string, Market["params"]>();
  private pendingLogFilters: PendingLogFilter[] = [];
  private readonly partialWarningRateLimiter = new PartialWarningRateLimiter();

  constructor(
    private readonly logTag: string,
    private readonly chainId: number,
    private readonly client: ChainClient,
    private readonly dataProvider: DataProvider,
    private readonly marketIds: Hex[],
    private readonly config: FlashblocksConfig,
    private readonly recoverPendingState?: () => boolean,
    private readonly headTracker = new PendingHeadTracker(),
    /** Independent provider read in parallel with `client`; see raceFreshest. */
    private readonly secondaryClient?: HeadClient,
  ) {}

  async start() {
    const generation = ++this.refreshGeneration;
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    this.refreshTimer = undefined;
    if (
      !this.dataProvider.fetchNearRiskCandidates &&
      !this.dataProvider.fetchNearRiskCandidateSnapshot
    ) {
      throw new Error("Selected data provider does not support near-risk candidate discovery");
    }

    await this.refreshWithRetry();
    if (generation !== this.refreshGeneration) return;
    await this.loadMarketDefinitions(generation);
    if (generation !== this.refreshGeneration) return;
    await this.loadPendingLogFilters(generation);
    this.scheduleRefresh(generation);
  }

  stop() {
    this.refreshGeneration++;
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    this.refreshTimer = undefined;
  }

  private scheduleRefresh(generation: number) {
    if (generation !== this.refreshGeneration) return;
    const maxBackoffMs = Math.max(
      this.config.candidateRefreshMs,
      this.config.candidateRefreshMaxBackoffMs ??
        DEFAULT_FLASHBLOCKS_CANDIDATE_REFRESH_MAX_BACKOFF_MS,
    );
    const delayMs = Math.min(
      maxBackoffMs,
      this.config.candidateRefreshMs * 2 ** Math.min(10, this.consecutiveRefreshFailures),
    );
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = undefined;
      if (generation !== this.refreshGeneration) return;
      void this.refresh()
        .catch((error: unknown) => {
          console.error(
            `${this.logTag}[Flashblocks][候选刷新失败] 保留上一次缓存：${conciseError(error)}`,
          );
        })
        .finally(() => {
          this.scheduleRefresh(generation);
        });
    }, delayMs);
    this.refreshTimer.unref();
  }

  private warnPartial(channel: string, message: string) {
    const suppressed = this.partialWarningRateLimiter.record(channel);
    if (suppressed === undefined) return;
    console.warn(
      `${this.logTag}[Flashblocks][局部跳过] channel=${channel} ${message}${suppressed > 0 ? ` suppressed=${suppressed}` : ""}`,
    );
  }

  async refresh() {
    if (this.refreshInProgress) return this.refreshInProgress;

    this.refreshInProgress = (async () => {
      const fetchSnapshot = this.dataProvider.fetchNearRiskCandidateSnapshot?.bind(
        this.dataProvider,
      );
      const fetchCandidates = this.dataProvider.fetchNearRiskCandidates?.bind(this.dataProvider);
      if (!fetchSnapshot && !fetchCandidates) {
        throw new Error("Selected data provider does not support near-risk candidate discovery");
      }

      const startedAt = nowMs();
      const allowedMarkets = new Set(this.marketIds.map((marketId) => marketId.toLowerCase()));
      const args = [
        this.client,
        this.marketIds,
        this.config.candidateMaxHealthFactor,
        this.config.maxCandidates,
      ] as const;
      const snapshot: NearRiskCandidateSnapshot = fetchSnapshot
        ? await fetchSnapshot(...args)
        : {
            candidates: await fetchCandidates!(...args),
            refreshedMarketIds: this.marketIds,
            failedMarketIds: [],
          };
      const refreshedMarkets = new Set(snapshot.refreshedMarketIds.map((id) => id.toLowerCase()));
      const failedMarkets = new Set(snapshot.failedMarketIds.map((id) => id.toLowerCase()));
      // Reject ambiguous/malformed status before changing any addresses or timestamps.
      if (
        [...refreshedMarkets].some((id) => !allowedMarkets.has(id) || failedMarkets.has(id)) ||
        [...failedMarkets].some((id) => !allowedMarkets.has(id)) ||
        [...allowedMarkets].some((id) => !refreshedMarkets.has(id) && !failedMarkets.has(id)) ||
        (allowedMarkets.size > 0 && refreshedMarkets.size === 0)
      ) {
        throw new Error("candidate discovery returned incomplete or invalid market refresh status");
      }
      const retainedCandidates = this.apiCandidates.filter((candidate) =>
        failedMarkets.has(candidate.marketId.toLowerCase()),
      );
      // Failed markets keep every previously selected borrower, not merely a
      // newly recomputed quota. Only successful markets compete for freed slots.
      const refreshedCandidates = selectNearRiskCandidates(
        this.marketIds
          .filter((marketId) => refreshedMarkets.has(marketId.toLowerCase()))
          .map((marketId) =>
            snapshot.candidates.filter(
              (candidate) => candidate.marketId.toLowerCase() === marketId.toLowerCase(),
            ),
          ),
        Math.max(0, this.config.maxCandidates - retainedCandidates.length),
      );
      const candidates = [...retainedCandidates, ...refreshedCandidates];
      this.apiCandidates = this.marketIds.flatMap((marketId) =>
        candidates.filter(
          (candidate) => candidate.marketId.toLowerCase() === marketId.toLowerCase(),
        ),
      );
      const refreshedAt = Date.now();
      for (const marketId of refreshedMarkets) this.marketRefreshedAt.set(marketId, refreshedAt);
      this.consecutiveRefreshFailures =
        failedMarkets.size > 0 ? this.consecutiveRefreshFailures + 1 : 0;
      console.log(
        `${this.logTag}[Flashblocks][候选缓存] api=${this.apiCandidates.length} event=${this.eventCandidates.size} refreshedMarkets=${refreshedMarkets.size} failedMarkets=${failedMarkets.size} maxHF=${this.config.candidateMaxHealthFactor} refreshMs=${(nowMs() - startedAt).toFixed(1)}`,
      );
      if (failedMarkets.size > 0) {
        this.warnPartial(
          "candidate-refresh",
          `failed markets retained from cache: ${[...failedMarkets].join(",")}`,
        );
      }
    })()
      .catch((error: unknown) => {
        this.consecutiveRefreshFailures++;
        throw error;
      })
      .finally(() => {
        this.refreshInProgress = undefined;
      });

    return this.refreshInProgress;
  }

  async scanPending(): Promise<PendingScanResult> {
    const startedAt = nowMs();
    const candidates = this.snapshotCandidates();
    const marketIds = [
      ...new Set(candidates.map((candidate) => candidate.marketId.toLowerCase())),
    ] as Hex[];
    const { morpho, adaptiveCurveIrm } = getChainAddresses(this.chainId);
    const multicallAddress = this.client.chain.contracts?.multicall3?.address;
    if (!multicallAddress) throw new Error("chain config has no Multicall3 address");
    const metadataContracts = [
      {
        address: multicallAddress,
        abi: multicallMetadataAbi,
        functionName: "getBlockNumber",
      },
      {
        address: multicallAddress,
        abi: multicallMetadataAbi,
        functionName: "getCurrentBlockTimestamp",
      },
    ] as const;
    const pendingMarketContracts = marketIds.flatMap((marketId) => {
      const params = this.marketDefinitions.get(marketId.toLowerCase());
      if (!params) throw new Error(`missing immutable market definition for ${marketId}`);

      return [
        {
          address: morpho,
          abi: blueAbi,
          functionName: "market",
          args: [marketId],
        } as const,
        {
          address: params.oracle,
          abi: blueOracleAbi,
          functionName: "price",
        } as const,
        {
          address: adaptiveCurveIrm,
          abi: adaptiveCurveIrmAbi,
          functionName: "rateAtTarget",
          args: [marketId],
        } as const,
      ];
    });

    const positionContracts = candidates.map(
      (candidate) =>
        ({
          address: morpho,
          abi: blueAbi,
          functionName: "position",
          args: [candidate.marketId, candidate.user],
        }) as const,
    );
    const metadataResultCount = metadataContracts.length;
    const marketResultCount = pendingMarketContracts.length;
    const pendingContracts: readonly ContractFunctionParameters[] = [
      ...metadataContracts,
      ...pendingMarketContracts,
      ...positionContracts,
    ];
    let stateReadMs = 0;
    const stateReadStartedAt = nowMs();
    // Each provider's multicall is one atomic pending snapshot; a result is
    // always taken whole from a single provider, never merged.
    const readSnapshotVia = (client: HeadClient, recover?: () => boolean) =>
      readValidatedPendingState(
        () =>
          multicall(client, {
            allowFailure: true,
            blockTag: "pending",
            // Keep all metadata, markets and positions in one pending snapshot.
            // A JSON-RPC batch alone would not provide that consistency.
            // Zero disables viem's calldata-size chunking. The supported 500
            // candidates exceed 8192 bytes and must not span pending snapshots.
            batchSize: 0,
            contracts: pendingContracts,
          }),
        (results) => {
          const block = results[0];
          const time = results[1];
          // With allowFailure, viem turns a failed aggregate3 request into a
          // failure on every call. A timeout or rate limit there is a transport
          // problem the quota-aware transport already routed around, not
          // unusable pending state, so it must not pin the fallback route.
          if (block?.status === "failure" && isTransientProviderError(block.error)) {
            throw block.error;
          }
          if (
            block?.status !== "success" ||
            typeof block.result !== "bigint" ||
            time?.status !== "success" ||
            typeof time.result !== "bigint"
          ) {
            throw new UnusablePendingStateError("pending Multicall3 block metadata is unavailable");
          }
          assertUsablePendingClock(time.result, BigInt(Math.floor(Date.now() / 1_000)));
        },
        recover,
      );
    type PendingResults = Awaited<ReturnType<typeof readSnapshotVia>>;
    const metaOfResults = (results: PendingResults) => {
      const block = results[0];
      const time = results[1];
      return block?.status === "success" &&
        typeof block.result === "bigint" &&
        time?.status === "success" &&
        typeof time.result === "bigint"
        ? { blockNumber: block.result, timestamp: time.result }
        : undefined;
    };
    const maxLagSeconds = BigInt(
      this.config.maxPendingLagSeconds ?? DEFAULT_FLASHBLOCKS_MAX_PENDING_LAG_SECONDS,
    );
    const minBlockNumber = this.headTracker.minimumAcceptableBlock(
      BigInt(this.config.pendingBlockTolerance ?? DEFAULT_FLASHBLOCKS_PENDING_BLOCK_TOLERANCE),
    );
    // Only the primary read may move the shared transport onto the fallback
    // route, and only while this scan still wants its answer: a read abandoned
    // by the grace window or deadline must not pin the fallback for 30s.
    let readsSettled = false;
    const recoverPrimary = this.recoverPendingState;
    const readPrimary = () =>
      readSnapshotVia(this.client, recoverPrimary && (() => !readsSettled && recoverPrimary()));
    const secondary = this.secondaryClient;
    const staleGraceMs = this.config.scanStaleGraceMs ?? DEFAULT_FLASHBLOCKS_SCAN_STALE_GRACE_MS;
    // One deadline for all rounds, always inside the process watchdog.
    const readDeadlineAt =
      stateReadStartedAt +
      Math.min(
        this.config.scanReadDeadlineMs ?? DEFAULT_FLASHBLOCKS_SCAN_READ_DEADLINE_MS,
        FLASHBLOCK_PROCESS_WATCHDOG_MS - 1_000,
      );
    // One round = one read per provider. With a second provider the fresher
    // snapshot wins and a current primary never waits for the secondary.
    const readRound = () =>
      raceFreshest(
        secondary ? [readPrimary, () => readSnapshotVia(secondary)] : [readPrimary],
        metaOfResults,
        {
          maxLagSeconds,
          minBlockNumber,
          staleGraceMs,
          deadlineMs: Math.max(0, readDeadlineAt - nowMs()),
        },
      );
    // The load balancer behind a public RPC can answer from a backend several
    // blocks behind. Scans measure and report that lag; they re-read only when
    // configured to, since scans already repeat quickly and extra reads feed
    // rate limits. Any liquidation a stale scan suggests is re-checked by the
    // freshness-gated simulation before anything is signed.
    let snapshot: FreshestRead<RacedRead<PendingResults>>;
    try {
      snapshot = await readFreshest(readRound, (round) => round.meta, {
        maxLagSeconds,
        maxAttempts:
          this.config.scanFreshnessAttempts ?? DEFAULT_FLASHBLOCKS_SCAN_FRESHNESS_ATTEMPTS,
        minBlockNumber,
      });
    } finally {
      readsSettled = true;
    }
    const raceCutoff = snapshot.value.cutoff;
    const pendingResults = snapshot.value.value;
    const snapshotSource = snapshot.value.source === 0 ? "primary" : "secondary";
    const secondaryReadFailures = secondary ? snapshot.value.failures : 0;
    if (snapshot.meta) this.headTracker.observe(snapshot.meta.blockNumber);
    if (!snapshot.fresh) {
      this.warnPartial(
        "stale-pending",
        `every pending read was stale (rounds=${snapshot.attempts} providers=${secondary ? 2 : 1}); using ${snapshotSource} block=${snapshot.meta?.blockNumber} lag=${snapshot.lagSeconds}s newestSeen=${this.headTracker.highestBlock}`,
      );
    }
    if (secondaryReadFailures > 0) {
      this.warnPartial(
        "secondary-read",
        `a pending read failed on one provider; scanned with the ${snapshotSource} snapshot`,
      );
    }
    stateReadMs = nowMs() - stateReadStartedAt;

    const metadataResults = pendingResults.slice(0, metadataResultCount);
    const pendingMarketResults = pendingResults.slice(
      metadataResultCount,
      metadataResultCount + marketResultCount,
    );
    const positionResults = pendingResults.slice(metadataResultCount + marketResultCount);
    const blockNumberResult = metadataResults[0];
    const blockTimestampResult = metadataResults[1];
    if (
      blockNumberResult?.status !== "success" ||
      typeof blockNumberResult.result !== "bigint" ||
      blockTimestampResult?.status !== "success" ||
      typeof blockTimestampResult.result !== "bigint"
    ) {
      throw new Error("pending Multicall3 block metadata is unavailable");
    }
    const pendingBlockNumber = blockNumberResult.result;
    const pendingBlockTimestamp = blockTimestampResult.result;
    const wallClockTimestamp = BigInt(Math.floor(Date.now() / 1_000));
    const accrualPolicy = resolveAccrualTimestamp(
      pendingBlockTimestamp,
      pendingBlockTimestamp,
      wallClockTimestamp,
    );
    if (accrualPolicy.clamped) {
      this.warnPartial(
        "clock-skew",
        `pending accrual timestamp clamped clockDelta=${accrualPolicy.clockDeltaSeconds}s; wall-clock projection disabled`,
      );
    }

    const marketMap = new Map<string, Market>();
    const marketErrors: string[] = [];
    for (const [index, marketId] of marketIds.entries()) {
      const params = this.marketDefinitions.get(marketId.toLowerCase());
      const stateResult = pendingMarketResults[index * 3];
      const priceResult = pendingMarketResults[index * 3 + 1];
      const rateResult = pendingMarketResults[index * 3 + 2];
      const usesAdaptiveIrm = params?.irm.toLowerCase() === adaptiveCurveIrm.toLowerCase();
      if (!params || stateResult?.status !== "success" || !Array.isArray(stateResult.result)) {
        marketErrors.push(`${marketId}: market state unavailable`);
        continue;
      }
      if (
        params.oracle.toLowerCase() !== zeroAddress &&
        (priceResult?.status !== "success" || typeof priceResult.result !== "bigint")
      ) {
        marketErrors.push(`${marketId}: oracle price unavailable`);
        continue;
      }
      if (
        usesAdaptiveIrm &&
        (rateResult?.status !== "success" || typeof rateResult.result !== "bigint")
      ) {
        marketErrors.push(`${marketId}: adaptive IRM rate unavailable`);
        continue;
      }

      const [
        totalSupplyAssets,
        totalSupplyShares,
        totalBorrowAssets,
        totalBorrowShares,
        lastUpdate,
        fee,
      ] = stateResult.result as unknown as readonly [
        bigint,
        bigint,
        bigint,
        bigint,
        bigint,
        bigint,
      ];
      const market = new Market({
        params,
        totalSupplyAssets,
        totalSupplyShares,
        totalBorrowAssets,
        totalBorrowShares,
        lastUpdate,
        fee,
        price:
          priceResult?.status === "success" && typeof priceResult.result === "bigint"
            ? priceResult.result
            : undefined,
        rateAtTarget:
          usesAdaptiveIrm &&
          rateResult?.status === "success" &&
          typeof rateResult.result === "bigint"
            ? rateResult.result
            : undefined,
      });
      const { timestamp } = resolveAccrualTimestamp(
        pendingBlockTimestamp,
        market.lastUpdate,
        wallClockTimestamp,
      );
      marketMap.set(marketId.toLowerCase(), market.accrueInterest(timestamp));
    }
    if (marketErrors.length > 0) {
      this.warnPartial(
        "market-read",
        `marketReads=${marketErrors.length}/${marketIds.length} ${marketErrors.join(" | ")}`,
      );
    }

    const positions: AccrualPosition[] = [];
    let positionsRead = 0;
    let minimumHealthFactor: number | undefined;

    for (const [index, result] of positionResults.entries()) {
      if (result.status !== "success" || !Array.isArray(result.result)) continue;
      const candidate = candidates[index];
      if (!candidate) continue;
      const market = marketMap.get(candidate.marketId.toLowerCase());
      if (!market) continue;

      const [supplyShares, borrowShares, collateral] = result.result as unknown as readonly [
        bigint,
        bigint,
        bigint,
      ];
      const position = new AccrualPosition(
        {
          user: candidate.user,
          supplyShares,
          borrowShares,
          collateral,
        },
        market,
      );
      positionsRead++;

      const healthFactor = healthFactorNumber(position);
      if (
        healthFactor !== undefined &&
        (minimumHealthFactor === undefined || healthFactor < minimumHealthFactor)
      ) {
        minimumHealthFactor = healthFactor;
      }
      if (position.isLiquidatable === true && (position.seizableCollateral ?? 0n) > 0n) {
        positions.push(position);
      }
    }
    if (positionsRead !== candidates.length) {
      this.warnPartial("position-read", `readablePositions=${positionsRead}/${candidates.length}`);
    }

    return {
      positions,
      metrics: {
        candidates: candidates.length,
        positionsRead,
        liquidatable: positions.length,
        readMs: nowMs() - startedAt,
        stateReadMs,
        pendingBlockNumber,
        // Real snapshot time only; left unset (direct mode then fails closed)
        // when the snapshot metadata does not describe the reported block.
        pendingBlockTimestamp:
          snapshot.meta !== undefined && snapshot.meta.blockNumber === pendingBlockNumber
            ? snapshot.meta.timestamp
            : undefined,
        minimumHealthFactor,
        pendingClockDeltaSeconds: Number(accrualPolicy.clockDeltaSeconds),
        staleTimestampClamped: accrualPolicy.clamped,
        pendingLagSeconds:
          snapshot.lagSeconds === undefined ? undefined : Number(snapshot.lagSeconds),
        freshnessAttempts: snapshot.attempts,
        stalePending: !snapshot.fresh,
        snapshotSource,
        secondaryReadFailures,
        raceCutoff,
      },
    };
  }

  getCandidateCacheAgeMs() {
    // Readiness means complete discovery coverage, not just a fresh subset.
    // Unknown markets remain undefined; failed ones retain their true old age.
    const timestamps = this.marketIds.map((id) => this.marketRefreshedAt.get(id.toLowerCase()));
    if (timestamps.some((timestamp) => timestamp === undefined)) return undefined;
    return timestamps.length === 0 ? 0 : Date.now() - Math.min(...(timestamps as number[]));
  }

  getPendingLogFilters() {
    return this.pendingLogFilters.map((filter) => ({
      ...filter,
      address: Array.isArray(filter.address) ? [...filter.address] : filter.address,
      topics: filter.topics?.map((topic) => (Array.isArray(topic) ? [...topic] : topic)),
    }));
  }

  /**
   * Adds a borrower touched by a pending Morpho mutation immediately. This
   * closes the API-refresh blind spot for a newly opened or resized position.
   */
  ingestPendingLog(log: PendingLogLike) {
    const { morpho } = getChainAddresses(this.chainId);
    const candidate = decodeMorphoRiskCandidate(log, morpho, this.marketIds);
    if (!candidate) return false;
    const key = `${candidate.marketId.toLowerCase()}:${candidate.user.toLowerCase()}`;
    this.eventCandidates.set(key, {
      candidate,
      expiresAt: Date.now() + EVENT_CANDIDATE_TTL_MS,
    });
    this.pruneEventCandidates();
    return true;
  }

  private async refreshWithRetry() {
    let lastError: unknown;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        await this.refresh();
        return;
      } catch (error) {
        lastError = error;
        if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, attempt * 1_000));
      }
    }
    throw new Error(`candidate discovery failed after 3 attempts: ${conciseError(lastError)}`);
  }

  private async loadMarketDefinitions(generation: number) {
    const results = await Promise.all(
      this.marketIds.map(async (marketId) => {
        const market = await retryTransientStartupRead(() =>
          fetchMarket(marketId as MarketId, this.client, {
            chainId: this.chainId,
            deployless: false,
          }),
        );
        if (market.id.toLowerCase() !== marketId.toLowerCase()) {
          throw new Error(`market definition hash mismatch for ${marketId}`);
        }
        return [marketId.toLowerCase(), market.params] as const;
      }),
    );
    if (generation === this.refreshGeneration) this.marketDefinitions = new Map(results);
  }

  private snapshotCandidates() {
    this.pruneEventCandidates();
    const deduplicated = new Map<string, NearRiskCandidate>();
    for (const { candidate } of this.eventCandidates.values()) {
      deduplicated.set(
        `${candidate.marketId.toLowerCase()}:${candidate.user.toLowerCase()}`,
        candidate,
      );
    }
    for (const candidate of this.apiCandidates) {
      const key = `${candidate.marketId.toLowerCase()}:${candidate.user.toLowerCase()}`;
      if (!deduplicated.has(key)) deduplicated.set(key, candidate);
    }
    return [...deduplicated.values()].slice(0, this.config.maxCandidates);
  }

  private pruneEventCandidates() {
    const now = Date.now();
    for (const [key, value] of this.eventCandidates) {
      if (value.expiresAt <= now) this.eventCandidates.delete(key);
    }
    while (this.eventCandidates.size > this.config.maxCandidates) {
      const oldest = [...this.eventCandidates.entries()].sort(
        (a, b) => a[1].expiresAt - b[1].expiresAt,
      )[0];
      if (!oldest) break;
      this.eventCandidates.delete(oldest[0]);
    }
  }

  private async loadPendingLogFilters(generation: number) {
    if (generation !== this.refreshGeneration) return;
    // Only the pendingLogs WebSocket subscription consumes these filters. Other
    // triggers skip the oracle discovery reads, which cost 1-2 minutes of
    // startup on a slow public RPC (2026-09-24).
    if (this.config.wsSubscription !== "pendingLogs") {
      this.pendingLogFilters = [];
      console.log(
        `${this.logTag}[Flashblocks][触发过滤] skipped: trigger=${this.config.wsSubscription ?? "unset"} does not use pendingLogs filters`,
      );
      return;
    }

    const { morpho } = getChainAddresses(this.chainId);
    const triggerAddresses = new Set<string>();
    const oracles = new Set<Address>();
    for (const params of this.marketDefinitions.values()) {
      const oracle = getAddress(params.oracle);
      if (oracle.toLowerCase() === zeroAddress) continue;
      oracles.add(oracle);
      triggerAddresses.add(oracle.toLowerCase());
    }

    const addressResult = (result: { status: string; result?: unknown }) =>
      result.status === "success" &&
      typeof result.result === "string" &&
      isAddress(result.result) &&
      result.result.toLowerCase() !== zeroAddress
        ? getAddress(result.result)
        : undefined;
    let incomplete: string | undefined;

    // One multicall per layer instead of up to 48 sequential reads. A call that
    // reverts is an answer (the oracle is not a MorphoChainlinkOracleV2, or the
    // feed is an adapter rather than a proxy); only a failed request is retried.
    const feedCalls = [...oracles].flatMap((address) =>
      ORACLE_FEED_FUNCTIONS.map((functionName) => ({
        address,
        abi: morphoChainlinkOracleV2Abi,
        functionName,
      })),
    );
    const sources = new Set<Address>();
    try {
      for (const result of await this.readStartupMulticall(feedCalls)) {
        const source = addressResult(result);
        if (source) sources.add(source);
      }
    } catch (error) {
      incomplete = `oracle feeds unavailable: ${conciseError(error)}`;
    }
    if (generation !== this.refreshGeneration) return;
    for (const source of sources) triggerAddresses.add(source.toLowerCase());

    // Chainlink proxy contracts forward reads but the OCR aggregator
    // emits NewTransmission. Subscribe to both so either deployment
    // layout triggers the same pending-state scan.
    if (sources.size > 0) {
      try {
        const aggregatorCalls = [...sources].map((address) => ({
          address,
          abi: chainlinkProxyAbi,
          functionName: "aggregator" as const,
        }));
        for (const result of await this.readStartupMulticall(aggregatorCalls)) {
          const aggregator = addressResult(result);
          if (aggregator) triggerAddresses.add(aggregator.toLowerCase());
        }
      } catch (error) {
        incomplete = `feed aggregators unavailable: ${conciseError(error)}`;
      }
    }
    if (generation !== this.refreshGeneration) return;
    if (incomplete) {
      // Every oracle address is still subscribed and the periodic pending scan
      // covers any price move; a missing feed only delays the event trigger.
      console.warn(
        `${this.logTag}[Flashblocks][触发过滤] incomplete after ${STARTUP_READ_ATTEMPTS} attempts, periodic scans still cover these markets: ${incomplete}`,
      );
    }

    const filters: PendingLogFilter[] = [
      {
        label: "morpho-risk",
        address: morpho,
        topics: [MORPHO_RISK_EVENT_TOPICS, this.marketIds],
      },
    ];
    if (triggerAddresses.size > 0) {
      filters.push({
        label: "oracle",
        address: [...triggerAddresses].map((address) => getAddress(address)),
      });
    }
    this.pendingLogFilters = filters;
    console.log(
      `${this.logTag}[Flashblocks][触发过滤] subscriptions=${filters.length} oracleAddresses=${triggerAddresses.size} markets=${this.marketIds.length}`,
    );
  }

  private readStartupMulticall(contracts: readonly ContractFunctionParameters[]) {
    return retryTransientStartupRead(async () => {
      const results = await multicall(this.client, {
        allowFailure: true,
        batchSize: 0,
        contracts,
      });
      // With allowFailure, a failed request surfaces as a failure on every
      // call; retry it instead of reading it as "no such feed".
      const failedRequest = results.find(
        (result) => result.status === "failure" && isTransientProviderError(result.error),
      );
      if (failedRequest?.status === "failure") throw failedRequest.error;
      return results;
    });
  }
}

/**
 * Keeps at most one decision pipeline active. If several 200 ms heads arrive
 * while it is busy, it discards stale intermediate triggers and immediately
 * evaluates the newest pending state next.
 */
export class FlashblocksRaceRunner {
  private nextTrigger?: FlashblockTrigger;
  private running = false;
  private stopped = false;
  private lifecycleGeneration = 0;
  private started = false;
  private startInFlight?: Promise<void>;
  private sequence = 0;
  private coalesced = 0;
  /** Scans that needed more than one pending read before one was current. */
  private freshnessRetriedScans = 0;
  /** Scans that ran on a stale snapshot because every read in the budget was stale. */
  private stalePendingScans = 0;
  /** Scans that used the secondary provider's snapshot because it was fresher. */
  private secondarySnapshotScans = 0;
  /** Individual provider reads that failed outright while the scan itself succeeded. */
  private providerReadFailures = 0;
  /** Scans whose reads were ended by the stale grace window or read deadline. */
  private raceCutoffScans = 0;
  private lastReceivedAt?: number;
  private headIntervals: number[] = [];
  private scanLatencies: number[] = [];
  private blockReadLatencies: number[] = [];
  private stateReadLatencies: number[] = [];
  private decisionLatencies: number[] = [];
  private lastScanStartedAt?: number;
  private unwatch?: () => void;
  private warmTimer?: NodeJS.Timeout;
  private feeTimer?: NodeJS.Timeout;
  private adaptiveTimer?: NodeJS.Timeout;
  private failureCount = 0;
  private executionFailures = 0;
  private consecutiveExecutionFailures = 0;
  private executionBusySkips = 0;
  private executionTimeoutRecoveries = 0;
  private executionLease?: ExecutionLease;
  private executionStartedAt?: number;
  private executionDeadlineAt?: number;
  private executionInFlight?: Promise<
    { status: "success" } | { status: "failure"; error: unknown }
  >;
  private capabilityChecked = false;
  private ws?: unknown;
  private reconnectTimer?: NodeJS.Timeout;
  private subscriptionAckTimer?: NodeJS.Timeout;
  private reconnectAttempts = 0;
  private lastWssSignalAt?: number;
  private lastScanCompletedAt?: number;
  private processedScans = 0;
  private readonly armedMode: AdaptiveArmedMode;
  private wsConnected = false;
  private acknowledgedSubscriptions = new Set<number>();
  private pendingSubscriptionLabels = new Map<number, string>();
  private unsubscribeQuotaCircuit?: () => void;
  private quotaFallbackLogged = false;
  private feeRefreshFailures = 0;
  private pendingClockDeltaSeconds?: number;
  private staleTimestampClamped?: boolean;
  private minimumHealthFactor?: number;

  constructor(
    private readonly logTag: string,
    private readonly client: HeadClient,
    private readonly scanner: PendingCandidateScanner,
    private readonly bot: LiquidationBot,
    private readonly config: FlashblocksConfig,
    private readonly quotaCircuit?: ProviderQuotaCircuit,
  ) {
    this.armedMode = new AdaptiveArmedMode(config.armedMaxHealthFactor, config.armedDurationMs);
  }

  private get cacheRefreshMs() {
    return this.config.priceCacheMs;
  }

  private get minScanIntervalMs() {
    return this.config.minScanIntervalMs;
  }

  private get wsUrl() {
    return this.config.wsUrl;
  }

  private get wsSubscription(): FlashblocksSubscription {
    return this.config.wsSubscription;
  }

  start(): Promise<void> {
    if (this.startInFlight) return this.startInFlight;
    if (this.started) return Promise.resolve();
    this.started = true;
    const generation = ++this.lifecycleGeneration;
    this.stopped = false;
    const startup = this.startLifecycle(generation)
      .catch((error: unknown) => {
        // An old startup rejection must not tear down its replacement.
        if (generation === this.lifecycleGeneration) this.stop();
        throw error;
      })
      .finally(() => {
        if (this.startInFlight === startup) this.startInFlight = undefined;
      });
    this.startInFlight = startup;
    return startup;
  }

  private async startLifecycle(generation: number) {
    this.unsubscribeQuotaCircuit = this.quotaCircuit?.onOpen(() => {
      if (this.stopped || generation !== this.lifecycleGeneration) return;
      this.activateHttpFallback();
    });
    await this.scanner.start();
    // stop(), including stop/start reuse, revokes this startup continuation.
    if (this.stopped || generation !== this.lifecycleGeneration) return;
    const httpOnly = usesHttpPolling(this.wsSubscription, this.quotaCircuit?.isOpen);
    console.log(
      `${this.logTag}[Flashblocks][启动] trigger=${httpOnly ? "HTTP polling (degraded)" : `WebSocket ${this.wsSubscription}`}；pending状态扫描 idle=${this.config.idleScanIntervalMs}ms armed=${this.config.armedScanIntervalMs}ms thresholdHF=${this.config.armedMaxHealthFactor} minGap=${this.minScanIntervalMs}ms。`,
    );

    if (httpOnly) {
      if (this.quotaCircuit?.isOpen) this.activateHttpFallback();
    } else if (this.wsSubscription !== "newHeads") {
      if (!this.wsUrl) {
        throw new Error(`Flashblocks wsUrl is required for ${this.wsSubscription} subscription`);
      }
      this.connectFlashblocksSocket();
    } else {
      this.unwatch = watchBlockNumber(this.client, {
        onBlockNumber: (blockNumber) => {
          this.enqueue(blockNumber);
        },
        onError: (error) => {
          console.error(`${this.logTag}[Flashblocks][订阅错误] ${conciseError(error)}`);
        },
      });
    }

    // A periodic pending read covers interest-only threshold crossings and
    // serves as a fallback when the filtered event stream is quiet. The timer
    // speeds up only while a cached position is close to liquidation.
    this.scheduleAdaptivePoll();

    const warmIntervalMs = httpOnly
      ? Math.max(30_000, this.cacheRefreshMs)
      : Math.max(5_000, Math.floor(this.cacheRefreshMs / 2));
    this.warmTimer = setInterval(() => {
      void this.bot.warmFastPath().catch((error: unknown) => {
        console.warn(`${this.logTag}[Flashblocks][后台预热失败] ${conciseError(error)}`);
      });
    }, warmIntervalMs);
    this.warmTimer.unref();
    // HTTP-only mode intentionally avoids a permanent one-request-per-second
    // fee loop. A liquidation decision refreshes a stale quote on demand.
    if (
      this.bot.usesDirectFastPath ||
      shouldRunContinuousFeeWarm(this.wsSubscription, this.quotaCircuit?.isOpen)
    ) {
      this.startFeeWarmTimer();
    }
  }

  stop() {
    this.stopped = true;
    this.lifecycleGeneration++;
    this.started = false;
    this.startInFlight = undefined;
    this.nextTrigger = undefined;
    this.executionLease?.cancel("liquidation runner stopped; no further submission permitted");
    const unwatch = this.unwatch;
    this.unwatch = undefined;
    const ws = this.ws;
    this.ws = undefined;
    unwatch?.();
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    if (this.subscriptionAckTimer) clearTimeout(this.subscriptionAckTimer);
    this.subscriptionAckTimer = undefined;
    if (ws && !unwatch) {
      try {
        (ws as any).close();
      } catch {
        // ignore
      }
    }
    if (this.warmTimer) clearInterval(this.warmTimer);
    this.warmTimer = undefined;
    if (this.feeTimer) clearTimeout(this.feeTimer);
    this.feeTimer = undefined;
    if (this.adaptiveTimer) clearTimeout(this.adaptiveTimer);
    this.adaptiveTimer = undefined;
    this.unsubscribeQuotaCircuit?.();
    this.unsubscribeQuotaCircuit = undefined;
    this.scanner.stop();
  }

  snapshot() {
    const now = nowMs();
    const httpOnly = usesHttpPolling(this.wsSubscription, this.quotaCircuit?.isOpen);
    const requiredSubscriptions = httpOnly
      ? 0
      : this.wsSubscription === "pendingLogs"
        ? this.scanner.getPendingLogFilters().length
        : 1;
    const quota = this.quotaCircuit?.snapshot();
    return {
      running: !this.stopped,
      wsConnected: httpOnly || this.wsSubscription === "newHeads" ? true : this.wsConnected,
      subscriptionsReady:
        httpOnly ||
        this.wsSubscription === "newHeads" ||
        this.acknowledgedSubscriptions.size >= requiredSubscriptions,
      requiredSubscriptions,
      acknowledgedSubscriptions: this.acknowledgedSubscriptions.size,
      processedScans: this.processedScans,
      consecutiveFailures: this.failureCount,
      executionFailures: this.executionFailures,
      consecutiveExecutionFailures: this.consecutiveExecutionFailures,
      executionBusySkips: this.executionBusySkips,
      executionTimeoutRecoveries: this.executionTimeoutRecoveries,
      executionInFlight: this.executionInFlight !== undefined,
      executionAgeMs:
        this.executionStartedAt === undefined ? undefined : now - this.executionStartedAt,
      executionOverdue:
        this.executionInFlight !== undefined &&
        this.executionDeadlineAt !== undefined &&
        now >= this.executionDeadlineAt,
      executionSubmissionStarted: this.executionLease?.submissionStarted ?? false,
      executionPhase: this.executionLease?.phase,
      lastScanAgeMs:
        this.lastScanCompletedAt === undefined ? undefined : now - this.lastScanCompletedAt,
      candidateCacheAgeMs: this.scanner.getCandidateCacheAgeMs(),
      armed: this.isArmed(),
      inFlight: this.running,
      coalesced: this.coalesced,
      degraded: httpOnly,
      transportMode: httpOnly ? "public-http" : "flashblocks",
      degradedReason:
        quota?.reason ??
        (this.wsSubscription === "httpPolling" ? "configured-http-polling" : undefined),
      pendingClockDeltaSeconds: this.pendingClockDeltaSeconds,
      staleTimestampClamped: this.staleTimestampClamped,
      freshnessRetriedScans: this.freshnessRetriedScans,
      stalePendingScans: this.stalePendingScans,
      secondarySnapshotScans: this.secondarySnapshotScans,
      providerReadFailures: this.providerReadFailures,
      raceCutoffScans: this.raceCutoffScans,
    };
  }

  private startFeeWarmTimer() {
    if (this.feeTimer) return;
    const generation = this.lifecycleGeneration;
    const schedule = (delayMs: number) => {
      if (
        this.stopped ||
        generation !== this.lifecycleGeneration ||
        (usesHttpPolling(this.wsSubscription, this.quotaCircuit?.isOpen) &&
          !this.bot.usesDirectFastPath) ||
        this.feeTimer
      ) {
        return;
      }
      this.feeTimer = setTimeout(() => {
        this.feeTimer = undefined;
        void this.bot
          .warmFeeQuote()
          .then(() => {
            if (this.stopped || generation !== this.lifecycleGeneration) return;
            this.feeRefreshFailures = 0;
            schedule(1_000);
          })
          .catch((error: unknown) => {
            if (this.stopped || generation !== this.lifecycleGeneration) return;
            this.feeRefreshFailures++;
            const retryMs = Math.min(60_000, 1_000 * 2 ** Math.min(6, this.feeRefreshFailures));
            if (this.feeRefreshFailures === 1 || this.feeRefreshFailures % 10 === 0) {
              console.warn(
                `${this.logTag}[Flashblocks][费率刷新失败] consecutive=${this.feeRefreshFailures} retryMs=${retryMs} ${conciseError(error)}`,
              );
            }
            schedule(retryMs);
          });
      }, delayMs);
      this.feeTimer.unref();
    };
    schedule(1_000);
  }

  private activateHttpFallback() {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    if (this.subscriptionAckTimer) clearTimeout(this.subscriptionAckTimer);
    this.subscriptionAckTimer = undefined;
    if (this.feeTimer) clearTimeout(this.feeTimer);
    this.feeTimer = undefined;
    const unwatch = this.unwatch;
    this.unwatch = undefined;
    try {
      unwatch?.();
    } catch {
      // The adaptive HTTP scanner remains active.
    }
    this.wsConnected = false;
    this.acknowledgedSubscriptions.clear();
    // A success from the exhausted provider cannot establish readiness for
    // the replacement transport. The next successful pending eth_call does.
    this.lastScanCompletedAt = undefined;
    const ws = this.ws;
    this.ws = undefined;
    if (ws && !unwatch) {
      try {
        (ws as any).close();
      } catch {
        // The adaptive HTTP scanner remains active.
      }
    }
    if (!this.quotaFallbackLogged) {
      this.quotaFallbackLogged = true;
      console.warn(
        `${this.logTag}[Flashblocks][降级] provider monthly quota exhausted; WSS reconnect disabled, continuing adaptive pending-state scans over public HTTP.`,
      );
    }
  }

  private connectFlashblocksSocket() {
    if (this.stopped) return;
    const NativeWebSocket = (globalThis as any).WebSocket;
    if (typeof NativeWebSocket !== "function") {
      throw new Error("WebSocket is not available in this runtime");
    }
    if (!this.wsUrl) {
      throw new Error(`Flashblocks wsUrl is required for ${this.wsSubscription} subscription`);
    }

    const ws = new NativeWebSocket(this.wsUrl);
    let transportErrorHandled = false;
    this.ws = ws;
    this.wsConnected = false;
    this.acknowledgedSubscriptions.clear();
    this.pendingSubscriptionLabels.clear();
    this.unwatch = () => {
      try {
        ws.close();
      } catch {
        // ignore
      }
    };

    ws.onopen = () => {
      if (this.stopped || this.ws !== ws) return;
      this.wsConnected = true;
      this.lastWssSignalAt = nowMs();
      if (this.wsSubscription === "pendingLogs") {
        const filters = this.scanner.getPendingLogFilters();
        if (filters.length === 0) {
          console.error(`${this.logTag}[Flashblocks][订阅拒绝] no pendingLogs filters`);
          ws.close();
          return;
        }
        buildPendingLogSubscriptionRequests(filters).forEach((request, index) => {
          const filter = filters[index];
          if (!filter) return;
          const id = request.id;
          this.pendingSubscriptionLabels.set(id, filter.label);
          ws.send(JSON.stringify(request));
        });
      } else {
        this.pendingSubscriptionLabels.set(1, this.wsSubscription);
        ws.send(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "eth_subscribe",
            params:
              this.wsSubscription === "newFlashblockTransactions"
                ? ["newFlashblockTransactions", false]
                : ["newFlashblocks"],
          }),
        );
      }
      this.subscriptionAckTimer = setTimeout(() => {
        if (this.stopped || this.ws !== ws) return;
        if (this.acknowledgedSubscriptions.size < this.pendingSubscriptionLabels.size) {
          console.error(
            `${this.logTag}[Flashblocks][订阅超时] ack=${this.acknowledgedSubscriptions.size}/${this.pendingSubscriptionLabels.size}，关闭连接并退避重连。`,
          );
          ws.close();
        }
      }, 10_000);
      this.subscriptionAckTimer.unref();
    };
    ws.onerror = () => {
      if (this.stopped || this.ws !== ws || transportErrorHandled) return;
      transportErrorHandled = true;
      console.error(`${this.logTag}[Flashblocks][订阅错误] WebSocket transport error`);
      try {
        ws.close();
      } catch {
        this.scheduleFlashblocksReconnect();
      }
    };
    ws.onclose = (event: { reason?: unknown }) => {
      if (this.ws !== ws) return;
      this.quotaCircuit?.tripIfTerminal(event.reason);
      this.ws = undefined;
      this.wsConnected = false;
      this.acknowledgedSubscriptions.clear();
      if (this.subscriptionAckTimer) clearTimeout(this.subscriptionAckTimer);
      this.subscriptionAckTimer = undefined;
      if (!this.stopped && !this.quotaCircuit?.isOpen) this.scheduleFlashblocksReconnect();
    };
    ws.onmessage = (event: any) => {
      if (this.stopped || this.ws !== ws) return;
      const messageReceivedAt = nowMs();
      let payload: unknown;
      try {
        payload = JSON.parse(
          typeof event.data === "string" ? event.data : new TextDecoder().decode(event.data),
        );
      } catch {
        return;
      }
      if (typeof payload === "object" && payload !== null && "error" in payload) {
        if (this.quotaCircuit?.tripIfTerminal((payload as { error?: unknown }).error)) return;
        console.error(
          `${this.logTag}[Flashblocks][订阅拒绝] ${conciseError((payload as { error?: unknown }).error)}`,
        );
        try {
          ws.close();
        } catch {
          this.scheduleFlashblocksReconnect();
        }
        return;
      }
      if (
        typeof payload === "object" &&
        payload !== null &&
        typeof (payload as { id?: unknown }).id === "number" &&
        "result" in payload
      ) {
        const id = (payload as unknown as { id: number }).id;
        this.acknowledgedSubscriptions.add(id);
        const label = this.pendingSubscriptionLabels.get(id) ?? this.wsSubscription;
        console.log(
          `${this.logTag}[Flashblocks][订阅就绪] mode=${this.wsSubscription} filter=${label} ack=${this.acknowledgedSubscriptions.size}/${this.pendingSubscriptionLabels.size}`,
        );
        if (this.wsSubscription !== "newHeads") this.capabilityChecked = true;
        if (this.acknowledgedSubscriptions.size >= this.pendingSubscriptionLabels.size) {
          this.reconnectAttempts = 0;
          if (this.subscriptionAckTimer) clearTimeout(this.subscriptionAckTimer);
          this.subscriptionAckTimer = undefined;
        }
        return;
      }
      if (
        typeof payload !== "object" ||
        payload === null ||
        (payload as { method?: string }).method !== "eth_subscription"
      ) {
        return;
      }
      this.lastWssSignalAt = messageReceivedAt;
      const params = (
        payload as {
          params?: {
            result?: PendingLogLike & {
              base?: { block_number?: unknown };
              metadata?: { block_number?: unknown };
            };
          };
        }
      ).params;
      if (this.wsSubscription === "pendingLogs" && params?.result) {
        this.scanner.ingestPendingLog(params.result);
      }
      const blockNumber =
        this.wsSubscription === "newFlashblocks"
          ? (decodeHexBigInt(params?.result?.base?.block_number) ??
            (typeof params?.result?.metadata?.block_number === "number"
              ? BigInt(params.result.metadata.block_number)
              : BigInt(this.sequence)))
          : this.wsSubscription === "pendingLogs"
            ? (decodeHexBigInt(params?.result?.blockNumber) ?? BigInt(this.sequence))
            : BigInt(this.sequence);
      this.enqueue(blockNumber, messageReceivedAt, true, this.wsSubscription === "pendingLogs");
    };
  }

  private scheduleFlashblocksReconnect() {
    if (this.stopped || this.reconnectTimer || this.quotaCircuit?.isOpen) return;
    this.reconnectAttempts++;
    const delayMs = Math.min(30_000, 1_000 * 2 ** Math.min(5, this.reconnectAttempts - 1));
    console.warn(
      `${this.logTag}[Flashblocks][重连] attempt=${this.reconnectAttempts} delayMs=${delayMs} subscription=${this.wsSubscription}。`,
    );
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      try {
        this.connectFlashblocksSocket();
      } catch (error) {
        console.error(`${this.logTag}[Flashblocks][重连失败] ${conciseError(error)}`);
        this.scheduleFlashblocksReconnect();
      }
    }, delayMs);
    this.reconnectTimer.unref();
  }

  private isArmed() {
    return shouldUseArmedScanInterval(
      this.wsSubscription,
      this.quotaCircuit?.isOpen ?? false,
      this.minimumHealthFactor,
      this.config.armedMaxHealthFactor,
      this.armedMode.isArmed(),
    );
  }

  private scheduleAdaptivePoll() {
    if (this.stopped) return;
    const interval = this.isArmed()
      ? this.config.armedScanIntervalMs
      : this.config.idleScanIntervalMs;
    this.adaptiveTimer = setTimeout(() => {
      this.adaptiveTimer = undefined;
      if (this.stopped) return;
      this.enqueue(BigInt(this.sequence), nowMs(), false);
      this.scheduleAdaptivePoll();
    }, interval);
    this.adaptiveTimer.unref();
  }

  private updateArmedState(minimumHealthFactor: number | undefined, forceArm = false) {
    const wasArmed = this.isArmed();
    this.minimumHealthFactor = minimumHealthFactor;
    const observation = this.armedMode.observe(minimumHealthFactor, forceArm);
    const armed = this.isArmed();
    const httpOnly = usesHttpPolling(this.wsSubscription, this.quotaCircuit?.isOpen);
    const activated = httpOnly ? armed && !wasArmed : observation.activated;
    if (armed !== wasArmed || activated) {
      console.log(
        `${this.logTag}[Flashblocks][扫描档位] mode=${armed ? "ARMED" : "IDLE"} reason=${httpOnly ? "current-threshold" : forceArm ? "pending-event" : "threshold-crossing"} minHF=${minimumHealthFactor?.toFixed(6) ?? "n/a"} intervalMs=${armed ? this.config.armedScanIntervalMs : this.config.idleScanIntervalMs}`,
      );
      // Apply the new interval immediately instead of waiting for the old idle
      // timer to expire after an oracle-triggered near-risk read.
      if (this.adaptiveTimer) {
        clearTimeout(this.adaptiveTimer);
        this.adaptiveTimer = undefined;
        this.scheduleAdaptivePoll();
      }
    }
  }

  private enqueue(
    blockNumber: bigint,
    receivedAt = nowMs(),
    recordInterval = true,
    forceArm = false,
  ) {
    if (this.stopped) return;
    if (recordInterval && this.lastReceivedAt !== undefined) {
      this.headIntervals.push(receivedAt - this.lastReceivedAt);
      if (this.headIntervals.length > 100) this.headIntervals.shift();
    }
    if (recordInterval) this.lastReceivedAt = receivedAt;

    if (
      !this.capabilityChecked &&
      this.wsSubscription !== "newFlashblockTransactions" &&
      this.headIntervals.length >= 8
    ) {
      this.capabilityChecked = true;
      const median = percentile(this.headIntervals, 50);
      if (median !== undefined && median <= 750) {
        console.log(
          `${this.logTag}[Flashblocks][能力验证] ${this.wsSubscription} median=${median.toFixed(1)}ms，检测到亚秒级头。`,
        );
      } else {
        console.warn(
          `${this.logTag}[Flashblocks][无竞速优势] newHeads median=${median?.toFixed(1) ?? "n/a"}ms；该 WSS 很可能只推完整区块，而不是约 200ms Flashblocks。`,
        );
      }
    }

    const pendingForceArm = this.nextTrigger?.forceArm === true;
    if (this.nextTrigger) this.coalesced++;
    this.nextTrigger = {
      sequence: ++this.sequence,
      blockNumber,
      receivedAt,
      // A periodic poll that arrives while a scan is in flight must not erase
      // a coalesced pendingLogs event's permission to reopen armed mode.
      forceArm: forceArm || pendingForceArm,
    };
    if (!this.running) {
      void this.drain().catch((error: unknown) => {
        console.error(`${this.logTag}[Flashblocks][循环失败] ${conciseError(error)}`);
      });
    }
  }

  private async drain() {
    this.running = true;
    try {
      while (!this.stopped && this.nextTrigger) {
        if (this.lastScanStartedAt !== undefined) {
          const waitMs = this.minScanIntervalMs - (nowMs() - this.lastScanStartedAt);
          if (waitMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, waitMs));
          }
        }
        if (this.stopped || !this.nextTrigger) break;
        const trigger = this.nextTrigger;
        this.nextTrigger = undefined;
        this.lastScanStartedAt = nowMs();
        await this.process(trigger);
      }
    } finally {
      this.running = false;
    }
  }

  private async process(trigger: FlashblockTrigger) {
    const generation = this.lifecycleGeneration;
    if (this.stopped) return;
    const deadlineAt = nowMs() + FLASHBLOCK_PROCESS_WATCHDOG_MS;
    let scan: PendingScanResult;
    try {
      scan = await beforeProcessDeadline(this.scanner.scanPending(), deadlineAt, "pending scan");
    } catch (error) {
      if (this.stopped || generation !== this.lifecycleGeneration) return;
      this.pendingClockDeltaSeconds = undefined;
      this.staleTimestampClamped = undefined;
      this.failureCount++;
      if (this.failureCount === 1 || this.failureCount % 25 === 0) {
        console.error(
          `${this.logTag}[Flashblocks][检测失败] sequence=${trigger.sequence} head=${trigger.blockNumber} consecutive=${this.failureCount} reason=${conciseError(error)}`,
        );
      }
      return;
    }

    // There was no execution lease to cancel while scanning. Never let an old
    // scan create fresh submission permission after stop or a later start.
    if (this.stopped || generation !== this.lifecycleGeneration) return;
    this.pendingClockDeltaSeconds = scan.metrics.pendingClockDeltaSeconds;
    this.staleTimestampClamped = scan.metrics.staleTimestampClamped;
    if ((scan.metrics.freshnessAttempts ?? 1) > 1) this.freshnessRetriedScans++;
    if (scan.metrics.stalePending) this.stalePendingScans++;
    if (scan.metrics.snapshotSource === "secondary") this.secondarySnapshotScans++;
    this.providerReadFailures += scan.metrics.secondaryReadFailures ?? 0;
    if (scan.metrics.raceCutoff) this.raceCutoffScans++;
    this.scanLatencies.push(scan.metrics.readMs);
    if (this.scanLatencies.length > 100) this.scanLatencies.shift();
    if (scan.metrics.blockReadMs !== undefined) {
      this.blockReadLatencies.push(scan.metrics.blockReadMs);
      if (this.blockReadLatencies.length > 100) this.blockReadLatencies.shift();
    }
    if (scan.metrics.stateReadMs !== undefined) {
      this.stateReadLatencies.push(scan.metrics.stateReadMs);
      if (this.stateReadLatencies.length > 100) this.stateReadLatencies.shift();
    }

    // Reading pending state completed successfully even if a later pricing,
    // simulation or submission step fails. Record risk and liveness first so
    // an execution failure cannot hide the signal that should speed up scans.
    this.updateArmedState(scan.metrics.minimumHealthFactor, trigger.forceArm);
    const decisionMs = nowMs() - trigger.receivedAt;
    this.decisionLatencies.push(decisionMs);
    if (this.decisionLatencies.length > 100) this.decisionLatencies.shift();
    this.processedScans++;
    this.lastScanCompletedAt = nowMs();
    this.failureCount = 0;

    if (scan.positions.length > 0) {
      const identifiedPositions = scan.positions.slice(0, 10).map((position) => ({
        market: position.market ? MarketUtils.getMarketId(position.market.params) : "unknown",
        borrower: position.user,
      }));
      console.log(
        `${this.logTag}[Flashblocks][命中] sequence=${trigger.sequence} head=${trigger.blockNumber} pending=${scan.metrics.pendingBlockNumber ?? "unknown"} liquidatable=${scan.positions.length} scanMs=${scan.metrics.readMs.toFixed(1)} positions=${JSON.stringify(identifiedPositions)} omitted=${Math.max(0, scan.positions.length - identifiedPositions.length)}`,
      );
    }

    if (this.processedScans % 25 === 0 || scan.positions.length > 0) {
      const p50Head = percentile(this.headIntervals, 50);
      const p50Scan = percentile(this.scanLatencies, 50);
      const p50BlockRead = percentile(this.blockReadLatencies, 50);
      const p50StateRead = percentile(this.stateReadLatencies, 50);
      const p95Decision = percentile(this.decisionLatencies, 95);
      console.log(
        `${this.logTag}[Flashblocks][遥测] scans=${this.processedScans} sequence=${trigger.sequence} candidates=${scan.metrics.candidates} read=${scan.metrics.positionsRead} minHF=${scan.metrics.minimumHealthFactor?.toFixed(6) ?? "n/a"} signalP50Ms=${p50Head?.toFixed(1) ?? "n/a"} scanP50Ms=${p50Scan?.toFixed(1) ?? "n/a"} blockP50Ms=${p50BlockRead?.toFixed(1) ?? "n/a"} stateP50Ms=${p50StateRead?.toFixed(1) ?? "n/a"} decisionP95Ms=${p95Decision?.toFixed(1) ?? "n/a"} coalesced=${this.coalesced} cacheAgeMs=${this.scanner.getCandidateCacheAgeMs() ?? "n/a"} pendingLagS=${scan.metrics.pendingLagSeconds ?? "n/a"} freshRetried=${this.freshnessRetriedScans} stalePending=${this.stalePendingScans} secondaryWins=${this.secondarySnapshotScans} readFailures=${this.providerReadFailures} raceCutoffs=${this.raceCutoffScans}`,
      );
    }

    if (scan.positions.length === 0) return;
    if (this.executionInFlight) {
      this.executionBusySkips++;
      if (this.executionBusySkips === 1 || this.executionBusySkips % 25 === 0) {
        console.warn(
          `${this.logTag}[Flashblocks][执行延后] sequence=${trigger.sequence} previous execution is still in flight; skips=${this.executionBusySkips}`,
        );
      }
      return;
    }

    // A watchdog alone only stops waiting: a stalled read could otherwise hold
    // this lock forever, or resume and sign after a naive timeout unlock. Give
    // every batch revocable submission permission before starting any work.
    const lease = new ExecutionLease(deadlineAt, nowMs);
    this.executionLease = lease;
    this.executionStartedAt = nowMs();
    this.executionDeadlineAt = deadlineAt;
    // Convert both outcomes immediately so abandoned work cannot reject unhandled.
    const outcomePromise = Promise.resolve()
      .then(() => {
        if (this.stopped || generation !== this.lifecycleGeneration) {
          lease.cancel("liquidation runner lifecycle changed; no further submission permitted");
        }
        lease.assertActive();
        // Forward the scan's own pending block metadata (never wall clock). The
        // call shape is unchanged when it is unknown; only direct mode uses it.
        const pendingBlockNumber = scan.metrics?.pendingBlockNumber;
        const pendingBlockTimestamp = scan.metrics?.pendingBlockTimestamp;
        if (pendingBlockNumber !== undefined && pendingBlockTimestamp !== undefined) {
          return this.bot.runPositions(scan.positions, "pending", lease, {
            blockNumber: pendingBlockNumber,
            timestamp: pendingBlockTimestamp,
          });
        }
        return this.bot.runPositions(scan.positions, "pending", lease);
      })
      .then(
        () => ({ status: "success" as const }),
        (error: unknown) => ({ status: "failure" as const, error }),
      );
    const execution = outcomePromise.then((outcome) => {
      // A late read from a cancelled batch must not release a newer batch's lock.
      if (this.executionInFlight === execution) this.clearExecution();
      return outcome;
    });
    this.executionInFlight = execution;

    try {
      const outcome = await beforeProcessDeadline(execution, deadlineAt, "position execution");
      if (this.stopped || generation !== this.lifecycleGeneration) return;
      if (outcome.status === "failure") {
        this.recordExecutionFailure(trigger, outcome.error, lease.phase);
      } else if (lease.cancelled) {
        this.recordExecutionFailure(trigger, new ExecutionCancelledError(), lease.phase);
      } else {
        this.consecutiveExecutionFailures = 0;
      }
    } catch (error) {
      lease.cancel("position execution watchdog expired; no further submission permitted");
      const currentLifecycle = !this.stopped && generation === this.lifecycleGeneration;
      if (lease.safeToDetach && this.executionInFlight === execution) {
        this.clearExecution();
        if (currentLifecycle) {
          this.executionTimeoutRecoveries++;
          console.warn(
            `${this.logTag}[Flashblocks][执行恢复] sequence=${trigger.sequence} phase=${lease.phase} cancelled read-only execution; late submission is revoked`,
          );
        }
      }
      // If nonce/sign/broadcast has begun, preserve single-flight until it settles.
      // Health reports the overdue execution instead of advertising readiness.
      if (currentLifecycle) this.recordExecutionFailure(trigger, error, lease.phase);
    }
  }

  private clearExecution() {
    this.executionInFlight = undefined;
    this.executionLease = undefined;
    this.executionStartedAt = undefined;
    this.executionDeadlineAt = undefined;
  }

  private recordExecutionFailure(trigger: FlashblockTrigger, error: unknown, phase: string) {
    this.executionFailures++;
    this.consecutiveExecutionFailures++;
    if (this.consecutiveExecutionFailures === 1 || this.consecutiveExecutionFailures % 25 === 0) {
      console.error(
        `${this.logTag}[Flashblocks][执行失败] sequence=${trigger.sequence} head=${trigger.blockNumber} phase=${phase} total=${this.executionFailures} consecutive=${this.consecutiveExecutionFailures} reason=${conciseError(error)}`,
      );
    }
  }
}
