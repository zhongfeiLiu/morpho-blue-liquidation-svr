import { afterEach, describe, expect, it, vi } from "vitest";

import { FLASHBLOCK_PROCESS_WATCHDOG_MS, FlashblocksRaceRunner } from "../../src/flashblocks.js";
import type { ExecutionLease } from "../../src/utils/executionLease.js";

function deferred() {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((settle, fail) => {
    resolve = settle;
    reject = fail;
  });
  return { promise, reject, resolve };
}

function scanResult(positions: unknown[] = [], minimumHealthFactor = 1.02) {
  return {
    positions,
    metrics: {
      candidates: 1,
      positionsRead: 1,
      liquidatable: positions.length,
      readMs: 1,
      minimumHealthFactor,
      pendingClockDeltaSeconds: 1,
      staleTimestampClamped: false,
    },
  };
}

function makeRunner(
  scanner: Record<string, unknown>,
  bot: Record<string, unknown>,
  options: { subscription?: string; quotaCircuit?: unknown } = {},
) {
  return new FlashblocksRaceRunner(
    "[test]",
    {} as never,
    scanner as never,
    bot as never,
    {
      armedMaxHealthFactor: 1.03,
      armedDurationMs: 30_000,
      armedScanIntervalMs: 250,
      idleScanIntervalMs: 5_000,
      minScanIntervalMs: 0,
      priceCacheMs: 30_000,
      wsSubscription: options.subscription ?? "httpPolling",
    } as never,
    options.quotaCircuit as never,
  );
}

function internals(runner: FlashblocksRaceRunner) {
  return runner as unknown as {
    process(trigger: {
      sequence: number;
      blockNumber: bigint;
      receivedAt: number;
      forceArm: boolean;
    }): Promise<void>;
  };
}

