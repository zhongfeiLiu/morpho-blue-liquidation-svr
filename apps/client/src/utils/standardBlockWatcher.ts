import { conciseError } from "./conciseError.js";

export interface BlockWatchCallbacks {
  onBlock: () => void;
  onError: (error: unknown) => void;
}

export type SubscribeToBlocks = (callbacks: BlockWatchCallbacks) => () => void;

export interface StandardBlockWatcherSnapshot {
  activeWatchers: 0 | 1;
  blocksSeen: number;
  runsStarted: number;
  runsSucceeded: number;
  runsFailed: number;
  overlappingRunsSkipped: number;
  pollingErrors: number;
  consecutivePollingErrors: number;
  lastBlockAtMs?: number;
  lastSuccessfulRunAtMs?: number;
  runInProgress: boolean;
}

interface StandardBlockWatcherOptions {
  logTag: string;
  blockInterval: number;
  subscribe: SubscribeToBlocks;
  run: () => Promise<void>;
  errorLogIntervalMs?: number;
  heartbeatIntervalMs?: number;
  now?: () => number;
  logger?: Pick<Console, "log" | "error">;
}

const DEFAULT_ERROR_LOG_INTERVAL_MS = 60_000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 60_000;

/**
 * Supervises exactly one viem HTTP block watcher.
 *
 * viem's polling watcher catches an individual RPC error, calls `onError`, and
 * then continues polling. Starting a replacement watcher from `onError` would
 * therefore leak another listener instead of repairing the original watcher.
 */
export class StandardBlockWatcher {
  private readonly logTag: string;
  private readonly blockInterval: number;
  private readonly subscribe: SubscribeToBlocks;
  private readonly run: () => Promise<void>;
  private readonly errorLogIntervalMs: number;
  private readonly heartbeatIntervalMs: number;
  private readonly now: () => number;
  private readonly logger: Pick<Console, "log" | "error">;

  private active = false;
  private generation = 0;
  private unwatch?: () => void;
  private heartbeatTimer?: NodeJS.Timeout;
  private blockCursor = 0;
  private runInProgress = false;
  private suppressedErrorLogs = 0;
  private lastErrorLogAtMs?: number;

  private blocksSeen = 0;
  private runsStarted = 0;
  private runsSucceeded = 0;
  private runsFailed = 0;
  private overlappingRunsSkipped = 0;
  private pollingErrors = 0;
  private consecutivePollingErrors = 0;
  private lastBlockAtMs?: number;
  private lastSuccessfulRunAtMs?: number;

  constructor(options: StandardBlockWatcherOptions) {
    if (!Number.isSafeInteger(options.blockInterval) || options.blockInterval < 1) {
      throw new Error("blockInterval must be a positive integer");
    }

    this.logTag = options.logTag;
    this.blockInterval = options.blockInterval;
    this.subscribe = options.subscribe;
    this.run = options.run;
    this.errorLogIntervalMs = options.errorLogIntervalMs ?? DEFAULT_ERROR_LOG_INTERVAL_MS;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
    this.now = options.now ?? Date.now;
    this.logger = options.logger ?? console;
  }

  start() {
    if (this.active) return;

    this.active = true;
    const generation = ++this.generation;
    try {
      this.unwatch = this.subscribe({
        onBlock: () => {
          if (generation !== this.generation) return;
          this.handleBlock();
        },
        onError: (error) => {
          if (generation !== this.generation) return;
          this.handlePollingError(error);
        },
      });
    } catch (error) {
      this.active = false;
      this.generation++;
      throw error;
    }

    if (this.heartbeatIntervalMs > 0) {
      this.heartbeatTimer = setInterval(() => {
        this.logHeartbeat();
      }, this.heartbeatIntervalMs);
      this.heartbeatTimer.unref();
    }

    this.logger.log(`${this.logTag}[扫描][watcher] activeWatchers=1 recovery=viem-http-polling`);
  }

