import {
  getMarketMaxRepayUsd,
  runtimeSafetyConfig,
  type SafetyLimits,
} from "@morpho-blue-liquidation-bot/config";
import { MarketUtils, type AccrualPosition } from "@morpho-org/blue-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LiquidationBot } from "../../src/bot.js";

const params = {
  loanToken: "0x1111111111111111111111111111111111111111",
  collateralToken: "0x2222222222222222222222222222222222222222",
  oracle: "0x3333333333333333333333333333333333333333",
  irm: "0x4444444444444444444444444444444444444444",
  lltv: 625000000000000000n,
} as const;
const ID = MarketUtils.getMarketId(params);
const OTHER: `0x${string}` = `0x${"ab".repeat(32)}`;
const safety = (caps?: SafetyLimits["marketMaxRepayUsd"]): SafetyLimits => ({
  liveTrading: false,
  maxRepayUsd: 2500,
  minNetProfitUsd: 0,
  maxGasUsd: 2,
  allowedAssets: [params.loanToken, params.collateralToken],
  marketMaxRepayUsd: caps,
});

describe("stricter per-market repayment limits", () => {
  beforeEach(() => {
    vi.stubEnv("MARKET_IDS_8453", `${ID},${OTHER}`);
    vi.stubEnv("ALLOWED_ASSETS_8453", `${params.loanToken},${params.collateralToken}`);
    vi.stubEnv("LIVE_TRADING", "false");
    vi.stubEnv("MAX_REPAY_USD", "2500");
    vi.stubEnv("MIN_NET_PROFIT_USD", "0");
    vi.stubEnv("MAX_GAS_USD", "2");
    vi.stubEnv("MARKET_MAX_REPAY_USD_8453", "");
  });
  afterEach(() => vi.unstubAllEnvs());

  it("preserves existing global limits when absent", () => {
    const config = runtimeSafetyConfig(8453);
    expect(config.marketMaxRepayUsd).toBeUndefined();
    expect(getMarketMaxRepayUsd(config, ID)).toBe(2500);
  });

  it("normalizes allowlisted keys and only tightens selected markets", () => {
    const uppercase = `0x${ID.slice(2).toUpperCase()}`;
    vi.stubEnv("MARKET_MAX_REPAY_USD_8453", JSON.stringify({ [uppercase]: 10 }));
    const config = runtimeSafetyConfig(8453);
    expect(config.marketMaxRepayUsd).toEqual({ [ID]: 10 });
    expect(getMarketMaxRepayUsd(config, ID)).toBe(10);
    expect(getMarketMaxRepayUsd(config, OTHER)).toBe(2500);
    expect(config.maxGasUsd).toBe(2);
    expect(config.minNetProfitUsd).toBe(0);
    expect(config.liveTrading).toBe(false);
  });

  it.each([
    "null",
    "[]",
    "false",
    "bad JSON",
    JSON.stringify({ [ID]: "10" }),
    JSON.stringify({ [ID]: 0 }),
    JSON.stringify({ [ID]: -1 }),
    JSON.stringify({ [ID]: 2501 }),
    JSON.stringify({ [`0x${"ee".repeat(32)}`]: 10 }),
    `{ "${ID}": 1e999 }`,
    JSON.stringify({ [ID]: 10, [`0x${ID.slice(2).toUpperCase()}`]: 11 }),
  ])("rejects invalid or permission-expanding cap config %s", (raw) => {
    vi.stubEnv("MARKET_MAX_REPAY_USD_8453", raw);
    expect(() => runtimeSafetyConfig(8453)).toThrow("MARKET_MAX_REPAY_USD_8453");
  });

  it("never exceeds the global cap for programmatic input and fails closed on invalid caps", () => {
    expect(getMarketMaxRepayUsd(safety({ [ID]: 9999 }), ID)).toBe(2500);
    expect(getMarketMaxRepayUsd(safety({ [ID]: Number.NaN }), ID)).toBe(0);
    expect(getMarketMaxRepayUsd(safety({ [ID]: 0 }), ID)).toBe(0);
  });

  it("applies the tighter cap to actual sizing and the hard on-chain repayment allowance", async () => {
    const bot = Object.create(LiquidationBot.prototype);
    Object.assign(bot, {
      safety: safety({ [ID]: 10 }),
      pricers: [{}],
      getUsdPrice: vi.fn().mockResolvedValue(1),
      getDecimals: vi.fn().mockResolvedValue(6),
    });
    const position = {
      borrowShares: 100_000_000n,
      market: {
        params,
        getLiquidationRepaidShares: (amount: bigint) => amount,
        toBorrowAssets: (shares: bigint) => shares,
      },
    } as unknown as AccrualPosition;
    const plan = await bot.planLiquidation(position, 90_000_000n);
    expect(plan.hardRepayCapAssets).toBe(10_000_000n);
    expect(plan.expectedRepaidAssets).toBeLessThanOrEqual(9_900_000n);
    expect(plan.partial).toBe(true);
    expect(plan.minNetProfitAssets).toBe(1n);

    bot.safety = safety();
    const original = await bot.planLiquidation(position, 90_000_000n);
    expect(original.hardRepayCapAssets).toBe(2_500_000_000n);
    expect(original.seizedAssets).toBe(90_000_000n);
  });
});
