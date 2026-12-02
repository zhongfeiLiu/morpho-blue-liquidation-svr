import { runtimeFlashblocksConfig } from "@morpho-blue-liquidation-bot/config";
import {
  createPublicClient,
  custom,
  decodeFunctionData,
  encodeAbiParameters,
  encodeFunctionResult,
  multicall3Abi,
  parseAbiParameters,
  TimeoutError,
  toFunctionSelector,
  type Hex,
} from "viem";
import { base } from "viem/chains";
import { afterEach, describe, expect, it, vi } from "vitest";

import { PendingCandidateScanner } from "../../src/flashblocks.js";
import {
  isFreshPendingSnapshot,
  PendingHeadTracker,
  PendingReadDeadlineError,
  raceFreshest,
  readFreshest,
  type PendingSnapshotMeta,
} from "../../src/utils/pendingFreshness.js";

const NOW = 1_000_000n;
const clock = () => NOW;
const snap = (blockNumber: bigint, timestamp: bigint): PendingSnapshotMeta => ({
  blockNumber,
  timestamp,
});

function reader(snapshots: (PendingSnapshotMeta | Error)[]) {
  const read = vi.fn(async () => {
    const next = snapshots.shift();
    if (next === undefined) throw new Error("no more snapshots");
    if (next instanceof Error) throw next;
    return next;
  });
  return read;
}

describe("isFreshPendingSnapshot", () => {
  it("accepts a lag up to the bound and rejects one past it", () => {
    expect(isFreshPendingSnapshot(snap(1n, NOW - 3n), NOW, 3n)).toBe(true);
    expect(isFreshPendingSnapshot(snap(1n, NOW - 4n), NOW, 3n)).toBe(false);
  });

  it("treats a timestamp ahead of the wall clock as a pending header, not staleness", () => {
    expect(isFreshPendingSnapshot(snap(1n, NOW + 2n), NOW, 3n)).toBe(true);
  });

  it("rejects state older than a block already observed, whatever its timestamp says", () => {
    expect(isFreshPendingSnapshot(snap(99n, NOW), NOW, 3n, 100n)).toBe(false);
    expect(isFreshPendingSnapshot(snap(100n, NOW), NOW, 3n, 100n)).toBe(true);
  });
});

describe("readFreshest", () => {
  const policy = { maxLagSeconds: 3n, maxAttempts: 3, wallClockSeconds: clock };

  it("costs exactly one read when the first answer is current", async () => {
    const read = reader([snap(100n, NOW)]);
    const result = await readFreshest(read, (s) => s, policy);
    expect(read).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ attempts: 1, fresh: true, lagSeconds: 0n });
  });

  it("re-reads past a lagging backend and returns the current snapshot", async () => {
    const read = reader([snap(96n, NOW - 10n), snap(100n, NOW)]);
    const result = await readFreshest(read, (s) => s, policy);
    expect(read).toHaveBeenCalledTimes(2);
    expect(result.value.blockNumber).toBe(100n);
    expect(result).toMatchObject({ attempts: 2, fresh: true });
  });

  it("keeps the newest snapshot when the whole budget is stale", async () => {
    const read = reader([snap(96n, NOW - 10n), snap(98n, NOW - 6n), snap(97n, NOW - 8n)]);
    const result = await readFreshest(read, (s) => s, policy);
    expect(read).toHaveBeenCalledTimes(3);
    expect(result.value.blockNumber).toBe(98n);
    expect(result).toMatchObject({ attempts: 3, fresh: false, lagSeconds: 6n });
  });

  it("re-reads a current-looking timestamp on a block behind the high-water mark", async () => {
    const read = reader([snap(95n, NOW), snap(101n, NOW)]);
    const result = await readFreshest(read, (s) => s, { ...policy, minBlockNumber: 100n });
    expect(read).toHaveBeenCalledTimes(2);
    expect(result.value.blockNumber).toBe(101n);
  });

  it("propagates a failure on the first read, when there is nothing to fall back on", async () => {
    const read = reader([new Error("rpc down")]);
    await expect(readFreshest(read, (s) => s, policy)).rejects.toThrow("rpc down");
  });

  it("ends the search with the stale snapshot instead of failing when a retry errors", async () => {
    const read = reader([snap(96n, NOW - 10n), new Error("429 over rate limit")]);
    const result = await readFreshest(read, (s) => s, policy);
    expect(read).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({ attempts: 1, fresh: false });
    expect(result.value.blockNumber).toBe(96n);
  });

  it("does not retry a result that carries no block metadata to judge", async () => {
    const read = vi.fn(async () => "opaque");
    const result = await readFreshest(read, () => undefined, policy);
    expect(read).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ value: "opaque", fresh: true, attempts: 1 });
  });

  it("treats an attempt budget below one as a single read", async () => {
    const read = reader([snap(96n, NOW - 10n), snap(100n, NOW)]);
    const result = await readFreshest(read, (s) => s, { ...policy, maxAttempts: 0 });
    expect(read).toHaveBeenCalledOnce();
    expect(result.fresh).toBe(false);
  });
});

