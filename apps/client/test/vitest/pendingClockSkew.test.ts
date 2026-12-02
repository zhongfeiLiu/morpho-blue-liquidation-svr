import { describe, expect, it } from "vitest";

import { assertUsablePendingClock, resolveAccrualTimestamp } from "../../src/flashblocks.js";
import { UnusablePendingStateError } from "../../src/utils/pendingStateRecovery.js";

describe("resolveAccrualTimestamp", () => {
  it("projects accrual through wall clock at the 120-second boundary", () => {
    expect(resolveAccrualTimestamp(1_000n, 1_050n, 1_120n)).toEqual({
      timestamp: 1_120n,
      clockDeltaSeconds: 120n,
      clamped: false,
    });
  });

  it("clamps a 121-second skew to pending state and market lastUpdate", () => {
    expect(resolveAccrualTimestamp(1_000n, 1_050n, 1_121n)).toEqual({
      timestamp: 1_050n,
      clockDeltaSeconds: 121n,
      clamped: true,
    });
  });

  it("still clamps at the 900-second usable-state boundary", () => {
    expect(resolveAccrualTimestamp(1_000n, 1_500n, 1_900n)).toEqual({
      timestamp: 1_500n,
      clockDeltaSeconds: 900n,
      clamped: true,
    });
  });

  it("rejects pending state at 901 seconds of skew", () => {
    expect(() => resolveAccrualTimestamp(1_000n, 1_500n, 1_901n)).toThrow(
      "pending state is too stale",
    );
  });
});

describe("assertUsablePendingClock", () => {
  // The read validator has no per-market lastUpdate, so it must be able to judge
  // snapshot freshness without inventing one.
  it("returns the delta and accepts skew up to the 900-second bound", () => {
    expect(assertUsablePendingClock(1_000n, 1_000n)).toBe(0n);
    expect(assertUsablePendingClock(1_000n, 1_900n)).toBe(900n);
    // Direction must not matter: a pending block ahead of the wall clock is just
    // as stale a signal as one behind it.
    expect(assertUsablePendingClock(1_900n, 1_000n)).toBe(900n);
  });

  it("throws an UnusablePendingStateError past the bound so the read can be retried", () => {
    expect(() => assertUsablePendingClock(1_000n, 1_901n)).toThrow(UnusablePendingStateError);
  });

  it("agrees with resolveAccrualTimestamp on the same inputs", () => {
    for (const [pending, wall] of [
      [1_000n, 1_000n],
      [1_000n, 1_120n],
      [1_000n, 1_121n],
      [1_000n, 1_900n],
    ] as const) {
      expect(assertUsablePendingClock(pending, wall)).toBe(
        resolveAccrualTimestamp(pending, pending, wall).clockDeltaSeconds,
      );
    }
  });
});
