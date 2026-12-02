import { afterEach, expect, it, vi } from "vitest";

import { LiquidationBot } from "../../src/bot.js";
import { GasFundingGuard } from "../../src/utils/gasFunding.js";

afterEach(() => vi.useRealTimers());

it("standard idle scans refresh funding at most once per 30 seconds and recover", async () => {
  vi.useFakeTimers();
  const read = vi.fn().mockResolvedValue(5n);
  const guard = new GasFundingGuard(read);
  await guard.check(10n);
  const bot = Object.assign(
    Object.create(LiquidationBot.prototype) as Pick<LiquidationBot, "run" | "gasFundingStatus">,
    {
      safety: { liveTrading: true },
      nativeGasFunding: guard,
      client: {},
      coveredMarkets: [],
      fetchMarkets: vi.fn(),
      runPositions: vi.fn(),
      dataProvider: {
        fetchLiquidatablePositions: vi
          .fn()
          .mockResolvedValue({ liquidatablePositions: [], preLiquidatablePositions: [] }),
      },
    },
  );
  await bot.run();
  expect(read).toHaveBeenCalledTimes(1);
  read.mockResolvedValue(100n);
  await vi.advanceTimersByTimeAsync(30_000);
  await bot.run();
  expect(read).toHaveBeenCalledTimes(2);
  expect(bot.gasFundingStatus()).toMatchObject({ ready: true, state: "sufficient" });
  await vi.advanceTimersByTimeAsync(121_000);
  expect(bot.gasFundingStatus().ready).toBe(false);
  await bot.run();
  expect(bot.gasFundingStatus().ready).toBe(true);
});
