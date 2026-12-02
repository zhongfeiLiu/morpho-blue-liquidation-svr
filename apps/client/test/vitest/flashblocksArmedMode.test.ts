import { describe, expect, it, vi } from "vitest";

import {
  AdaptiveArmedMode,
  FlashblocksRaceRunner,
  shouldUseArmedScanInterval,
} from "../../src/flashblocks.js";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

function scanResult(minimumHealthFactor = 2) {
  return {
    positions: [],
    metrics: {
      candidates: 1,
      positionsRead: 1,
      liquidatable: 0,
      readMs: 1,
      minimumHealthFactor,
    },
  };
}

function runnerWith(scanner: Record<string, unknown>) {
  const config = {
    armedMaxHealthFactor: 1.03,
    armedDurationMs: 30_000,
    armedScanIntervalMs: 250,
    idleScanIntervalMs: 5_000,
    minScanIntervalMs: 0,
    priceCacheMs: 30_000,
    wsSubscription: "pendingLogs",
    wsUrl: "wss://example.invalid",
  };
  const bot = {
    runPositions: vi.fn(),
    warmFastPath: vi.fn(),
    warmFeeQuote: vi.fn(),
  };
  return new FlashblocksRaceRunner(
    "[test]",
    {} as never,
    scanner as never,
    bot as never,
    config as never,
  );
}

interface RunnerInternals {
  enqueue: (
    blockNumber: bigint,
    receivedAt?: number,
    recordInterval?: boolean,
    forceArm?: boolean,
  ) => void;
  nextTrigger?: { forceArm: boolean };
}

describe("AdaptiveArmedMode quota protection", () => {
  it("keeps the bounded threshold-crossing window used by event subscriptions", () => {
    let now = 0;
    const mode = new AdaptiveArmedMode(1.03, 30_000, () => now);

    const initial = mode.observe(1.02);
    expect(initial).toMatchObject({ armed: true, armedUntil: 30_000, activated: true });

    now = 10_000;
    expect(mode.observe(1.02)).toMatchObject({
      armed: true,
      armedUntil: 30_000,
      activated: false,
    });
    now = 29_999;
    expect(mode.isArmed()).toBe(true);

    now = 30_000;
    expect(mode.isArmed()).toBe(false);
    now = 35_000;
    expect(mode.observe(1.02)).toMatchObject({
      armed: false,
      armedUntil: 30_000,
      activated: false,
    });
  });

  it("keeps HTTP polling armed for as long as the latest health factor is near", () => {
    expect(shouldUseArmedScanInterval("httpPolling", false, 1.02, 1.03, false)).toBe(true);
    // Unlike an event window, elapsed time is irrelevant while the latest
    // pending-state observation remains close to liquidation.
    expect(shouldUseArmedScanInterval("httpPolling", false, 1.02, 1.03, false)).toBe(true);
    expect(shouldUseArmedScanInterval("httpPolling", false, 1.03, 1.03, false)).toBe(true);
    expect(shouldUseArmedScanInterval("httpPolling", false, 1.031, 1.03, true)).toBe(false);
  });

  it("uses current risk after a WebSocket provider falls back to HTTP", () => {
    expect(shouldUseArmedScanInterval("pendingLogs", true, 1.02, 1.03, false)).toBe(true);
    expect(shouldUseArmedScanInterval("pendingLogs", true, 1.2, 1.03, true)).toBe(false);
    expect(shouldUseArmedScanInterval("pendingLogs", false, 1.02, 1.03, false)).toBe(false);
  });

  it("keeps the actual HTTP scheduler fast beyond the bounded event window", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const scanner = {
      start: vi.fn(async () => undefined),
      scanPending: vi.fn(async () => scanResult(1.02)),
      getCandidateCacheAgeMs: vi.fn(() => 0),
      getPendingLogFilters: vi.fn(() => []),
      stop: vi.fn(),
    };
    const bot = {
      runPositions: vi.fn(),
      warmFastPath: vi.fn(),
      warmFeeQuote: vi.fn(),
    };
    const runner = new FlashblocksRaceRunner(
      "[test]",
      {} as never,
      scanner as never,
      bot as never,
      {
        armedMaxHealthFactor: 1.03,
        armedDurationMs: 500,
        armedScanIntervalMs: 250,
        idleScanIntervalMs: 5_000,
        minScanIntervalMs: 0,
        priceCacheMs: 30_000,
        wsSubscription: "httpPolling",
      } as never,
    );

    try {
      await runner.start();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(scanner.scanPending).toHaveBeenCalledTimes(1);

      // Four more armed ticks span twice the event-only window. HTTP mode
      // must still use the current 1.02 HF rather than let that window expire.
      await vi.advanceTimersByTimeAsync(1_000);
      expect(scanner.scanPending).toHaveBeenCalledTimes(5);
      expect(runner.snapshot().armed).toBe(true);
    } finally {
      runner.stop();
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  });

  it("lets a filtered pendingLogs event reopen an expired window", () => {
    let now = 0;
    const mode = new AdaptiveArmedMode(1.03, 30_000, () => now);

    mode.observe(1.01);
    now = 31_000;
    expect(mode.isArmed()).toBe(false);

    const restarted = mode.observe(1.01, true);
    expect(restarted).toMatchObject({
      armed: true,
      armedUntil: 61_000,
      wasArmed: false,
      activated: true,
    });

    now = 40_000;
    expect(mode.observe(1.2, true).armedUntil).toBe(61_000);
  });

  it("arms again after a genuine above-to-below threshold crossing", () => {
    let now = 0;
    const mode = new AdaptiveArmedMode(1.03, 30_000, () => now);
    mode.observe(1.02);
    now = 31_000;
    mode.observe(1.2);
    now = 32_000;

    expect(mode.observe(1.02)).toMatchObject({
      armed: true,
      armedUntil: 62_000,
      activated: true,
    });
  });
});

