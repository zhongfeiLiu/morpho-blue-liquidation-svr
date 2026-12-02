import { describe, expect, it } from "vitest";

import { getRepaySharesHeadroomCap } from "../../src/bot.js";
import { findMaxSeizedAssets } from "../../src/utils/liquidationSizing.js";

describe("liquidation repayment-share headroom", () => {
  it("caps expected repayment at 98% of the observed borrow shares", () => {
    expect(getRepaySharesHeadroomCap(10_000n)).toBe(9_800n);
    expect(getRepaySharesHeadroomCap(11n)).toBe(10n);
  });

  it("makes the binary search converge to a smaller seizure", () => {
    const shareCap = getRepaySharesHeadroomCap(1_000n);
    const result = findMaxSeizedAssets(1_000n, 10_000n, (seizedAssets) => {
      const repaidShares = seizedAssets * 2n;
      if (repaidShares > shareCap) return undefined;
      return { repaidShares, repaidAssets: seizedAssets * 3n };
    });

    expect(result).toEqual({
      seizedAssets: 490n,
      repaidShares: 980n,
      repaidAssets: 1_470n,
    });
  });

  it("returns undefined when even the minimum seizure exceeds the share cap", () => {
    const shareCap = getRepaySharesHeadroomCap(1n);
    const result = findMaxSeizedAssets(100n, 1_000n, (seizedAssets) => {
      const repaidShares = seizedAssets;
      if (repaidShares > shareCap) return undefined;
      return { repaidShares, repaidAssets: seizedAssets };
    });

    expect(shareCap).toBe(0n);
    expect(result).toBeUndefined();
  });
});
