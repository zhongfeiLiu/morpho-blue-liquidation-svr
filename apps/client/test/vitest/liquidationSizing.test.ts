import { describe, expect, it } from "vitest";

import {
  findMaxSeizedAssets,
  usdToAssetAmountDown,
  usdToAssetAmountStrictlyAbove,
  usdToAssetAmountUp,
} from "../../src/utils/liquidationSizing.js";

describe("liquidation sizing", () => {
  it("converts a USD cap down and a profit floor up", () => {
    expect(usdToAssetAmountDown(2_500, 1.0001, 6)).toBe(2_499_750_024n);
    expect(usdToAssetAmountUp(3, 1.0001, 6)).toBe(2_999_701n);
  });

  it("keeps the generic ceil converter strict while mapping a zero dynamic threshold to one unit", () => {
    expect(usdToAssetAmountUp(0, 1, 6)).toBeUndefined();
    expect(usdToAssetAmountStrictlyAbove(0, 1, 6)).toBe(1n);
  });

  it("requires exactly one minimum asset unit above an exact gas threshold", () => {
    const gasAssets = 1_000_000n;
    const requiredGrossAssets = usdToAssetAmountStrictlyAbove(1, 1, 6);

    expect(requiredGrossAssets).toBe(gasAssets + 1n);
    expect(gasAssets + 1n >= requiredGrossAssets!).toBe(true);
    expect(gasAssets >= requiredGrossAssets!).toBe(false);
    expect(gasAssets - 1n >= requiredGrossAssets!).toBe(false);
  });

  it("adds one unit after conservative ceil conversion for a fractional threshold", () => {
    expect(usdToAssetAmountStrictlyAbove(0.02, 1, 6)).toBe(20_001n);
    expect(usdToAssetAmountUp(1.0000001, 1, 6)).toBe(1_000_001n);
    expect(usdToAssetAmountStrictlyAbove(1.0000001, 1, 6)).toBe(1_000_002n);
  });

  it("fails closed for invalid strictly-above conversions", () => {
    expect(usdToAssetAmountStrictlyAbove(-1, 1, 6)).toBeUndefined();
    expect(usdToAssetAmountStrictlyAbove(Number.NaN, 1, 6)).toBeUndefined();
    expect(usdToAssetAmountStrictlyAbove(1, 0, 6)).toBeUndefined();
    expect(usdToAssetAmountStrictlyAbove(1, 1, 37)).toBeUndefined();
  });

  it("keeps the full seize when expected repayment is below the cap", () => {
    const result = findMaxSeizedAssets(1_000n, 2_000n, (seizedAssets) => ({
      repaidShares: seizedAssets,
      repaidAssets: seizedAssets,
    }));

    expect(result).toEqual({
      seizedAssets: 1_000n,
      repaidShares: 1_000n,
      repaidAssets: 1_000n,
    });
  });

  it("sizes an oversized liquidation down with bigint precision", () => {
    const result = findMaxSeizedAssets(100_000n, 2_500n, (seizedAssets) => ({
      repaidShares: seizedAssets,
      repaidAssets: seizedAssets,
    }));

    expect(result).toEqual({
      seizedAssets: 2_500n,
      repaidShares: 2_500n,
      repaidAssets: 2_500n,
    });
  });

  it("returns undefined when even one collateral unit cannot be repaid within the cap", () => {
    expect(
      findMaxSeizedAssets(100n, 1n, (seizedAssets) => ({
        repaidShares: seizedAssets,
        repaidAssets: seizedAssets * 2n,
      })),
    ).toBeUndefined();
  });
});
