/**
 * Public Base RPCs answer `"pending"` calls from a load-balanced pool whose
 * backends can trail the head by 1–4 blocks (~2–10 s). Nothing in the response
 * says which backend answered, so every pending read is checked against the
 * wall clock and against the newest block this process has already seen.
 *
 * This read helper never rejects a stale result: scans and diagnostic
 * simulations retain the freshest snapshot obtained. LIVE delivery separately
 * requires current simulation metadata before signing and broadcasting.
 * Throwing here instead would feed the
 * transport-level fallback cooldown and turn routine backend lag into scan
 * failures. Simulations re-read a stale answer (readFreshest); scans instead
 * read two providers at once (raceFreshest), which keeps per-provider load flat.
 */

export interface PendingSnapshotMeta {
  /** Number of the block whose state the call executed against. */
  blockNumber: bigint;
  /** `block.timestamp` inside that execution. */
  timestamp: bigint;
}

/** Newest block any pending read has shown. Shared by the scanner and simulator. */
export class PendingHeadTracker {
  private highest?: bigint;

  get highestBlock() {
    return this.highest;
  }

  observe(blockNumber: bigint) {
    if (this.highest === undefined || blockNumber > this.highest) this.highest = blockNumber;
  }

  /**
   * Oldest block still acceptable. Backends behind one load balancer routinely
   * differ by a block, so only lag beyond `toleranceBlocks` counts as stale.
   */
  minimumAcceptableBlock(toleranceBlocks: bigint) {
    if (this.highest === undefined) return undefined;
    return this.highest > toleranceBlocks ? this.highest - toleranceBlocks : 0n;
  }
}

export interface FreshnessPolicy {
  /** Accept a read whose timestamp trails the wall clock by at most this many seconds. */
  maxLagSeconds: bigint;
  /** Total reads, first try included. Values below 1 are treated as 1. */
  maxAttempts: number;
  /** A read below this block is known stale: newer state has already been observed. */
  minBlockNumber?: bigint;
  wallClockSeconds?: () => bigint;
}

export interface FreshestRead<T> {
  value: T;
  /** Undefined when the result carried no block metadata to judge. */
  meta?: PendingSnapshotMeta;
  attempts: number;
  lagSeconds?: bigint;
  fresh: boolean;
}

const wallClockNow = () => BigInt(Math.floor(Date.now() / 1_000));

export function isFreshPendingSnapshot(
  meta: PendingSnapshotMeta,
  wallClockSeconds: bigint,
  maxLagSeconds: bigint,
  minBlockNumber?: bigint,
) {
  // A timestamp ahead of the wall clock is a pending header, not a stale one.
  const lagSeconds = wallClockSeconds - meta.timestamp;
  return (
    lagSeconds <= maxLagSeconds &&
    (minBlockNumber === undefined || meta.blockNumber >= minBlockNumber)
  );
}

function isNewer(a: PendingSnapshotMeta, b: PendingSnapshotMeta) {
  return (
    a.blockNumber > b.blockNumber || (a.blockNumber === b.blockNumber && a.timestamp > b.timestamp)
  );
}

/**
 * Reads until a fresh snapshot arrives or the attempt budget is spent, then
 * returns the freshest one seen. Only the first read may throw: once a usable
 * snapshot exists, a failing retry ends the search instead of the scan.
 */
export async function readFreshest<T>(
  read: () => Promise<T>,
  metaOf: (value: T) => PendingSnapshotMeta | undefined,
  policy: FreshnessPolicy,
): Promise<FreshestRead<T>> {
  const now = policy.wallClockSeconds ?? wallClockNow;
  const maxAttempts = Math.max(1, Math.trunc(policy.maxAttempts));
  let best: Omit<FreshestRead<T>, "attempts"> | undefined;
  let attempts = 0;

  while (attempts < maxAttempts) {
    let value: T;
    try {
      value = await read();
    } catch (error) {
      if (best === undefined) throw error;
      break;
    }
    attempts++;

    const meta = metaOf(value);
    if (meta === undefined) return { value, attempts, fresh: true };
    const lagSeconds = now() - meta.timestamp;
    const fresh = isFreshPendingSnapshot(meta, now(), policy.maxLagSeconds, policy.minBlockNumber);
    if (fresh) return { value, meta, attempts, lagSeconds, fresh };
    if (best?.meta === undefined || isNewer(meta, best.meta)) {
      best = { value, meta, lagSeconds, fresh };
    }
  }

  // Unreachable with maxAttempts >= 1 unless every read threw, which rethrows above.
  if (best === undefined) throw new Error("pending freshness search produced no snapshot");
  return { ...best, attempts };
}

