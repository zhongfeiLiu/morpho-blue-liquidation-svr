import { afterEach, expect, it, vi } from "vitest";

import { AttemptTiming } from "../../src/utils/attemptTiming.js";

afterEach(() => vi.useRealTimers());

it("records overlapping stages, failed operations and repeated calls using a monotonic clock", async () => {
  vi.useFakeTimers();
  const onStageComplete = vi.fn();
  const timing = new AttemptTiming(onStageComplete);
  const route = timing.measure(
    "route",
    () => new Promise<void>((resolve) => setTimeout(resolve, 100)),
  );
  const fee = timing.measure(
    "feeQuote",
    () =>
      new Promise<void>((_, reject) =>
        setTimeout(() => {
          reject(new Error("timeout"));
        }, 50),
      ),
  );
  const failure = expect(fee).rejects.toThrow("timeout");
  expect(timing.snapshot().stages.route).toMatchObject({ active: 1, calls: 1 });
  await vi.advanceTimersByTimeAsync(100);
  await Promise.all([route, failure]);
  await timing.measure("route", async () => undefined);
  expect(onStageComplete.mock.calls).toEqual([
    ["feeQuote", 50],
    ["route", 100],
    ["route", 0],
  ]);
  expect(timing.snapshot()).toEqual({
    totalMs: 100,
    stages: {
      route: { calls: 2, ms: 100, active: 0 },
      feeQuote: { calls: 1, ms: 50, active: 0 },
    },
  });
});