describe("FlashblocksRaceRunner trigger lifecycle", () => {
  it("keeps scans single-flight and preserves a coalesced event force-arm", async () => {
    const first = deferred();
    let calls = 0;
    let concurrent = 0;
    let maximumConcurrent = 0;
    const scanner = {
      scanPending: vi.fn(async () => {
        calls++;
        concurrent++;
        maximumConcurrent = Math.max(maximumConcurrent, concurrent);
        if (calls === 1) await first.promise;
        concurrent--;
        return scanResult();
      }),
      getCandidateCacheAgeMs: vi.fn(() => 0),
      getPendingLogFilters: vi.fn(() => []),
      stop: vi.fn(),
    };
    const runner = runnerWith(scanner);
    const internals = runner as unknown as RunnerInternals;

    internals.enqueue(1n, 1, false, false);
    await vi.waitFor(() => {
      expect(scanner.scanPending).toHaveBeenCalledTimes(1);
    });

    internals.enqueue(2n, 2, true, true);
    internals.enqueue(3n, 3, false, false);
    expect(internals.nextTrigger?.forceArm).toBe(true);

    first.resolve();
    await vi.waitFor(() => {
      expect(scanner.scanPending).toHaveBeenCalledTimes(2);
    });
    await vi.waitFor(() => {
      expect(runner.snapshot().inFlight).toBe(false);
    });

    expect(maximumConcurrent).toBe(1);
    expect(runner.snapshot().coalesced).toBe(1);
    runner.stop();
  });

  it("stop cancels queued work and stops the scanner exactly once", async () => {
    const first = deferred();
    const scanner = {
      scanPending: vi.fn(async () => {
        await first.promise;
        return scanResult();
      }),
      getCandidateCacheAgeMs: vi.fn(() => 0),
      getPendingLogFilters: vi.fn(() => []),
      stop: vi.fn(),
    };
    const runner = runnerWith(scanner);
    const internals = runner as unknown as RunnerInternals;

    internals.enqueue(1n, 1, false, false);
    await vi.waitFor(() => {
      expect(scanner.scanPending).toHaveBeenCalledTimes(1);
    });
    internals.enqueue(2n, 2, false, false);
    runner.stop();
    first.resolve();

    await vi.waitFor(() => {
      expect(runner.snapshot().inFlight).toBe(false);
    });
    expect(scanner.scanPending).toHaveBeenCalledTimes(1);
    expect(scanner.stop).toHaveBeenCalledTimes(1);
    expect(runner.snapshot().running).toBe(false);
  });
});
