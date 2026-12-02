import { afterEach, describe, expect, it, vi } from "vitest";

import { FlashblocksRaceRunner, PendingCandidateScanner } from "../../src/flashblocks.js";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Flashblocks partial-warning channels", () => {
  it("rate-limits each failure mode independently and labels its log", () => {
    const scanner = new PendingCandidateScanner(
      "[test]",
      8_453,
      {} as never,
      {} as never,
      [],
      {} as never,
    );
    const internals = scanner as unknown as {
      warnPartial(channel: string, message: string): void;
    };
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    internals.warnPartial("clock-skew", "clock warning");
    internals.warnPartial("clock-skew", "repeated clock warning");
    internals.warnPartial("market-read", "market warning");
    internals.warnPartial("position-read", "position warning");

    expect(warn).toHaveBeenCalledTimes(3);
    expect(warn.mock.calls.map(([message]) => message)).toEqual([
      expect.stringContaining("channel=clock-skew"),
      expect.stringContaining("channel=market-read"),
      expect.stringContaining("channel=position-read"),
    ]);

    now.mockReturnValue(61_000);
    internals.warnPartial("clock-skew", "clock warning after interval");
    expect(warn).toHaveBeenLastCalledWith(expect.stringContaining("suppressed=1"));
  });
});

describe("Flashblocks clock metrics", () => {
  it("clears a previously healthy clock snapshot when the next scan fails", async () => {
    const scanner = {
      scanPending: vi
        .fn()
        .mockResolvedValueOnce({
          positions: [],
          metrics: {
            candidates: 1,
            positionsRead: 1,
            liquidatable: 0,
            readMs: 1,
            pendingClockDeltaSeconds: 75,
            staleTimestampClamped: false,
          },
        })
        .mockRejectedValueOnce(new Error("pending state is too stale")),
      getCandidateCacheAgeMs: vi.fn(() => 0),
      getPendingLogFilters: vi.fn(() => []),
      stop: vi.fn(),
    };
    const runner = new FlashblocksRaceRunner(
      "[test]",
      {} as never,
      scanner as never,
      { runPositions: vi.fn() } as never,
      {
        armedMaxHealthFactor: 1.03,
        armedDurationMs: 30_000,
        wsSubscription: "httpPolling",
      } as never,
    );
    const internals = runner as unknown as {
      process(trigger: {
        sequence: number;
        blockNumber: bigint;
        receivedAt: number;
        forceArm: boolean;
      }): Promise<void>;
    };
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    await internals.process({ sequence: 1, blockNumber: 1n, receivedAt: 0, forceArm: false });
    expect(runner.snapshot()).toMatchObject({
      pendingClockDeltaSeconds: 75,
      staleTimestampClamped: false,
    });

    await internals.process({ sequence: 2, blockNumber: 2n, receivedAt: 0, forceArm: false });
    expect(runner.snapshot()).toMatchObject({
      pendingClockDeltaSeconds: undefined,
      staleTimestampClamped: undefined,
      consecutiveFailures: 1,
    });
  });
});