function trigger(sequence: number) {
  return { sequence, blockNumber: BigInt(sequence), receivedAt: 0, forceArm: false };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("Flashblocks scan and execution isolation", () => {
  it("shares concurrent startup and does not duplicate timers or quota subscriptions", async () => {
    vi.useFakeTimers();
    const startup = deferred();
    const unsubscribe = vi.fn();
    const quotaCircuit = { onOpen: vi.fn(() => unsubscribe), isOpen: false };
    const scanner = {
      start: vi.fn(() => startup.promise),
      scanPending: vi.fn(async () => scanResult()),
      getCandidateCacheAgeMs: vi.fn(() => 0),
      getPendingLogFilters: vi.fn(() => []),
      stop: vi.fn(),
    };
    const bot = { warmFastPath: vi.fn(async () => undefined), runPositions: vi.fn() };
    const runner = makeRunner(scanner, bot, { quotaCircuit });
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      const first = runner.start();
      const second = runner.start();
      expect(second).toBe(first);
      expect(scanner.start).toHaveBeenCalledOnce();
      expect(quotaCircuit.onOpen).toHaveBeenCalledOnce();
      startup.resolve();
      await Promise.all([first, second]);
      await runner.start();
      expect(scanner.start).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(30_001);
      expect(bot.warmFastPath).toHaveBeenCalledOnce();
      runner.stop();
      expect(unsubscribe).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      startup.resolve();
      runner.stop();
    }
  });

  it("cleans a failed startup before allowing a retry", async () => {
    vi.useFakeTimers();
    const unsubscribe = vi.fn();
    const quotaCircuit = { onOpen: vi.fn(() => unsubscribe), isOpen: false };
    const scanner = {
      start: vi
        .fn()
        .mockRejectedValueOnce(new Error("startup failed"))
        .mockResolvedValue(undefined),
      stop: vi.fn(),
    };
    const runner = makeRunner(scanner, {}, { quotaCircuit });
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      await expect(runner.start()).rejects.toThrow("startup failed");
      expect(unsubscribe).toHaveBeenCalledOnce();
      expect(scanner.stop).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
      await runner.start();
      expect(scanner.start).toHaveBeenCalledTimes(2);
      expect(quotaCircuit.onOpen).toHaveBeenCalledTimes(2);
    } finally {
      runner.stop();
    }
  });

  it("does not tear down the replacement when an old startup rejects", async () => {
    vi.useFakeTimers();
    const oldStartup = deferred();
    const scanner = {
      start: vi.fn().mockReturnValueOnce(oldStartup.promise).mockResolvedValue(undefined),
      scanPending: vi.fn(async () => scanResult()),
      getCandidateCacheAgeMs: vi.fn(() => 0),
      getPendingLogFilters: vi.fn(() => []),
      stop: vi.fn(),
    };
    const bot = { warmFastPath: vi.fn(async () => undefined) };
    const runner = makeRunner(scanner, bot);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      const oldStart = runner.start();
      const oldOutcome = oldStart.catch((error: unknown) => error);
      runner.stop();
      await runner.start();
      oldStartup.reject(new Error("old startup failed"));
      expect(await oldOutcome).toBeInstanceOf(Error);
      expect(runner.snapshot().running).toBe(true);
      expect(scanner.stop).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(30_001);
      expect(bot.warmFastPath).toHaveBeenCalledOnce();
    } finally {
      runner.stop();
      oldStartup.resolve();
    }
  });

  it("clears stopped timer handles so fee warm and reconnect can start again", async () => {
    vi.useFakeTimers();
    const scanner = {
      start: vi.fn(async () => undefined),
      scanPending: vi.fn(async () => scanResult()),
      stop: vi.fn(),
    };
    const bot = { warmFeeQuote: vi.fn(async () => undefined), warmFastPath: vi.fn() };
    const runner = makeRunner(scanner, bot, { subscription: "pendingLogs" });
    const state = runner as unknown as {
      reconnectTimer?: NodeJS.Timeout;
      subscriptionAckTimer?: NodeJS.Timeout;
      warmTimer?: NodeJS.Timeout;
      feeTimer?: NodeJS.Timeout;
      adaptiveTimer?: NodeJS.Timeout;
      startFeeWarmTimer(): void;
      scheduleFlashblocksReconnect(): void;
      connectFlashblocksSocket(): void;
    };
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    // Only isolate socket creation; exercise the real timer scheduling/stop code.
    vi.spyOn(state, "connectFlashblocksSocket").mockImplementation(() => undefined);
    Object.defineProperty(runner, "wsUrl", { value: "wss://test.invalid" });
    try {
      await runner.start();
      state.scheduleFlashblocksReconnect();
      state.subscriptionAckTimer = setTimeout(() => undefined, 99_000);
      runner.stop();
      expect(state.reconnectTimer).toBeUndefined();
      expect(state.subscriptionAckTimer).toBeUndefined();
      expect(state.warmTimer).toBeUndefined();
      expect(state.feeTimer).toBeUndefined();
      expect(state.adaptiveTimer).toBeUndefined();
      expect(vi.getTimerCount()).toBe(0);
      await runner.start();
      state.scheduleFlashblocksReconnect();
      expect(state.reconnectTimer).toBeDefined();
      await vi.advanceTimersByTimeAsync(1_001);
      expect(bot.warmFeeQuote).toHaveBeenCalledOnce();
    } finally {
      runner.stop();
    }
  });

  it("does not let an old fee warm continuation change the new lifecycle", async () => {
    vi.useFakeTimers();
    const oldWarm = deferred();
    const newWarm = deferred();
    const runner = makeRunner(
      {
        start: vi.fn(async () => undefined),
        scanPending: vi.fn(async () => scanResult()),
        stop: vi.fn(),
      },
      {
        warmFeeQuote: vi.fn().mockReturnValueOnce(oldWarm.promise).mockReturnValue(newWarm.promise),
        warmFastPath: vi.fn(),
      },
      { subscription: "pendingLogs" },
    );
    const state = runner as unknown as {
      feeRefreshFailures: number;
      feeTimer?: NodeJS.Timeout;
      connectFlashblocksSocket(): void;
    };
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(state, "connectFlashblocksSocket").mockImplementation(() => undefined);
    Object.defineProperty(runner, "wsUrl", { value: "wss://test.invalid" });
    try {
      await runner.start();
      await vi.advanceTimersByTimeAsync(1_000);
      runner.stop();
      await runner.start();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(state.feeTimer).toBeUndefined(); // Current warm is still in flight.
      oldWarm.reject(new Error("old fee request failed"));
      await vi.advanceTimersByTimeAsync(0);
      expect(state.feeRefreshFailures).toBe(0);
      expect(state.feeTimer).toBeUndefined();
      newWarm.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(state.feeTimer).toBeDefined();
    } finally {
      runner.stop();
      oldWarm.resolve();
      newWarm.resolve();
    }
  });

  it.each(["resolve", "reject", "timeout"] as const)(
    "ignores old execution %s statistics but preserves safe identity cleanup",
    async (outcome) => {
      vi.useFakeTimers();
      const oldExecution = deferred();
      const scanner = {
        start: vi.fn(async () => undefined),
        scanPending: vi
          .fn()
          .mockResolvedValueOnce(scanResult([{}]))
          .mockResolvedValue(scanResult()),
        getCandidateCacheAgeMs: vi.fn(() => 0),
        getPendingLogFilters: vi.fn(() => []),
        stop: vi.fn(),
      };
      const runner = makeRunner(scanner, {
        runPositions: vi.fn(() => oldExecution.promise),
        warmFastPath: vi.fn(async () => undefined),
      });
      vi.spyOn(console, "log").mockImplementation(() => undefined);
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      try {
        const processing = internals(runner).process(trigger(1));
        await vi.advanceTimersByTimeAsync(0);
        runner.stop();
        await runner.start();
        // Preserve newer diagnostic state; old outcomes must neither increment nor reset it.
        const state = runner as unknown as { consecutiveExecutionFailures: number };
        state.consecutiveExecutionFailures = 3;
        if (outcome === "timeout") {
          await vi.advanceTimersByTimeAsync(FLASHBLOCK_PROCESS_WATCHDOG_MS + 1);
        } else if (outcome === "reject") oldExecution.reject(new Error("old failure"));
        else oldExecution.resolve();
        await processing;
        expect(runner.snapshot()).toMatchObject({
          consecutiveExecutionFailures: 3,
          executionFailures: 0,
          executionTimeoutRecoveries: 0,
          executionInFlight: false,
        });
      } finally {
        runner.stop();
        oldExecution.resolve();
      }
    },
  );

  it("keeps an old unknown submission overdue without contaminating new failure statistics", async () => {
    vi.useFakeTimers();
    const execution = deferred();
    const bot = {
      warmFastPath: vi.fn(async () => undefined),
      runPositions: vi.fn((_positions, _tag, lease: ExecutionLease) => {
        lease.enterSubmission();
        return execution.promise;
      }),
    };
    const runner = makeRunner(
      {
        start: vi.fn(async () => undefined),
        scanPending: vi.fn(async () => scanResult([{}])),
        getCandidateCacheAgeMs: vi.fn(() => 0),
        getPendingLogFilters: vi.fn(() => []),
        stop: vi.fn(),
      },
      bot,
    );
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const processing = internals(runner).process(trigger(1));
      await vi.advanceTimersByTimeAsync(0);
      runner.stop();
      await runner.start();
      await vi.advanceTimersByTimeAsync(FLASHBLOCK_PROCESS_WATCHDOG_MS + 1);
      await processing;
      expect(runner.snapshot()).toMatchObject({
        running: true,
        executionOverdue: true,
        executionInFlight: true,
        executionSubmissionStarted: true,
        executionFailures: 0,
        consecutiveExecutionFailures: 0,
        executionTimeoutRecoveries: 0,
      });
      expect(bot.runPositions).toHaveBeenCalledOnce();
      execution.reject(new Error("old broadcast settled with failure"));
      await vi.advanceTimersByTimeAsync(0);
      expect(runner.snapshot()).toMatchObject({
        executionInFlight: false,
        executionFailures: 0,
        consecutiveExecutionFailures: 0,
      });
    } finally {
      runner.stop();
      execution.resolve();
    }
  });
  it("records a successful scan and arms before position execution rejects", async () => {
    const execution = deferred();
    const scanner = {
      scanPending: vi.fn(async () => scanResult([{}])),
      getCandidateCacheAgeMs: vi.fn(() => 0),
      getPendingLogFilters: vi.fn(() => []),
      stop: vi.fn(),
    };
    const bot = { runPositions: vi.fn(() => execution.promise) };
    const runner = makeRunner(scanner, bot);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "log").mockImplementation(() => undefined);

    const processing = internals(runner).process(trigger(1));
    await vi.waitFor(() => {
      expect(bot.runPositions).toHaveBeenCalledOnce();
    });

    expect(runner.snapshot()).toMatchObject({
      armed: true,
      processedScans: 1,
      consecutiveFailures: 0,
      executionInFlight: true,
      lastScanAgeMs: expect.any(Number),
    });

    execution.reject(new Error("pricing failed"));
    await processing;

    expect(runner.snapshot()).toMatchObject({
      processedScans: 1,
      consecutiveFailures: 0,
      executionFailures: 1,
      consecutiveExecutionFailures: 1,
      executionInFlight: false,
    });
    expect(error).toHaveBeenCalledWith(expect.stringContaining("[执行失败]"));
    expect(error).not.toHaveBeenCalledWith(expect.stringContaining("[检测失败]"));
  });

  it("times out a stuck pending scan and permits the next scan", async () => {
    vi.useFakeTimers();
    const scanner = {
      scanPending: vi
        .fn()
        .mockImplementationOnce(() => new Promise(() => undefined))
        .mockResolvedValueOnce(scanResult()),
      getCandidateCacheAgeMs: vi.fn(() => 0),
      getPendingLogFilters: vi.fn(() => []),
      stop: vi.fn(),
    };
    const runner = makeRunner(scanner, { runPositions: vi.fn() });
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const stuck = internals(runner).process(trigger(1));
    await vi.advanceTimersByTimeAsync(FLASHBLOCK_PROCESS_WATCHDOG_MS + 1);
    await stuck;

    expect(runner.snapshot()).toMatchObject({
      processedScans: 0,
      consecutiveFailures: 1,
    });
    expect(error).toHaveBeenCalledWith(expect.stringContaining("process watchdog"));

    await internals(runner).process(trigger(2));
    expect(scanner.scanPending).toHaveBeenCalledTimes(2);
    expect(runner.snapshot()).toMatchObject({
      processedScans: 1,
      consecutiveFailures: 0,
    });
  });

  it("retains a timed-out submission lock and reports it unhealthy until settled", async () => {
    vi.useFakeTimers();
    const execution = deferred();
    const scanner = {
      scanPending: vi.fn(async () => scanResult([{}])),
      getCandidateCacheAgeMs: vi.fn(() => 0),
      getPendingLogFilters: vi.fn(() => []),
      stop: vi.fn(),
    };
    const bot = {
      runPositions: vi.fn((_positions, _tag, lease: ExecutionLease) => {
        lease.enterSubmission();
        return execution.promise;
      }),
    };
    const runner = makeRunner(scanner, bot);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);

    const stuck = internals(runner).process(trigger(1));
    await vi.advanceTimersByTimeAsync(FLASHBLOCK_PROCESS_WATCHDOG_MS + 1);
    await stuck;

    expect(runner.snapshot()).toMatchObject({
      processedScans: 1,
      consecutiveFailures: 0,
      executionFailures: 1,
      executionInFlight: true,
      executionOverdue: true,
      executionSubmissionStarted: true,
      executionTimeoutRecoveries: 0,
    });

    await internals(runner).process(trigger(2));
    expect(scanner.scanPending).toHaveBeenCalledTimes(2);
    expect(bot.runPositions).toHaveBeenCalledTimes(1);
    expect(runner.snapshot()).toMatchObject({
      processedScans: 2,
      executionBusySkips: 1,
      executionInFlight: true,
    });

    execution.resolve();
    await execution.promise;
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(runner.snapshot().executionInFlight).toBe(false);
    expect(runner.snapshot().executionOverdue).toBe(false);
  });

  it("recovers a stuck read-only execution and prevents its late continuation from submitting", async () => {
    vi.useFakeTimers();
    const firstRead = deferred();
    const secondRead = deferred();
    const submitted = vi.fn();
    const leases: ExecutionLease[] = [];
    const scanner = {
      scanPending: vi.fn(async () => scanResult([{}])),
      getCandidateCacheAgeMs: vi.fn(() => 0),
      getPendingLogFilters: vi.fn(() => []),
      stop: vi.fn(),
    };
    const bot = {
      runPositions: vi.fn(async (_positions, _tag, lease: ExecutionLease) => {
        leases.push(lease);
        await (leases.length === 1 ? firstRead.promise : secondRead.promise);
        lease.enterSubmission();
        submitted();
      }),
    };
    const runner = makeRunner(scanner, bot);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);

    const stuck = internals(runner).process(trigger(1));
    await vi.advanceTimersByTimeAsync(FLASHBLOCK_PROCESS_WATCHDOG_MS + 1);
    await stuck;
    expect(leases[0]!.cancelled).toBe(true);
    expect(runner.snapshot()).toMatchObject({
      executionFailures: 1,
      executionInFlight: false,
      executionOverdue: false,
      executionTimeoutRecoveries: 1,
    });

    const next = internals(runner).process(trigger(2));
    await vi.advanceTimersByTimeAsync(0);
    expect(bot.runPositions).toHaveBeenCalledTimes(2);
    expect(runner.snapshot().executionInFlight).toBe(true);

    // The abandoned batch eventually wakes, but cannot sign or release batch 2.
    firstRead.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(submitted).not.toHaveBeenCalled();
    expect(runner.snapshot().executionInFlight).toBe(true);

    secondRead.resolve();
    await next;
    expect(submitted).toHaveBeenCalledOnce();
    expect(runner.snapshot()).toMatchObject({
      executionInFlight: false,
      consecutiveExecutionFailures: 0,
    });
  });

  it("revokes an in-flight read-only batch when stopped", async () => {
    const execution = deferred();
    let lease: ExecutionLease | undefined;
    const runner = makeRunner(
      {
        scanPending: vi.fn(async () => scanResult([{}])),
        getCandidateCacheAgeMs: vi.fn(() => 0),
        getPendingLogFilters: vi.fn(() => []),
        stop: vi.fn(),
      },
      {
        runPositions: vi.fn((_positions, _tag, current: ExecutionLease) => {
          lease = current;
          return execution.promise;
        }),
      },
    );
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const processing = internals(runner).process(trigger(1));
    await vi.waitFor(() => {
      expect(lease).toBeDefined();
    });
    runner.stop();
    expect(() => {
      lease!.enterSubmission();
    }).toThrow("runner stopped");
    execution.resolve();
    await processing;
  });

  it("does not create a submission lease when a pending scan returns after stop", async () => {
    const scan = deferred();
    const submitted = vi.fn();
    const scanner = {
      scanPending: vi.fn(() => scan.promise.then(() => scanResult([{}]))),
      getCandidateCacheAgeMs: vi.fn(() => 0),
      getPendingLogFilters: vi.fn(() => []),
      stop: vi.fn(),
    };
    const bot = {
      runPositions: vi.fn(async (_positions, _tag, lease: ExecutionLease) => {
        lease.enterSubmission();
        submitted();
      }),
    };
    const runner = makeRunner(scanner, bot);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const processing = internals(runner).process(trigger(1));
    expect(scanner.scanPending).toHaveBeenCalledOnce();
    runner.stop();
    scan.resolve();
    await processing;
    expect(bot.runPositions).not.toHaveBeenCalled();
    expect(submitted).not.toHaveBeenCalled();
    expect(runner.snapshot()).toMatchObject({ running: false, executionInFlight: false });
  });

  it("does not revive an old scan after stop/start reuses the runner", async () => {
    const oldScan = deferred();
    const scanner = {
      start: vi.fn(async () => undefined),
      scanPending: vi
        .fn()
        .mockImplementationOnce(() => oldScan.promise.then(() => scanResult([{}])))
        .mockResolvedValue(scanResult([{}])),
      getCandidateCacheAgeMs: vi.fn(() => 0),
      getPendingLogFilters: vi.fn(() => []),
      stop: vi.fn(),
    };
    const bot = {
      warmFastPath: vi.fn(async () => undefined),
      runPositions: vi.fn(async (_positions, _tag, lease: ExecutionLease) => {
        lease.enterSubmission();
      }),
    };
    const runner = makeRunner(scanner, bot);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      const oldProcessing = internals(runner).process(trigger(1));
      runner.stop();
      await runner.start();
      expect(runner.snapshot().running).toBe(true);
      oldScan.resolve();
      await oldProcessing;
      expect(bot.runPositions).not.toHaveBeenCalled();
      await internals(runner).process(trigger(2));
      expect(bot.runPositions).toHaveBeenCalledOnce();
    } finally {
      runner.stop();
    }
  });

  it("does not install background warm timers when stopped during startup", async () => {
    vi.useFakeTimers();
    const startup = deferred();
    const scanner = {
      start: vi.fn(() => startup.promise),
      scanPending: vi.fn(async () => scanResult()),
      getCandidateCacheAgeMs: vi.fn(() => 0),
      getPendingLogFilters: vi.fn(() => []),
      stop: vi.fn(),
    };
    const bot = { warmFastPath: vi.fn(async () => undefined), runPositions: vi.fn() };
    const runner = makeRunner(scanner, bot);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      const starting = runner.start();
      runner.stop();
      startup.resolve();
      await starting;
      await vi.advanceTimersByTimeAsync(60_001);
      expect(bot.warmFastPath).not.toHaveBeenCalled();
      expect(scanner.scanPending).not.toHaveBeenCalled();
      expect(runner.snapshot().running).toBe(false);
    } finally {
      runner.stop();
    }
  });

  it("ignores an old startup completion after a replacement startup succeeds", async () => {
    vi.useFakeTimers();
    const oldStartup = deferred();
    const scanner = {
      start: vi
        .fn()
        .mockImplementationOnce(() => oldStartup.promise)
        .mockResolvedValue(undefined),
      scanPending: vi.fn(async () => scanResult()),
      getCandidateCacheAgeMs: vi.fn(() => 0),
      getPendingLogFilters: vi.fn(() => []),
      stop: vi.fn(),
    };
    const bot = { warmFastPath: vi.fn(async () => undefined), runPositions: vi.fn() };
    const runner = makeRunner(scanner, bot);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      const firstStart = runner.start();
      runner.stop();
      await runner.start();
      oldStartup.resolve();
      await firstStart;
      await vi.advanceTimersByTimeAsync(30_001);
      expect(bot.warmFastPath).toHaveBeenCalledOnce();
      runner.stop();
      await vi.advanceTimersByTimeAsync(30_001);
      expect(bot.warmFastPath).toHaveBeenCalledOnce();
    } finally {
      runner.stop();
    }
  });

  it("does not let a stopped scan failure overwrite the new lifecycle health", async () => {
    const oldScan = deferred();
    const scanner = {
      start: vi.fn(async () => undefined),
      scanPending: vi.fn(() => oldScan.promise),
      getCandidateCacheAgeMs: vi.fn(() => 0),
      getPendingLogFilters: vi.fn(() => []),
      stop: vi.fn(),
    };
    const runner = makeRunner(scanner, { warmFastPath: vi.fn(), runPositions: vi.fn() });
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      const oldProcessing = internals(runner).process(trigger(1));
      runner.stop();
      await runner.start();
      oldScan.reject(new Error("old provider failure"));
      await oldProcessing;
      expect(runner.snapshot()).toMatchObject({ running: true, consecutiveFailures: 0 });
    } finally {
      runner.stop();
    }
  });

  it("preserves an unresolved submission lock across stop/start until actual settlement", async () => {
    const execution = deferred();
    const scanner = {
      start: vi.fn(async () => undefined),
      scanPending: vi.fn(async () => scanResult([{}])),
      getCandidateCacheAgeMs: vi.fn(() => 0),
      getPendingLogFilters: vi.fn(() => []),
      stop: vi.fn(),
    };
    const bot = {
      warmFastPath: vi.fn(async () => undefined),
      runPositions: vi
        .fn()
        .mockImplementationOnce((_positions, _tag, lease: ExecutionLease) => {
          lease.enterSubmission();
          return execution.promise;
        })
        .mockResolvedValue(undefined),
    };
    const runner = makeRunner(scanner, bot);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const first = internals(runner).process(trigger(1));
      await vi.waitFor(() => {
        expect(bot.runPositions).toHaveBeenCalledOnce();
      });
      runner.stop();
      await runner.start();
      await internals(runner).process(trigger(2));
      expect(bot.runPositions).toHaveBeenCalledOnce();
      expect(runner.snapshot()).toMatchObject({
        executionInFlight: true,
        executionSubmissionStarted: true,
        executionBusySkips: 1,
      });
      execution.resolve();
      await first;
      await internals(runner).process(trigger(3));
      expect(bot.runPositions).toHaveBeenCalledTimes(2);
    } finally {
      execution.resolve();
      runner.stop();
    }
  });
});
