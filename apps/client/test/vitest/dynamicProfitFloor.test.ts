import { describe, expect, it } from "vitest";

import { dynamicGrossProfitFloorUsd } from "../../src/utils/dynamicProfitFloor.js";

describe("dynamic atomic profit floor", () => {
  it("uses the simulated fee instead of the configured maximum gas budget", () => {
    const historicalGrossUsd = 1.493129;
    const floor = dynamicGrossProfitFloorUsd(1, 0.02);

    expect(floor).toBe(1.02);
    expect(floor).toBeLessThan(historicalGrossUsd);
    expect(1 + 2).toBeGreaterThan(historicalGrossUsd);
  });

  it("allows a zero configured margin so the asset-unit floor can require strict positivity", () => {
    expect(dynamicGrossProfitFloorUsd(0, 0.02)).toBe(0.02);
  });

  it("rejects invalid inputs", () => {
    expect(dynamicGrossProfitFloorUsd(1, Number.NaN)).toBeUndefined();
    expect(dynamicGrossProfitFloorUsd(-1, 0.1)).toBeUndefined();
  });
});