  stop() {
    if (!this.active) return;

    this.active = false;
    this.generation++;
    const unwatch = this.unwatch;
    this.unwatch = undefined;
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = undefined;
    try {
      unwatch?.();
    } catch (error) {
      this.logger.error(
        `${this.logTag}[扫描][watcher] unwatch failed during stop: ${conciseError(error)}`,
      );
    }
    this.logger.log(`${this.logTag}[扫描][watcher] activeWatchers=0`);
  }

  snapshot(): StandardBlockWatcherSnapshot {
    return {
      activeWatchers: this.active ? 1 : 0,
      blocksSeen: this.blocksSeen,
      runsStarted: this.runsStarted,
      runsSucceeded: this.runsSucceeded,
      runsFailed: this.runsFailed,
      overlappingRunsSkipped: this.overlappingRunsSkipped,
      pollingErrors: this.pollingErrors,
      consecutivePollingErrors: this.consecutivePollingErrors,
      lastBlockAtMs: this.lastBlockAtMs,
      lastSuccessfulRunAtMs: this.lastSuccessfulRunAtMs,
      runInProgress: this.runInProgress,
    };
  }

  private handleBlock() {
    if (!this.active) return;

    const recoveredErrors = this.consecutivePollingErrors;
    this.blocksSeen++;
    this.lastBlockAtMs = this.now();
    this.consecutivePollingErrors = 0;

    if (recoveredErrors > 0) {
      const suppressed = this.suppressedErrorLogs;
      this.lastErrorLogAtMs = undefined;
      this.suppressedErrorLogs = 0;
      this.logger.log(
        `${this.logTag}[扫描][RPC恢复] consecutiveErrors=${recoveredErrors} ` +
          `suppressed=${suppressed} activeWatchers=1`,
      );
    }

    const shouldRun = this.blockCursor % this.blockInterval === 0;
    this.blockCursor++;
    if (!shouldRun) return;

    if (this.runInProgress) {
      this.overlappingRunsSkipped++;
      return;
    }

    void this.executeRun();
  }

  private async executeRun() {
    this.runInProgress = true;
    this.runsStarted++;
    try {
      await this.run();
      this.runsSucceeded++;
      this.lastSuccessfulRunAtMs = this.now();
    } catch (error) {
      this.runsFailed++;
      this.logger.error(`${this.logTag} uncaught error in bot.run(): ${conciseError(error)}`);
    } finally {
      this.runInProgress = false;
    }
  }

  private handlePollingError(error: unknown) {
    if (!this.active) return;

    const timestamp = this.now();
    this.pollingErrors++;
    this.consecutivePollingErrors++;

    if (
      this.lastErrorLogAtMs !== undefined &&
      timestamp - this.lastErrorLogAtMs < this.errorLogIntervalMs
    ) {
      this.suppressedErrorLogs++;
      return;
    }

    const suppressed = this.suppressedErrorLogs;
    this.suppressedErrorLogs = 0;
    this.lastErrorLogAtMs = timestamp;
    this.logger.error(
      `${this.logTag}[扫描][RPC错误] watcher remains active; viem will continue polling ` +
        `activeWatchers=1 total=${this.pollingErrors} consecutive=${this.consecutivePollingErrors} ` +
        `suppressed=${suppressed}: ${conciseError(error)}`,
    );
  }

  private logHeartbeat() {
    if (!this.active) return;

    const snapshot = this.snapshot();
    const lastBlockAgeMs =
      snapshot.lastBlockAtMs === undefined
        ? "n/a"
        : Math.max(0, this.now() - snapshot.lastBlockAtMs);
    this.logger.log(
      `${this.logTag}[扫描][心跳] activeWatchers=${snapshot.activeWatchers} ` +
        `blocks=${snapshot.blocksSeen} runs=${snapshot.runsStarted} ` +
        `succeeded=${snapshot.runsSucceeded} failed=${snapshot.runsFailed} ` +
        `overlapSkipped=${snapshot.overlappingRunsSkipped} pollingErrors=${snapshot.pollingErrors} ` +
        `consecutivePollingErrors=${snapshot.consecutivePollingErrors} ` +
        `lastBlockAgeMs=${lastBlockAgeMs} runInProgress=${snapshot.runInProgress}`,
    );
  }
}
