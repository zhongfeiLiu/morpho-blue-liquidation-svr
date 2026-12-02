import type { Address } from "viem";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LiquidationBot } from "../../src/bot.js";

interface FeeQuote {
  suggestedPriorityFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
  maxFeePerGas: bigint;
  fetchedAt: number;
}

interface BackgroundRefreshTarget {
  feeQuote: FeeQuote;
  getFeeQuote(): Promise<FeeQuote>;
  getUsdPrice(asset: Address, pricers: unknown[]): Promise<number | undefined>;
}

const ASSET = "0x1111111111111111111111111111111111111111" as Address;

async function settleBackgroundRejection() {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

describe("stale-while-revalidate background refreshes", () => {
  let now: number;
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    now = 10_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns a stale fee quote while handling and rate-limiting refresh rejection", async () => {
    const quote: FeeQuote = {
      suggestedPriorityFeePerGas: 1n,
      maxPriorityFeePerGas: 1n,
      maxFeePerGas: 2n,
      fetchedAt: now - 3_000,
    };
    const refreshFeeQuote = vi.fn().mockRejectedValue(new Error("fee RPC unavailable"));
    const bot = Object.create(LiquidationBot.prototype) as BackgroundRefreshTarget &
      Record<string, unknown>;
    Object.assign(bot, {
      logTag: "[fee-test] ",
      feeQuote: quote,
      refreshFeeQuote,
      backgroundRefreshWarnings: new Map(),
    });

    await expect(bot.getFeeQuote()).resolves.toBe(quote);
    await expect(bot.getFeeQuote()).resolves.toBe(quote);
    await settleBackgroundRejection();

    expect(refreshFeeQuote).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenLastCalledWith(
      expect.stringContaining("channel=fee-quote suppressed=0 cached fee quote retained"),
    );

    now += 60_001;
    quote.fetchedAt = now - 3_000;
    await expect(bot.getFeeQuote()).resolves.toBe(quote);
    await settleBackgroundRejection();

    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenLastCalledWith(
      expect.stringContaining("channel=fee-quote suppressed=1 cached fee quote retained"),
    );
  });

  it("also handles the defensive cached-price background refresh path", async () => {
    const refreshUsdPrice = vi.fn().mockRejectedValue(new Error("unexpected refresh failure"));
    const bot = Object.create(LiquidationBot.prototype) as BackgroundRefreshTarget &
      Record<string, unknown>;
    Object.assign(bot, {
      logTag: "[price-test] ",
      priceCacheMs: 10_000,
      usdPriceCache: new Map([[ASSET.toLowerCase(), { price: 2_500, fetchedAt: now - 15_000 }]]),
      refreshUsdPrice,
      backgroundRefreshWarnings: new Map(),
    });

    await expect(bot.getUsdPrice(ASSET, [{}])).resolves.toBe(2_500);
    await settleBackgroundRejection();

    expect(warn).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining(`channel=usd-price:${ASSET.toLowerCase()}`),
    );
  });
});
