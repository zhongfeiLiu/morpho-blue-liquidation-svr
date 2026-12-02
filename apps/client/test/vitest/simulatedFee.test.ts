import { describe, expect, it } from "vitest";

import { calculateSimulatedExecutionFee } from "../../src/utils/simulatedFee.js";

describe("pending simulation fee calculation", () => {
  it("adds the explicit oracle operator fee to the L1 and maximum L2 fees", () => {
    expect(calculateSimulatedExecutionFee(100_000n, 2n, 30n, 50_007n)).toBe(250_037n);
  });

  it("does not rescale a nonzero Jovian operator fee with the old formula", () => {
    const jovianFee = 100_000n * 500_000n * 100n + 7n;
    expect(calculateSimulatedExecutionFee(100_000n, 2n, 30n, jovianFee)).toBe(5_000_000_200_037n);
  });

  it("accepts a confirmed zero operator fee", () => {
    expect(calculateSimulatedExecutionFee(100_000n, 2n, 30n, 0n)).toBe(200_030n);
  });

  it.each([0, 1, 2, 3])("rejects a negative fee input at index %i", (index) => {
    const fees: [bigint, bigint, bigint, bigint] = [100n, 2n, 30n, 1n];
    fees[index] = -1n;
    expect(() => calculateSimulatedExecutionFee(...fees)).toThrow("non-negative");
  });

  it.each([undefined, null, 0, "0"])("rejects an unverified operator fee %s", (operatorFee) => {
    expect(() =>
      calculateSimulatedExecutionFee(100n, 2n, 30n, operatorFee as unknown as bigint),
    ).toThrow("non-negative bigints");
  });
});
