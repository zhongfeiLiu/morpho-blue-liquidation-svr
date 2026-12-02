import { type Address } from "viem";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ fetchMarket: vi.fn(), readContract: vi.fn() }));
vi.mock("@morpho-org/blue-sdk-viem", async (original) => ({
  ...(await original<typeof import("@morpho-org/blue-sdk-viem")>()),
  fetchMarket: mocks.fetchMarket,
}));
vi.mock("viem/actions", async (original) => ({
  ...(await original<typeof import("viem/actions")>()),
  readContract: mocks.readContract,
}));

import { LiquidationBot } from "../../src/bot.js";

const LOAN = "0x1111111111111111111111111111111111111111" as Address;
const COLLATERAL = "0x2222222222222222222222222222222222222222" as Address;
const EXECUTOR = "0x3333333333333333333333333333333333333333" as Address;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function harness(markets = 2) {
  const values = {
    chainId: 8453,
    logTag: "[warm-test]",
    client: {},
    executorAddress: EXECUTOR,
    wNative: COLLATERAL,
    pricers: [{}],
    safety: { liveTrading: false },
    coveredMarkets: Array.from(
      { length: markets },
      (_, index) => `0x${String(index).padStart(64, "0")}`,
    ),
    fetchMarkets: vi.fn().mockResolvedValue(undefined),
    validateMarket: vi.fn().mockResolvedValue(true),
    refreshUsdPrice: vi.fn().mockResolvedValue(1),
    getDecimals: vi.fn().mockResolvedValue(18),
    warmFeeQuote: vi.fn().mockResolvedValue(undefined),
    refreshSubmissionNonce: vi.fn(),
    liquidityVenues: [
      { supportsRoute: vi.fn().mockResolvedValue(true), convert: vi.fn() },
      { supportsRoute: vi.fn().mockResolvedValue(true), convert: vi.fn() },
    ],
  };
  const bot = Object.assign(
    Object.create(LiquidationBot.prototype) as Pick<LiquidationBot, "warmFastPath">,
    values,
  );
  return { bot, ...values };
}

