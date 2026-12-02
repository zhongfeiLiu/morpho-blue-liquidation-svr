import type { LiquidityVenue } from "@morpho-blue-liquidation-bot/liquidity-venues";
import type { IMarketParams } from "@morpho-org/blue-sdk";
import { executorAbi } from "executooor-viem";
import { decodeFunctionData, type Address } from "viem";
import { afterEach, describe, expect, it, vi } from "vitest";

import { LiquidationBot } from "../../src/bot.js";
import { LiquidationEncoder } from "../../src/utils/LiquidationEncoder.js";

const LOAN = "0x1111111111111111111111111111111111111111" as Address;
const COLLATERAL = "0x2222222222222222222222222222222222222222" as Address;
const INTERMEDIATE = "0x3333333333333333333333333333333333333333" as Address;
const BAD_ROUTER = "0x4444444444444444444444444444444444444444" as Address;
const GOOD_ROUTER = "0x5555555555555555555555555555555555555555" as Address;
const EXECUTOR = "0x6666666666666666666666666666666666666666" as Address;

interface ConversionTarget {
  convertCollateralToLoan(
    params: IMarketParams,
    amount: bigint,
    encoder: LiquidationEncoder,
  ): Promise<boolean>;
}

function botWith(venues: LiquidityVenue[]) {
  const bot = Object.create(LiquidationBot.prototype) as ConversionTarget;
  Object.assign(bot, { logTag: "[rollback-test]", liquidityVenues: venues });
  return bot;
}

describe("conversion rollback", () => {
  afterEach(() => vi.restoreAllMocks());

  it("discards failed route calls and input mutations while preserving earlier wrapper calls", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const encoder = new LiquidationEncoder(EXECUTOR, {} as never);
    const fallback = vi.fn((_encoder, conversion) => {
      _encoder.pushCall(GOOD_ROUTER, 0n, "0x1234");
      return { ...conversion, src: conversion.dst, srcAmount: 0n };
    });
    const bot = botWith([
      {
        supportsRoute: () => true,
        convert: (_encoder, conversion) => {
          _encoder.pushCall(COLLATERAL, 3n, "0xabcd");
          return { ...conversion, src: INTERMEDIATE, srcAmount: 90n };
        },
      },
      {
        supportsRoute: () => true,
        convert: (_encoder, conversion) => {
          // Pendle encodes approve/swap before parsing amountOut. A bad API
          // amount must not leave those calls in the next venue's transaction.
          _encoder.erc20Approve(INTERMEDIATE, BAD_ROUTER, 90n);
          _encoder.pushCall(BAD_ROUTER, 5n, "0xdead");
          conversion.src = BAD_ROUTER;
          return { ...conversion, srcAmount: BigInt("malformed amountOut") };
        },
      },
      { supportsRoute: () => true, convert: fallback },
    ]);

    expect(
      await bot.convertCollateralToLoan(
        { collateralToken: COLLATERAL, loanToken: LOAN } as IMarketParams,
        100n,
        encoder,
      ),
    ).toBe(true);

    expect(fallback.mock.calls[0]?.[1]).toEqual({ src: INTERMEDIATE, dst: LOAN, srcAmount: 90n });
    expect((encoder as unknown as { totalValue: bigint }).totalValue).toBe(3n);
    const targets = encoder
      .flush()
      .map((data) => decodeFunctionData({ abi: executorAbi, data }).args[0]);
    expect(targets).toEqual([COLLATERAL, GOOD_ROUTER]);
  });

  it("does not require a swap when collateral already equals the loan token", async () => {
    const encoder = new LiquidationEncoder(EXECUTOR, {} as never);
    expect(
      await botWith([]).convertCollateralToLoan(
        { collateralToken: LOAN, loanToken: LOAN } as IMarketParams,
        100n,
        encoder,
      ),
    ).toBe(true);
    expect(encoder.flush()).toEqual([]);
  });
});