describe("raceFreshest", () => {
  const policy = { maxLagSeconds: 3n, wallClockSeconds: clock };
  const after = <T>(ms: number, value: T) =>
    new Promise<T>((resolve) => {
      setTimeout(() => {
        resolve(value);
      }, ms);
    });
  const failAfter = (ms: number, message: string) =>
    new Promise<never>((_resolve, reject) => {
      setTimeout(() => {
        reject(new Error(message));
      }, ms);
    });

  it("returns a fresh primary without waiting for a slow secondary", async () => {
    const started = Date.now();
    const result = await raceFreshest(
      [() => after(5, snap(100n, NOW)), () => after(2_000, snap(101n, NOW))],
      (s) => s,
      policy,
    );
    expect(result).toMatchObject({ source: 0, fresh: true });
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it("takes the secondary when the primary answered from a lagging backend", async () => {
    const result = await raceFreshest(
      [() => after(5, snap(95n, NOW - 10n)), () => after(30, snap(100n, NOW))],
      (s) => s,
      policy,
    );
    expect(result).toMatchObject({ source: 1, fresh: true, value: snap(100n, NOW) });
  });

  it("keeps the newer whole snapshot when both providers are stale", async () => {
    const result = await raceFreshest(
      [() => after(5, snap(95n, NOW - 10n)), () => after(10, snap(97n, NOW - 6n))],
      (s) => s,
      policy,
    );
    expect(result).toMatchObject({ source: 1, fresh: false, lagSeconds: 6n });
  });

  it("still scans when one provider fails, and counts the failure", async () => {
    const result = await raceFreshest(
      [() => failAfter(5, "primary 429"), () => after(10, snap(100n, NOW - 8n))],
      (s) => s,
      policy,
    );
    expect(result).toMatchObject({ source: 1, failures: 1, fresh: false });
  });

  it("rejects with the primary's error only when every provider fails", async () => {
    await expect(
      raceFreshest(
        [() => failAfter(10, "primary down"), () => failAfter(5, "secondary down")],
        (s) => s,
        policy,
      ),
    ).rejects.toThrow("primary down");
  });

  it("treats a synchronous throw as a failed provider, not a crash", async () => {
    const result = await raceFreshest(
      [
        () => {
          throw new Error("sync boom");
        },
        () => after(5, snap(100n, NOW)),
      ],
      (s) => s,
      policy,
    );
    expect(result).toMatchObject({ source: 1, fresh: true });
  });

  it("absorbs a provider that fails after the result is already decided", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      const result = await raceFreshest(
        [() => after(5, snap(100n, NOW)), () => failAfter(20, "late failure")],
        (s) => s,
        policy,
      );
      expect(result.source).toBe(0);
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });

  const hang = () => new Promise<never>(() => undefined);

  it("stops waiting for a hung provider once the stale grace window closes", async () => {
    // Production 2026-09-24: a hung primary held scans past the 15s watchdog.
    const started = Date.now();
    const result = await raceFreshest([hang, () => after(5, snap(97n, NOW - 6n))], (s) => s, {
      ...policy,
      staleGraceMs: 30,
    });
    expect(result).toMatchObject({ source: 1, fresh: false, cutoff: "grace" });
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it("still takes a fresh answer that lands inside the grace window", async () => {
    const result = await raceFreshest(
      [() => after(5, snap(95n, NOW - 10n)), () => after(25, snap(100n, NOW))],
      (s) => s,
      { ...policy, staleGraceMs: 500 },
    );
    expect(result).toMatchObject({ source: 1, fresh: true });
    expect(result.cutoff).toBeUndefined();
  });

  it("does not start a grace window when the last provider answers stale", async () => {
    const result = await raceFreshest([() => after(5, snap(95n, NOW - 10n))], (s) => s, {
      ...policy,
      staleGraceMs: 10_000,
    });
    expect(result).toMatchObject({ source: 0, fresh: false });
    expect(result.cutoff).toBeUndefined();
  });

  it("settles on the stale snapshot at the deadline even inside the grace window", async () => {
    const result = await raceFreshest([() => after(5, snap(97n, NOW - 6n)), hang], (s) => s, {
      ...policy,
      staleGraceMs: 10_000,
      deadlineMs: 40,
    });
    expect(result).toMatchObject({ source: 0, cutoff: "deadline" });
  });

  it("fails at the deadline when no provider has answered", async () => {
    const started = Date.now();
    await expect(
      raceFreshest([hang, hang], (s) => s, { ...policy, staleGraceMs: 10, deadlineMs: 30 }),
    ).rejects.toBeInstanceOf(PendingReadDeadlineError);
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});

describe("PendingHeadTracker", () => {
  it("tolerates a configured number of blocks behind the newest one seen", () => {
    const tracker = new PendingHeadTracker();
    expect(tracker.minimumAcceptableBlock(1n)).toBeUndefined();
    tracker.observe(110n);
    expect(tracker.minimumAcceptableBlock(1n)).toBe(109n);
    expect(tracker.minimumAcceptableBlock(0n)).toBe(110n);
    expect(tracker.minimumAcceptableBlock(500n)).toBe(0n);
  });

  it("only ever moves forward", () => {
    const tracker = new PendingHeadTracker();
    expect(tracker.highestBlock).toBeUndefined();
    tracker.observe(100n);
    tracker.observe(98n);
    expect(tracker.highestBlock).toBe(100n);
    tracker.observe(101n);
    expect(tracker.highestBlock).toBe(101n);
  });
});

/**
 * A viem client whose every pending multicall answers from the next snapshot in
 * the queue, the way a load-balanced public RPC hands out backends.
 */
function scannerClient(snapshots: { block: bigint; timestamp: bigint }[]) {
  let requests = 0;
  const client = createPublicClient({
    chain: base,
    transport: custom({
      request: async ({ method, params }) => {
        expect(method).toBe("eth_call");
        const [call, tag] = params as [{ data: Hex }, string];
        expect(tag).toBe("pending");
        const snapshot = snapshots[Math.min(requests, snapshots.length - 1)]!;
        requests++;
        const decoded = decodeFunctionData({ abi: multicall3Abi, data: call.data });
        if (decoded.functionName !== "aggregate3") throw new Error("unexpected multicall");
        const answers = new Map<string, Hex>([
          [
            toFunctionSelector("getBlockNumber()"),
            encodeAbiParameters(parseAbiParameters("uint256"), [snapshot.block]),
          ],
          [
            toFunctionSelector("getCurrentBlockTimestamp()"),
            encodeAbiParameters(parseAbiParameters("uint256"), [snapshot.timestamp]),
          ],
        ]);
        return encodeFunctionResult({
          abi: multicall3Abi,
          functionName: "aggregate3",
          result: decoded.args[0].map(({ callData }) => {
            const returnData = answers.get(callData.slice(0, 10));
            if (!returnData) throw new Error("unknown selector");
            return { success: true, returnData };
          }),
        });
      },
    }),
  });
  return { client, requests: () => requests };
}

describe("PendingCandidateScanner pending freshness", () => {
  const wallNow = () => BigInt(Math.floor(Date.now() / 1_000));

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // Re-reading is opt-in for scans; these tests enable it explicitly unless
  // they are checking the production default.
  function scanner(client: unknown, tracker?: PendingHeadTracker, scanFreshnessAttempts = 3) {
    return new PendingCandidateScanner(
      "[freshness]",
      base.id,
      client as never,
      {} as never,
      [],
      { maxCandidates: 10, maxPendingLagSeconds: 3, scanFreshnessAttempts } as never,
      undefined,
      tracker,
    );
  }

  it("by default reads each scan once and reports a stale snapshot instead of re-reading", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const now = wallNow();
    const rpc = scannerClient([
      { block: 100n, timestamp: now - 10n },
      { block: 105n, timestamp: now },
    ]);
    const result = await new PendingCandidateScanner(
      "[freshness]",
      base.id,
      rpc.client as never,
      {} as never,
      [],
      { maxCandidates: 10 } as never,
    ).scanPending();
    // Scans already repeat every 250ms-1s; extra reads only feed rate limits.
    expect(rpc.requests()).toBe(1);
    expect(result.metrics).toMatchObject({
      pendingBlockNumber: 100n,
      freshnessAttempts: 1,
      stalePending: true,
    });
  });

  it("accepts a backend one block behind the newest seen as normal load-balancer jitter", async () => {
    const tracker = new PendingHeadTracker();
    tracker.observe(110n);
    const rpc = scannerClient([{ block: 109n, timestamp: wallNow() }]);
    const result = await scanner(rpc.client, tracker).scanPending();
    expect(rpc.requests()).toBe(1);
    expect(result.metrics).toMatchObject({ pendingBlockNumber: 109n, stalePending: false });
    expect(tracker.highestBlock).toBe(110n);
  });

  it("reads both providers and scans the secondary's snapshot when the primary lags", async () => {
    const now = wallNow();
    const primary = scannerClient([{ block: 100n, timestamp: now - 10n }]);
    const secondary = scannerClient([{ block: 105n, timestamp: now }]);
    const result = await new PendingCandidateScanner(
      "[freshness]",
      base.id,
      primary.client as never,
      {} as never,
      [],
      { maxCandidates: 10 } as never,
      undefined,
      undefined,
      secondary.client as never,
    ).scanPending();
    // One read per provider per scan: neither provider's request rate rises.
    expect(primary.requests()).toBe(1);
    expect(secondary.requests()).toBe(1);
    expect(result.metrics).toMatchObject({
      pendingBlockNumber: 105n,
      snapshotSource: "secondary",
      stalePending: false,
    });
  });

  it("keeps the primary snapshot when it is current", async () => {
    const now = wallNow();
    const primary = scannerClient([{ block: 105n, timestamp: now }]);
    const secondary = scannerClient([{ block: 104n, timestamp: now - 1n }]);
    const result = await new PendingCandidateScanner(
      "[freshness]",
      base.id,
      primary.client as never,
      {} as never,
      [],
      { maxCandidates: 10 } as never,
      undefined,
      undefined,
      secondary.client as never,
    ).scanPending();
    expect(result.metrics).toMatchObject({ pendingBlockNumber: 105n, snapshotSource: "primary" });
  });

  it("scans from the secondary when the primary provider fails outright", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const failing = createPublicClient({
      chain: base,
      transport: custom({
        request: async () => {
          throw new Error("429 over rate limit");
        },
      }),
    });
    const secondary = scannerClient([{ block: 105n, timestamp: wallNow() }]);
    const result = await new PendingCandidateScanner(
      "[freshness]",
      base.id,
      failing as never,
      {} as never,
      [],
      { maxCandidates: 10 } as never,
      undefined,
      undefined,
      secondary.client as never,
    ).scanPending();
    // The scan survives on the other provider. The failure count is not asserted:
    // the first fresh snapshot decides the race, so a primary failure that lands
    // after that decision is (by design) not waited for.
    expect(result.metrics).toMatchObject({ pendingBlockNumber: 105n, snapshotSource: "secondary" });
  });

  it("re-reads when a lagging backend answers first and scans the current block", async () => {
    const now = wallNow();
    const rpc = scannerClient([
      { block: 100n, timestamp: now - 10n },
      { block: 105n, timestamp: now },
    ]);
    const result = await scanner(rpc.client).scanPending();
    expect(rpc.requests()).toBe(2);
    expect(result.metrics).toMatchObject({
      pendingBlockNumber: 105n,
      freshnessAttempts: 2,
      stalePending: false,
    });
  });

  it("keeps a single read when the first snapshot is current", async () => {
    const rpc = scannerClient([{ block: 105n, timestamp: wallNow() }]);
    const result = await scanner(rpc.client).scanPending();
    expect(rpc.requests()).toBe(1);
    expect(result.metrics).toMatchObject({ freshnessAttempts: 1, stalePending: false });
  });

  it("scans the newest of a fully stale budget and reports it as stale", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const now = wallNow();
    const rpc = scannerClient([
      { block: 100n, timestamp: now - 10n },
      { block: 103n, timestamp: now - 5n },
      { block: 101n, timestamp: now - 8n },
    ]);
    const result = await scanner(rpc.client).scanPending();
    expect(rpc.requests()).toBe(3);
    expect(result.metrics).toMatchObject({
      pendingBlockNumber: 103n,
      freshnessAttempts: 3,
      stalePending: true,
    });
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("stale-pending"));
  });

  it("never steps back behind a block a previous scan or simulation already saw", async () => {
    const tracker = new PendingHeadTracker();
    tracker.observe(110n);
    const now = wallNow();
    const rpc = scannerClient([
      { block: 104n, timestamp: now },
      { block: 111n, timestamp: now },
    ]);
    const result = await scanner(rpc.client, tracker).scanPending();
    expect(rpc.requests()).toBe(2);
    expect(result.metrics.pendingBlockNumber).toBe(111n);
    expect(tracker.highestBlock).toBe(111n);
  });

  /** A client whose every request is answered by `respond` (no viem retries). */
  function rawClient(respond: () => Promise<unknown>) {
    return createPublicClient({
      chain: base,
      transport: custom({ request: respond }, { retryCount: 0 }),
    });
  }

  function dualScanner(
    primary: unknown,
    secondary: unknown,
    config: Record<string, unknown> = {},
    recover?: () => boolean,
  ) {
    return new PendingCandidateScanner(
      "[freshness]",
      base.id,
      primary as never,
      {} as never,
      [],
      { maxCandidates: 10, ...config } as never,
      recover,
      undefined,
      secondary as never,
    );
  }

  it("does not let a hung primary hold the scan past the stale grace window", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const hung = rawClient(() => new Promise(() => undefined));
    const secondary = scannerClient([{ block: 100n, timestamp: wallNow() - 10n }]);
    const started = Date.now();
    const result = await dualScanner(hung, secondary.client, {
      scanStaleGraceMs: 50,
    }).scanPending();
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(result.metrics).toMatchObject({
      pendingBlockNumber: 100n,
      snapshotSource: "secondary",
      stalePending: true,
      raceCutoff: "grace",
    });
  });

  it("fails the scan at the read deadline instead of the process watchdog", async () => {
    const hung = () => rawClient(() => new Promise(() => undefined));
    const started = Date.now();
    await expect(
      dualScanner(hung(), hung(), { scanReadDeadlineMs: 60 }).scanPending(),
    ).rejects.toBeInstanceOf(PendingReadDeadlineError);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("never pins the fallback route from a primary read the scan already abandoned", async () => {
    // Unusable metadata (empty eth_call result) normally triggers recovery...
    const unusable = () =>
      rawClient(
        () =>
          new Promise((resolve) => {
            setTimeout(() => {
              resolve("0x");
            }, 80);
          }),
      );
    const recover = vi.fn(() => false);
    await expect(
      new PendingCandidateScanner(
        "[freshness]",
        base.id,
        unusable() as never,
        {} as never,
        [],
        { maxCandidates: 10 } as never,
        recover,
      ).scanPending(),
    ).rejects.toThrow();
    expect(recover).toHaveBeenCalledOnce();

    // ...but not once a fresh secondary snapshot has already decided the scan.
    recover.mockClear();
    const secondary = scannerClient([{ block: 105n, timestamp: wallNow() }]);
    const result = await dualScanner(unusable(), secondary.client, {}, recover).scanPending();
    expect(result.metrics.snapshotSource).toBe("secondary");
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(recover).not.toHaveBeenCalled();
  });

  it("treats a primary timeout as a transport failure, not unusable pending state", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const timingOut = () =>
      rawClient(async () => {
        throw new TimeoutError({ body: {}, url: "https://primary.invalid" });
      });
    const recover = vi.fn(() => true);

    const secondary = scannerClient([{ block: 105n, timestamp: wallNow() }]);
    const result = await dualScanner(timingOut(), secondary.client, {}, recover).scanPending();
    expect(result.metrics.snapshotSource).toBe("secondary");

    await expect(
      new PendingCandidateScanner(
        "[freshness]",
        base.id,
        timingOut() as never,
        {} as never,
        [],
        { maxCandidates: 10 } as never,
        recover,
      ).scanPending(),
    ).rejects.toThrow(/took too long/);
    // The quota-aware transport already routed around it; no 30s pin on top.
    expect(recover).not.toHaveBeenCalled();
  });
});

describe("pending freshness configuration", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  function httpPollingEnv() {
    vi.stubEnv("FLASHBLOCKS_ENABLED", "true");
    vi.stubEnv("FLASHBLOCKS_WSS_SUBSCRIPTION", "httpPolling");
    vi.stubEnv("FLASHBLOCKS_WS_URL_8453", "");
  }

  const settings = [
    "FLASHBLOCKS_MAX_PENDING_LAG_SECONDS",
    "FLASHBLOCKS_PENDING_FRESHNESS_ATTEMPTS",
    "FLASHBLOCKS_SCAN_FRESHNESS_ATTEMPTS",
    "FLASHBLOCKS_PENDING_BLOCK_TOLERANCE",
    "FLASHBLOCKS_SCAN_DUAL_READ",
    "FLASHBLOCKS_SECONDARY_READ_TIMEOUT_MS",
    "FLASHBLOCKS_SCAN_STALE_GRACE_MS",
    "FLASHBLOCKS_SCAN_READ_DEADLINE_MS",
  ];

  it("defaults: 5s lag, one block of jitter, scans read once, simulations up to three times", () => {
    httpPollingEnv();
    for (const name of settings) vi.stubEnv(name, "");
    const config = runtimeFlashblocksConfig(8453);
    expect(config.maxPendingLagSeconds).toBe(5);
    expect(config.pendingBlockTolerance).toBe(1);
    expect(config.scanFreshnessAttempts).toBe(1);
    expect(config.pendingFreshnessAttempts).toBe(3);
    expect(config.scanDualRead).toBe(true);
    expect(config.secondaryReadTimeoutMs).toBe(4_000);
    expect(config.scanStaleGraceMs).toBe(1_500);
    expect(config.scanReadDeadlineMs).toBe(8_000);
  });

  it("lets dual reads be switched off", () => {
    httpPollingEnv();
    vi.stubEnv("FLASHBLOCKS_SCAN_DUAL_READ", "false");
    vi.stubEnv("FLASHBLOCKS_SECONDARY_READ_TIMEOUT_MS", "2000");
    const config = runtimeFlashblocksConfig(8453);
    expect(config.scanDualRead).toBe(false);
    expect(config.secondaryReadTimeoutMs).toBe(2_000);
  });

  it("reads every setting from the environment", () => {
    httpPollingEnv();
    vi.stubEnv("FLASHBLOCKS_MAX_PENDING_LAG_SECONDS", "8");
    vi.stubEnv("FLASHBLOCKS_PENDING_FRESHNESS_ATTEMPTS", "1");
    vi.stubEnv("FLASHBLOCKS_SCAN_FRESHNESS_ATTEMPTS", "2");
    vi.stubEnv("FLASHBLOCKS_PENDING_BLOCK_TOLERANCE", "0");
    vi.stubEnv("FLASHBLOCKS_SCAN_STALE_GRACE_MS", "0");
    vi.stubEnv("FLASHBLOCKS_SCAN_READ_DEADLINE_MS", "5000");
    const config = runtimeFlashblocksConfig(8453);
    expect(config.scanStaleGraceMs).toBe(0);
    expect(config.scanReadDeadlineMs).toBe(5_000);
    expect(config.maxPendingLagSeconds).toBe(8);
    expect(config.pendingFreshnessAttempts).toBe(1);
    expect(config.scanFreshnessAttempts).toBe(2);
    expect(config.pendingBlockTolerance).toBe(0);
  });

  it.each([
    ["FLASHBLOCKS_MAX_PENDING_LAG_SECONDS", "0"],
    ["FLASHBLOCKS_MAX_PENDING_LAG_SECONDS", "2.5"],
    ["FLASHBLOCKS_PENDING_FRESHNESS_ATTEMPTS", "0"],
    ["FLASHBLOCKS_PENDING_FRESHNESS_ATTEMPTS", "6"],
    ["FLASHBLOCKS_SCAN_FRESHNESS_ATTEMPTS", "0"],
    ["FLASHBLOCKS_PENDING_BLOCK_TOLERANCE", "-1"],
    ["FLASHBLOCKS_PENDING_BLOCK_TOLERANCE", "11"],
    ["FLASHBLOCKS_SCAN_DUAL_READ", "yes"],
    ["FLASHBLOCKS_SECONDARY_READ_TIMEOUT_MS", "100"],
    ["FLASHBLOCKS_SCAN_STALE_GRACE_MS", "-1"],
    // A deadline at or past the 15s watchdog would bring the blind window back.
    ["FLASHBLOCKS_SCAN_READ_DEADLINE_MS", "15000"],
    ["FLASHBLOCKS_SCAN_READ_DEADLINE_MS", "500"],
  ])("refuses to start with %s=%s instead of silently disabling the check", (name, value) => {
    httpPollingEnv();
    vi.stubEnv(name, value);
    expect(() => runtimeFlashblocksConfig(8453)).toThrow(name);
  });
});
