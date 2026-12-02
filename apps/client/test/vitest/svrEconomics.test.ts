import { describe, it, expect } from "vitest";

import {
  accruedBorrowAssets,
  bidBudget,
  ceilDiv,
  liquidationSize,
} from "../../src/svr/economics.js";

import { cfg } from "./svrFixtures.js";
const W = 10n ** 18n,
  P = 10n ** 36n;
describe("SVR Morpho sizing and bid cost budget", () => {
  it("rounds debt up", () => {
    expect(ceilDiv(10n, 3n)).toBe(4n);
    expect(() => ceilDiv(1n, 0n)).toThrow();
  });
  it("returns healthy without bidding", () => {
    expect(
      liquidationSize(
        { borrowShares: 1000000n, collateral: 100n },
        { totalBorrowAssets: 100n, totalBorrowShares: 1000000n },
        P,
        W / 2n,
        100n,
      ),
    ).toBeDefined();
    expect(
      liquidationSize(
        { borrowShares: 1000000n, collateral: 200n },
        { totalBorrowAssets: 100n, totalBorrowShares: 1000000n },
        P,
        W / 2n,
        100n,
      ),
    ).toBeUndefined();
  });
  it("new lower oracle report reveals otherwise healthy position", () => {
    const pos = { borrowShares: 900000000n, collateral: 1000n },
      market = { totalBorrowAssets: 1000n, totalBorrowShares: 1000000000n };
    expect(liquidationSize(pos, market, 2n * P, (625n * W) / 1000n, 500n)).toBeUndefined();
    const r = liquidationSize(pos, market, P, (625n * W) / 1000n, 500n)!;
    expect(r.maxRepaidAssets).toBe(500n);
    expect(r.seizedAssets).toBeLessThanOrEqual(pos.collateral);
  });
  it("applies protocol maximum 1.15 LIF", () => {
    const r = liquidationSize(
      { borrowShares: 1000000000n, collateral: 10000n },
      { totalBorrowAssets: 1000n, totalBorrowShares: 1000000000n },
      P,
      W / 100n,
      1000n,
    )!;
    expect(r.seizedAssets).toBe(1138n);
  });
  it("accrues Taylor interest without float", () => {
    expect(accruedBorrowAssets(1000000n, 10n ** 12n, 1000n)).toBe(1001000n);
    expect(() => accruedBorrowAssets(1n, 1n, -1n)).toThrow();
  });
  it("caps native bid and includes user gas", () => {
    const c = cfg();
    c.maxBidWei = 100000000000000n;
    const b = bidBudget(10n ** 18n, 1000000n, 200000n, c);
    expect(b.bid).toBe(c.maxBidWei);
    expect(b.gasReserve).toBe(
      (c.solverGas + 200000n + c.gasOverhead) * 1000000n * 2n + c.extraGasReserveWei,
    );
    expect(b.minNet).toBeGreaterThanOrEqual(c.minNetProfitWei);
  });
  it("clips a profitable bid to the combined auction risk instead of skipping it", () => {
    const c = cfg();
    const b = bidBudget(10n ** 18n, 1000000n, 200000n, c);
    expect(c.maxBidWei).toBeGreaterThan(c.maxAuctionRiskWei);
    expect(b.bid).toBe(c.maxAuctionRiskWei - b.gasReserve);
    expect(b.bid + b.gasReserve).toBe(c.maxAuctionRiskWei);
    expect(b.minNet).toBeGreaterThanOrEqual(c.minNetProfitWei);
  });
  it("preserves the lower profit-share bid when both hard caps have space", () => {
    const c = cfg();
    const nativeOut = 300000000000000n;
    const b = bidBudget(nativeOut, 1000000n, 200000n, c);
    expect(b.bid).toBe(((nativeOut - b.gasReserve - c.minNetProfitWei) * c.bidBps) / 10000n);
    expect(b.bid + b.gasReserve).toBeLessThan(c.maxAuctionRiskWei);
  });
  it("allows exactly one wei of bid space without exceeding auction risk", () => {
    const c = cfg();
    const { gasReserve } = bidBudget(10n ** 18n, 1000000n, 200000n, c);
    c.maxAuctionRiskWei = gasReserve + 1n;
    const b = bidBudget(10n ** 18n, 1000000n, 200000n, c);
    expect(b.bid).toBe(1n);
    expect(b.bid + b.gasReserve).toBe(c.maxAuctionRiskWei);
    expect(b.minNet).toBeGreaterThanOrEqual(c.minNetProfitWei);
  });
  it.each([0n, -1n])("rejects gas leaving %s wei of bid space", (space) => {
    const c = cfg();
    const { gasReserve } = bidBudget(10n ** 18n, 1000000n, 200000n, c);
    c.maxAuctionRiskWei = gasReserve + space;
    expect(() => bidBudget(10n ** 18n, 1000000n, 200000n, c)).toThrow(
      "per-auction-risk-no-bid-space",
    );
  });
  it("rejects a missing auction risk cap in a programmatic config", () => {
    const c = cfg();
    Reflect.deleteProperty(c, "maxAuctionRiskWei");
    expect(() => bidBudget(10n ** 18n, 1000000n, 200000n, c)).toThrow(
      "per-auction-risk-no-bid-space",
    );
  });
  it("allows explicitly budgeted gas loss while keeping bid within newly earned proceeds", () => {
    const c = cfg();
    c.trial = { id: "gas-loss-test", totalRiskWei: c.maxAuctionRiskWei, allowGasLoss: true };
    const { gasReserve } = bidBudget(10n ** 18n, 1000000n, 200000n, c);
    c.minNetProfitWei = 1n;
    const nativeOut = gasReserve / 2n;
    const b = bidBudget(nativeOut, 1000000n, 200000n, c);
    expect(b.minNet).toBeLessThan(0n);
    expect(nativeOut - b.bid).toBeGreaterThanOrEqual(c.minNetProfitWei);
    expect(b.bid + b.gasReserve).toBeLessThanOrEqual(c.maxAuctionRiskWei);
    c.trial.allowGasLoss = false;
    expect(() => bidBudget(nativeOut, 1000000n, 200000n, c)).toThrow("nonprofitable");
  });
  it("never permits a trial bid to consume old inventory or its positive profit floor", () => {
    const c = cfg();
    c.trial = { id: "gas-loss-test", totalRiskWei: c.maxAuctionRiskWei, allowGasLoss: true };
    for (const nativeOut of [0n, c.minNetProfitWei - 1n, c.minNetProfitWei])
      expect(() => bidBudget(nativeOut, 1000000n, 200000n, c)).toThrow("nonprofitable");
    c.maxAuctionRiskWei = 1n;
    expect(() => bidBudget(10n ** 18n, 1000000n, 200000n, c)).toThrow(
      "per-auction-risk-no-bid-space",
    );
  });
  it("rejects unprofitable opportunities", () => {
    expect(() => bidBudget(1n, 1000000n, 1n, cfg())).toThrow("nonprofitable");
  });
  it("rejects oracle gas envelopes that exceed reserve cap", () => {
    expect(() => bidBudget(10n ** 18n, 10n ** 12n, 1n, cfg())).toThrow("gas-reserve-cap");
  });
  it("covers rounding, caps and health over 500 deterministic cases", () => {
    for (let i = 1n; i <= 500n; i++) {
      const pos = { borrowShares: i * 1000000n, collateral: i * 2n };
      const market = { totalBorrowAssets: 1000n, totalBorrowShares: 1000000000n };
      const r = liquidationSize(pos, market, P / 2n, (625n * W) / 1000n, 250n);
      if (r) {
        expect(r.maxRepaidAssets).toBeLessThanOrEqual(250n);
        expect(r.maxRepaidAssets).toBeLessThanOrEqual(r.debt);
        expect(r.seizedAssets).toBeLessThanOrEqual(pos.collateral);
        expect(r.debt).toBeGreaterThan(r.maxBorrow);
      }
    }
  });
});
