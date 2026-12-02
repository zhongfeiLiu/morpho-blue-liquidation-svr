import type { AccrualPosition } from "@morpho-org/blue-sdk";
import type { Address } from "viem";
import { afterEach, describe, expect, it, vi } from "vitest";

import { LiquidationBot } from "../../src/bot.js";
import { ExecutionLease } from "../../src/utils/executionLease.js";

const ASSET = "0x1111111111111111111111111111111111111111" as Address;
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("execution recovery before signing", () => {
  it("prevents a late ranking result from executing after its lease was cancelled", async () => {
    const ranking = deferred<number>();
    const liquidate = vi.fn();
    const position = { user: ASSET, seizableCollateral: 100n, collateral: 200n } as AccrualPosition;
    const bot = Object.assign(
      Object.create(LiquidationBot.prototype) as Pick<LiquidationBot, "runPositions">,
      {
        fetchMarkets: vi.fn().mockResolvedValue(undefined),
        decreaseSeizableCollateral: vi.fn().mockReturnValue(100n),
        estimateRepayUsd: vi.fn().mockReturnValue(ranking.promise),
        maxRepayUsdFor: vi.fn().mockReturnValue(100),
        liquidate,
      },
    );
    const lease = new ExecutionLease(Infinity);
    const run = bot.runPositions([position], "pending", lease);
    const rejected = expect(run).rejects.toThrow("watchdog expired");
    await Promise.resolve();
    await Promise.resolve();
    lease.cancel("watchdog expired");
    expect(lease.safeToDetach).toBe(true);
    ranking.resolve(50);
    await rejected;
    expect(liquidate).not.toHaveBeenCalled();
    await bot.runPositions([position], "pending", new ExecutionLease(Infinity));
    expect(liquidate).toHaveBeenCalledOnce();
  });

  it("stops the remaining batch when cancellation occurs during a previous account", async () => {
    const lease = new ExecutionLease(Infinity);
    const liquidate = vi.fn().mockImplementation(async () => {
      lease.cancel("watchdog expired");
    });
    const position = { user: ASSET, seizableCollateral: 100n, collateral: 200n } as AccrualPosition;
    const bot = Object.assign(
      Object.create(LiquidationBot.prototype) as Pick<LiquidationBot, "runPositions">,
      {
        fetchMarkets: vi.fn().mockResolvedValue(undefined),
        decreaseSeizableCollateral: vi.fn().mockReturnValue(100n),
        estimateRepayUsd: vi.fn().mockResolvedValue(50),
        maxRepayUsdFor: vi.fn().mockReturnValue(100),
        liquidate,
      },
    );
    await expect(bot.runPositions([position, position], "pending", lease)).rejects.toThrow(
      "watchdog expired",
    );
    expect(liquidate).toHaveBeenCalledOnce();
  });
});

describe("bounded shared price refresh", () => {
  function harness() {
    const priceRefreshes = new Map();
    const usdPriceCache = new Map();
    const bot = Object.assign(
      Object.create(LiquidationBot.prototype) as {
        refreshUsdPrice(
          asset: Address,
          pricers: { price: () => Promise<number> }[],
        ): Promise<number | undefined>;
      },
      { client: {}, logTag: "[timeout-test]", priceRefreshes, usdPriceCache },
    );
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    return { bot, priceRefreshes, usdPriceCache };
  }
  it("abandons a hung provider, falls back, clears single-flight and ignores late results", async () => {
    vi.useFakeTimers();
    const h = harness();
    const hung = deferred<number>();
    const first = { price: vi.fn().mockReturnValue(hung.promise) };
    const fallback = { price: vi.fn().mockResolvedValue(1) };
    const a = h.bot.refreshUsdPrice(ASSET, [first, fallback]);
    const b = h.bot.refreshUsdPrice(ASSET, [first, fallback]);
    await vi.advanceTimersByTimeAsync(3001);
    await expect(a).resolves.toBe(1);
    await expect(b).resolves.toBe(1);
    expect(first.price).toHaveBeenCalledOnce();
    expect(fallback.price).toHaveBeenCalledOnce();
    expect(h.priceRefreshes.size).toBe(0);
    hung.resolve(10000);
    await Promise.resolve();
    await Promise.resolve();
    expect(h.usdPriceCache.get(ASSET).price).toBe(1);
    await expect(h.bot.refreshUsdPrice(ASSET, [{ price: async () => 2 }])).resolves.toBe(2);
    expect(vi.getTimerCount()).toBe(0);
  });
  it("fails closed when all providers hang and allows a future fresh attempt", async () => {
    vi.useFakeTimers();
    const h = harness();
    const result = h.bot.refreshUsdPrice(ASSET, [{ price: () => new Promise(() => undefined) }]);
    await vi.advanceTimersByTimeAsync(3001);
    await expect(result).resolves.toBeUndefined();
    expect(h.priceRefreshes.size).toBe(0);
    expect(h.usdPriceCache.size).toBe(0);
    await expect(h.bot.refreshUsdPrice(ASSET, [{ price: async () => 1 }])).resolves.toBe(1);
  });
});
