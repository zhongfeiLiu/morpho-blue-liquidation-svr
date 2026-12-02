import type { AccrualPosition } from "@morpho-org/blue-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";

import { LiquidationBot } from "../../src/bot.js";

function position(user: string): AccrualPosition {
  return { user, seizableCollateral: 100n, collateral: 200n } as AccrualPosition;
}

function makeBot() {
  const bot = Object.create(LiquidationBot.prototype) as LiquidationBot;
  const liquidate = vi.fn().mockResolvedValue(undefined);
  const estimateRepayUsd = vi.fn().mockResolvedValue(10);
  Object.assign(bot, {
    logTag: "[isolation-test]",
    safety: { maxRepayUsd: 100 },
    fetchMarkets: vi.fn().mockResolvedValue(undefined),
    decreaseSeizableCollateral: vi.fn((amount: bigint) => amount),
    estimateRepayUsd,
    liquidate,
  });
  return { bot, liquidate, estimateRepayUsd };
}

describe("position failure isolation", () => {
  afterEach(() => vi.restoreAllMocks());

  it("continues healthy candidates when one ranking price/decimals request fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { bot, liquidate, estimateRepayUsd } = makeBot();
    const broken = position("broken");
    const healthy = position("healthy");
    estimateRepayUsd.mockRejectedValueOnce(new Error("decimals RPC unavailable"));

    await expect(bot.runPositions([broken, healthy], "pending")).resolves.toBeUndefined();

    expect(liquidate).toHaveBeenCalledExactlyOnceWith(healthy, "pending");
  });

  it("continues later candidates when market validation or sizing throws", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { bot, liquidate } = makeBot();
    const broken = position("broken");
    const healthy = position("healthy");
    liquidate.mockRejectedValueOnce(new Error("asset validation RPC unavailable"));

    await expect(bot.runPositions([broken, healthy], "pending")).resolves.toBeUndefined();

    expect(liquidate.mock.calls).toEqual([
      [broken, "pending"],
      [healthy, "pending"],
    ]);
  });

  it("preserves repay-value order and stable ties for successful candidates", async () => {
    const { bot, liquidate, estimateRepayUsd } = makeBot();
    const positions = [position("small"), position("large"), position("tie")];
    estimateRepayUsd.mockResolvedValueOnce(1).mockResolvedValueOnce(50).mockResolvedValueOnce(50);

    await bot.runPositions(positions);

    expect(liquidate.mock.calls.map(([candidate]) => candidate.user)).toEqual([
      "large",
      "tie",
      "small",
    ]);
  });
});