beforeEach(() => {
  mocks.fetchMarket
    .mockReset()
    .mockResolvedValue({ params: { loanToken: LOAN, collateralToken: COLLATERAL } });
  mocks.readContract.mockReset();
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => vi.restoreAllMocks());

describe("bounded single-flight fast-path warmup", () => {
  it("warms all adapters and independent metadata in parallel even when the first adapter supports the route", async () => {
    const h = harness();
    const first = deferred<boolean>();
    h.liquidityVenues[0]!.supportsRoute.mockReturnValue(first.promise);
    const warming = h.bot.warmFastPath();
    await vi.waitFor(() => {
      expect(h.liquidityVenues[1]!.supportsRoute).toHaveBeenCalledTimes(2);
    });
    expect(h.warmFeeQuote).toHaveBeenCalledOnce();
    expect(h.refreshUsdPrice).toHaveBeenCalledTimes(4);
    const second = h.bot.warmFastPath();
    expect(h.fetchMarkets).toHaveBeenCalledOnce();
    first.resolve(true);
    await Promise.all([warming, second]);
    for (const venue of h.liquidityVenues) expect(venue.convert).not.toHaveBeenCalled();
    expect(h.refreshSubmissionNonce).not.toHaveBeenCalled();
    await h.bot.warmFastPath();
    expect(h.fetchMarkets).toHaveBeenCalledTimes(2);
  });

  it("does not release the warmup latch when prices fail before outstanding venue reads settle", async () => {
    const h = harness(1);
    const route = deferred<boolean>();
    h.liquidityVenues[0]!.supportsRoute.mockReturnValue(route.promise);
    h.refreshUsdPrice.mockRejectedValue(new Error("price timeout"));
    const first = h.bot.warmFastPath();
    await vi.waitFor(() => {
      expect(h.refreshUsdPrice).toHaveBeenCalledTimes(2);
    });
    const second = h.bot.warmFastPath();
    expect(h.fetchMarkets).toHaveBeenCalledOnce();
    route.resolve(false);
    await Promise.all([first, second]);
    await h.bot.warmFastPath();
    expect(h.fetchMarkets).toHaveBeenCalledTimes(2);
  });

  it("allows at most four markets to warm concurrently", async () => {
    const h = harness(9);
    const market = deferred<{ params: { loanToken: Address; collateralToken: Address } }>();
    mocks.fetchMarket.mockReturnValue(market.promise);
    const warming = h.bot.warmFastPath();
    await vi.waitFor(() => {
      expect(mocks.fetchMarket).toHaveBeenCalledTimes(4);
    });
    market.resolve({ params: { loanToken: LOAN, collateralToken: COLLATERAL } });
    await warming;
    expect(mocks.fetchMarket).toHaveBeenCalledTimes(9);
  });

  it("waits for route reads even if the concurrent fee warmup fails and permits a later retry", async () => {
    const h = harness(1);
    const route = deferred<boolean>();
    h.liquidityVenues[0]!.supportsRoute.mockReturnValue(route.promise);
    h.warmFeeQuote.mockRejectedValueOnce(new Error("fee timeout"));
    const first = h.bot.warmFastPath();
    const failure = expect(first).rejects.toThrow("fee timeout");
    await vi.waitFor(() => {
      expect(h.liquidityVenues[0]!.supportsRoute).toHaveBeenCalledOnce();
    });
    const second = h.bot.warmFastPath();
    const secondFailure = expect(second).rejects.toThrow("fee timeout");
    expect(h.fetchMarkets).toHaveBeenCalledOnce();
    route.resolve(true);
    await Promise.all([failure, secondFailure]);
    await expect(h.bot.warmFastPath()).resolves.toBeUndefined();
    expect(h.warmFeeQuote).toHaveBeenCalledTimes(2);
  });
});

describe("token metadata fast path", () => {
  function metadataBot() {
    return Object.assign(
      Object.create(LiquidationBot.prototype) as {
        getDecimals(asset: Address): Promise<number>;
        price(asset: Address, amount: bigint, pricers: unknown[]): Promise<number | undefined>;
      },
      {
        client: {},
        wNative: COLLATERAL,
        decimalsCache: new Map(),
        decimalsRefreshes: new Map(),
        getUsdPrice: vi.fn().mockResolvedValue(2),
      },
    );
  }

  it("coalesces concurrent decimals reads and reuses the completed metadata", async () => {
    const bot = metadataBot();
    const read = deferred<number>();
    mocks.readContract.mockReturnValue(read.promise);
    const first = bot.getDecimals(LOAN);
    const second = bot.getDecimals(LOAN);
    expect(mocks.readContract).toHaveBeenCalledOnce();
    read.resolve(6);
    expect(await Promise.all([first, second])).toEqual([6, 6]);
    expect(await bot.getDecimals(LOAN)).toBe(6);
    expect(mocks.readContract).toHaveBeenCalledOnce();
  });

  it("does not poison the metadata cache with a failed or invalid read", async () => {
    const bot = metadataBot();
    mocks.readContract
      .mockRejectedValueOnce(new Error("timeout"))
      .mockResolvedValueOnce(255)
      .mockResolvedValueOnce(6);
    await expect(bot.getDecimals(LOAN)).rejects.toThrow("timeout");
    await expect(bot.getDecimals(LOAN)).rejects.toThrow("invalid decimals");
    await expect(bot.getDecimals(LOAN)).resolves.toBe(6);
    expect(mocks.readContract).toHaveBeenCalledTimes(3);
  });

  it("fetches decimals while a cold price read is still pending", async () => {
    const bot = metadataBot();
    const price = deferred<number>();
    bot.getUsdPrice.mockReturnValue(price.promise);
    mocks.readContract.mockResolvedValue(6);
    const value = bot.price(LOAN, 1_000_000n, []);
    expect(bot.getUsdPrice).toHaveBeenCalledOnce();
    expect(mocks.readContract).toHaveBeenCalledOnce();
    price.resolve(2);
    await expect(value).resolves.toBe(2);
  });
});
