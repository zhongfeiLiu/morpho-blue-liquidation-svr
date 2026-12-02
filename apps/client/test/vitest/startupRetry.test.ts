import { afterEach, describe, expect, it, vi } from "vitest";

import { ReadDeadlineError, withReadDeadline } from "../../src/utils/readDeadline.js";
import {
  isTransientStartupError,
  runStartupSequence,
  startupRetryDelayMs,
} from "../../src/utils/startupRetry.js";

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe("startup retry policy", () => {
  it.each(["submission nonce read", "fee quote read", "read-only fast-path warmup"])(
    "retries a genuine %s deadline in the same startup sequence with capped backoff",
    async (label) => {
      vi.useFakeTimers();
      const delays = [1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000];
      let attempts = 0;
      const launch = vi.fn(async () => {
        attempts++;
        await withReadDeadline(
          () =>
            attempts <= delays.length ? new Promise<void>(() => undefined) : Promise.resolve(),
          10,
          label,
        );
      });
      const onRetry = vi.fn();
      const startHealthServer = vi.fn(async () => undefined);
      // Observe either outcome immediately so the pre-fix fatal error is not unhandled.
      const result = runStartupSequence({
        launch,
        startHealthServer,
        onRetry,
        onHealthServerError: vi.fn(),
      }).then(
        () => ({ ok: true }),
        (error: unknown) => ({ ok: false, error }),
      );

      for (const [index, delay] of delays.entries()) {
        await vi.advanceTimersByTimeAsync(10);
        expect(onRetry).toHaveBeenCalledTimes(index + 1);
        expect(onRetry).toHaveBeenLastCalledWith(expect.any(ReadDeadlineError), index + 1, delay);
        expect(onRetry.mock.lastCall?.[0]).toMatchObject({ label, timeoutMs: 10 });
        expect(startHealthServer).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(delay - 1);
        expect(launch).toHaveBeenCalledTimes(index + 1);
        await vi.advanceTimersByTimeAsync(1);
      }
      await expect(result).resolves.toEqual({ ok: true });
      expect(launch).toHaveBeenCalledTimes(9);
      expect(startHealthServer).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each([
    new Error("fee quote read exceeded 5000ms"),
    new Error("risk allocation exceeded the configured budget"),
    Object.assign(new Error("read exceeded 100ms"), { name: "ReadDeadlineError" }),
  ])("keeps arbitrary exceeded text or a spoofed deadline name fatal: %s", async (error) => {
    const onRetry = vi.fn();
    const sleep = vi.fn(async () => undefined);
    const startHealthServer = vi.fn(async () => undefined);
    const launch = vi.fn().mockRejectedValue(error);
    expect(isTransientStartupError(error)).toBe(false);
    await expect(
      runStartupSequence({
        launch,
        startHealthServer,
        onRetry,
        onHealthServerError: vi.fn(),
        sleep,
      }),
    ).rejects.toBe(error);
    expect(launch).toHaveBeenCalledOnce();
    expect(onRetry).not.toHaveBeenCalled();
    expect(sleep).not.toHaveBeenCalled();
    expect(startHealthServer).not.toHaveBeenCalled();
  });

  it("recognizes transport timeouts and upstream 5xx while rejecting deterministic failures", () => {
    expect(
      isTransientStartupError({
        name: "HttpRequestError",
        shortMessage: "HTTP request failed.",
        status: 503,
      }),
    ).toBe(true);
    expect(
      isTransientStartupError({
        shortMessage: "HTTP request failed.",
        cause: { code: "ECONNRESET" },
      }),
    ).toBe(true);
    expect(isTransientStartupError(new Error("HTTP 503 Service Unavailable"))).toBe(true);
    expect(isTransientStartupError({ response: { status: 502 } })).toBe(true);
    expect(isTransientStartupError(new Error("The request took too long to respond."))).toBe(true);
    expect(isTransientStartupError({ status: 401, message: "HTTP request failed." })).toBe(false);
    expect(isTransientStartupError(new Error("HTTP 401 fetch failed"))).toBe(false);
    expect(
      isTransientStartupError({ response: { statusCode: 403 }, cause: { code: "ECONNRESET" } }),
    ).toBe(false);
    expect(isTransientStartupError(new Error("LIQUIDATION_PRIVATE_KEY_8453 is not set"))).toBe(
      false,
    );
    expect(isTransientStartupError(new Error("This safety profile only supports Base"))).toBe(
      false,
    );
  });

  it("caps exponential backoff", () => {
    expect([1, 2, 3, 4, 5, 6, 7, 8].map((failure) => startupRetryDelayMs(failure))).toEqual([
      1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000,
    ]);
  });

  it("retries transient launch failures before starting the health server", async () => {
    const events: string[] = [];
    const launch = vi
      .fn()
      .mockImplementationOnce(async () => {
        events.push("launch-1");
        throw new Error("The request took too long to respond.");
      })
      .mockImplementationOnce(async () => {
        events.push("launch-2");
        throw Object.assign(new Error("bad gateway"), { status: 502 });
      })
      .mockImplementationOnce(async () => {
        events.push("launch-3");
      });
    const retry = vi.fn((_: unknown, failure: number, delayMs: number) => {
      events.push(`retry-${failure}-${delayMs}`);
    });
    const sleep = vi.fn(async (delayMs: number) => {
      events.push(`sleep-${delayMs}`);
    });
    const startHealthServer = vi.fn(async () => {
      events.push("health");
    });

    await runStartupSequence({
      launch,
      startHealthServer,
      onRetry: retry,
      onHealthServerError: vi.fn(),
      sleep,
    });

    expect(events).toEqual([
      "launch-1",
      "retry-1-1000",
      "sleep-1000",
      "launch-2",
      "retry-2-2000",
      "sleep-2000",
      "launch-3",
      "health",
    ]);
  });

  it("fails immediately for deterministic startup errors", async () => {
    const error = new Error("Flashblocks is enabled but no WebSocket URL was configured");
    const sleep = vi.fn(async () => undefined);
    const startHealthServer = vi.fn(async () => undefined);

    await expect(
      runStartupSequence({
        launch: vi.fn().mockRejectedValue(error),
        startHealthServer,
        onRetry: vi.fn(),
        onHealthServerError: vi.fn(),
        sleep,
      }),
    ).rejects.toBe(error);
    expect(sleep).not.toHaveBeenCalled();
    expect(startHealthServer).not.toHaveBeenCalled();
  });

  it("keeps the launched trading loop alive when the diagnostic listener fails", async () => {
    const events: string[] = [];
    const listenerError = Object.assign(new Error("address already in use"), {
      code: "EADDRINUSE",
    });
    const onHealthServerError = vi.fn((error: unknown) => {
      expect(error).toBe(listenerError);
      events.push("health-error");
    });

    await expect(
      runStartupSequence({
        launch: async () => {
          events.push("launch");
        },
        startHealthServer: async () => {
          events.push("health");
          throw listenerError;
        },
        onRetry: vi.fn(),
        onHealthServerError,
      }),
    ).resolves.toBeUndefined();

    expect(events).toEqual(["launch", "health", "health-error"]);
    expect(onHealthServerError).toHaveBeenCalledOnce();
  });
});