export interface RacedRead<T> {
  value: T;
  meta?: PendingSnapshotMeta;
  /** Index into `reads` of the provider whose snapshot was chosen. */
  source: number;
  fresh: boolean;
  lagSeconds?: bigint;
  /**
   * Providers whose read had already failed when the result was decided. A
   * failure landing after a fresh snapshot won is not waited for, so this is a
   * diagnostic lower bound, not an exact count.
   */
  failures: number;
  /** Set when a timer, not the last provider, decided the race. */
  cutoff?: "grace" | "deadline";
}

export interface RaceTimingPolicy {
  /**
   * Once a stale snapshot is in hand, wait at most this long for a fresher
   * one. Without it a hung provider holds the race until its own timeout.
   */
  staleGraceMs?: number;
  /**
   * Settle by then: with the freshest snapshot so far, or by rejecting with
   * PendingReadDeadlineError when no provider has answered at all.
   */
  deadlineMs?: number;
}

export class PendingReadDeadlineError extends Error {
  constructor(deadlineMs: number) {
    // The scanner passes the time left of a scan-wide deadline, a fraction.
    super(`no pending snapshot within the ${Math.round(deadlineMs)}ms read deadline`);
    this.name = "PendingReadDeadlineError";
  }
}

/**
 * Reads the same pending snapshot from several providers at once and keeps
 * one of them whole -- results are never merged across providers.
 *
 * The first fresh snapshot wins immediately, so a current primary never waits
 * for a slower secondary. When an answer is stale the race waits for the
 * others -- at most `staleGraceMs` -- and then keeps the newest. Staleness is
 * per provider (one lagging backend pool), so a second provider mostly helps
 * exactly when the first is behind, without raising the request rate any single
 * provider sees. Reads still running when the race settles are abandoned.
 */
export function raceFreshest<T>(
  reads: readonly (() => Promise<T>)[],
  metaOf: (value: T) => PendingSnapshotMeta | undefined,
  policy: Omit<FreshnessPolicy, "maxAttempts"> & RaceTimingPolicy,
): Promise<RacedRead<T>> {
  if (reads.length === 0) return Promise.reject(new Error("raceFreshest needs at least one read"));
  const now = policy.wallClockSeconds ?? wallClockNow;

  return new Promise((resolve, reject) => {
    let settled = 0;
    let done = false;
    let failures = 0;
    let best: Omit<RacedRead<T>, "failures"> | undefined;
    const errors: unknown[] = new Array(reads.length);
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;

    const settle = (outcome: () => void) => {
      done = true;
      clearTimeout(graceTimer);
      clearTimeout(deadlineTimer);
      outcome();
    };

    const finish = () => {
      if (done || settled < reads.length) return;
      if (best) {
        const chosen = best;
        settle(() => {
          resolve({ ...chosen, failures });
        });
        return;
      }
      // Every provider failed: surface the primary's error, as a single read would.
      const error: unknown = errors[0] ?? errors.find((item) => item !== undefined);
      settle(() => {
        reject(error instanceof Error ? error : new Error(String(error)));
      });
    };

    const cutOff = (cutoff: "grace" | "deadline") => {
      if (done) return;
      if (best) {
        const chosen = best;
        settle(() => {
          resolve({ ...chosen, failures, cutoff });
        });
        return;
      }
      // Only the deadline can fire without a snapshot in hand.
      settle(() => {
        reject(new PendingReadDeadlineError(policy.deadlineMs ?? 0));
      });
    };

    if (policy.deadlineMs !== undefined) {
      deadlineTimer = setTimeout(
        () => {
          cutOff("deadline");
        },
        Math.max(0, policy.deadlineMs),
      );
    }

    reads.forEach((read, source) => {
      // Invoke inside the promise chain so a synchronous throw is a rejection too.
      Promise.resolve()
        .then(read)
        .then(
          (value) => {
            settled++;
            if (done) return;
            const meta = metaOf(value);
            if (meta === undefined) {
              settle(() => {
                resolve({ value, source, fresh: true, failures });
              });
              return;
            }
            const lagSeconds = now() - meta.timestamp;
            const fresh = isFreshPendingSnapshot(
              meta,
              now(),
              policy.maxLagSeconds,
              policy.minBlockNumber,
            );
            if (fresh) {
              settle(() => {
                resolve({ value, meta, source, fresh, lagSeconds, failures });
              });
              return;
            }
            if (best?.meta === undefined || isNewer(meta, best.meta)) {
              best = { value, meta, source, fresh, lagSeconds };
            }
            if (
              graceTimer === undefined &&
              policy.staleGraceMs !== undefined &&
              settled < reads.length
            ) {
              graceTimer = setTimeout(
                () => {
                  cutOff("grace");
                },
                Math.max(0, policy.staleGraceMs),
              );
            }
            finish();
          },
          (error: unknown) => {
            settled++;
            failures++;
            errors[source] = error;
            finish();
          },
        );
    });
  });
}
