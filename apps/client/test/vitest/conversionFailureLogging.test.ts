import { MarketUtils } from "@morpho-org/blue-sdk";
import type { Address } from "viem";
import { afterEach, describe, expect, it, vi } from "vitest";

const encoderMocks = vi.hoisted(() => ({
  erc20Skim: vi.fn(),
}));

vi.mock("../../src/utils/LiquidationEncoder.js", () => ({
  LiquidationEncoder: class {
    erc20Skim(...args: unknown[]) {
      encoderMocks.erc20Skim(...args);
    }
  },
}));

import { LiquidationBot } from "../../src/bot.js";

const LOAN = "0x1111111111111111111111111111111111111111" as Address;
const COLLATERAL = "0x2222222222222222222222222222222222222222" as Address;
const ORACLE = "0x3333333333333333333333333333333333333333" as Address;
const IRM = "0x4444444444444444444444444444444444444444" as Address;
const BORROWER = "0x5555555555555555555555555555555555555555" as Address;
const EXECUTOR = "0x6666666666666666666666666666666666666666" as Address;
const TREASURY = "0x7777777777777777777777777777777777777777" as Address;

interface LiquidateTarget {
  liquidate(position: unknown): Promise<void>;
}

describe("collateral conversion failure logging", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    encoderMocks.erc20Skim.mockReset();
  });

  it("logs the skipped borrower and market before returning", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const marketParams = {
      loanToken: LOAN,
      collateralToken: COLLATERAL,
      oracle: ORACLE,
      irm: IRM,
      lltv: 860_000_000_000_000_000n,
    };
    const logSkip = vi.fn();
    const convertCollateralToLoan = vi.fn().mockResolvedValue(false);
    const bot: LiquidateTarget & Record<string, unknown> = Object.create(LiquidationBot.prototype);
    Object.assign(bot, {
      logTag: "[conversion-test]",
      client: {},
      executorAddress: EXECUTOR,
      treasuryAddress: TREASURY,
      validateMarket: vi.fn().mockResolvedValue(true),
      checkCooldown: vi.fn().mockReturnValue(true),
      decreaseSeizableCollateral: vi.fn().mockReturnValue(99n),
      planLiquidation: vi.fn().mockResolvedValue({
        seizedAssets: 99n,
        expectedRepaidAssets: 90n,
        hardRepayCapAssets: 100n,
        minNetProfitAssets: 1n,
        estimatedRepayUsd: 90,
        partial: true,
      }),
      convertCollateralToLoan,
      logSkip,
    });

    await bot.liquidate({
      user: BORROWER,
      market: { params: marketParams },
      seizableCollateral: 100n,
      collateral: 200n,
    });

    expect(encoderMocks.erc20Skim).toHaveBeenCalledWith(LOAN, TREASURY);
    expect(convertCollateralToLoan).toHaveBeenCalledTimes(1);
    expect(logSkip).toHaveBeenCalledWith(
      BORROWER,
      MarketUtils.getMarketId(marketParams),
      "no liquidity venue could convert collateral to loan token",
    );
  });
});
