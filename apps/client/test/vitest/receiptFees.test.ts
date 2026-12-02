import { describe, expect, it } from "vitest";

import { calculateReceiptFees, formatReceiptFees } from "../../src/utils/receiptFees.js";

const l2Receipt = { gasUsed: 100_000n, effectiveGasPrice: 2n };

describe("confirmed Base receipt fee accounting", () => {
  it("adds L2, L1 and an explicit operator fee exactly once", () => {
    expect(calculateReceiptFees({ ...l2Receipt, l1Fee: 30n, operatorFee: 7n })).toMatchObject({
      complete: true,
      l2ExecutionFeeWei: 200_000n,
      l1DataFeeWei: 30n,
      operatorFeeWei: 7n,
      totalFeeWei: 200_037n,
      missingComponents: [],
    });
  });

  it("decodes the raw hexadecimal operator fields preserved by viem", () => {
    expect(
      calculateReceiptFees({
        ...l2Receipt,
        l1Fee: "0x1e",
        operatorFeeScalar: "0x2",
        operatorFeeConstant: "0x7",
        daFootprintGasScalar: "0x190",
      }),
    ).toMatchObject({ complete: true, operatorFeeWei: 20_000_007n, totalFeeWei: 20_200_037n });
  });

  it("does not add Jovian DA footprint as another blob fee", () => {
    const receipt = {
      ...l2Receipt,
      l1Fee: 30n,
      operatorFeeScalar: 0n,
      operatorFeeConstant: 0n,
      daFootprintGasScalar: 400n,
      blobGasUsed: 9_000n,
      blobGasPrice: 3n,
    };
    expect(calculateReceiptFees(receipt).totalFeeWei).toBe(200_030n);
  });

  it("does not silently replace missing L1 and operator fee fields with zero", () => {
    expect(calculateReceiptFees(l2Receipt)).toMatchObject({
      complete: false,
      knownFeeWei: 200_000n,
      totalFeeWei: undefined,
      missingComponents: ["l1DataFeeWei", "operatorFeeWei"],
    });
    expect(formatReceiptFees(l2Receipt)).toContain("feeStatus=incomplete totalFeeWei=unknown");
  });

  it("keeps an incomplete operator parameter pair unknown", () => {
    expect(calculateReceiptFees({ ...l2Receipt, l1Fee: 30n, operatorFeeScalar: 0n })).toMatchObject(
      { operatorFeeWei: undefined, totalFeeWei: undefined },
    );
  });

  it("does not guess the fork-specific multiplier for a nonzero scalar", () => {
    expect(
      calculateReceiptFees({
        ...l2Receipt,
        l1Fee: 30n,
        operatorFeeScalar: 2n,
        operatorFeeConstant: 7n,
      }),
    ).toMatchObject({ complete: false, operatorFeeWei: undefined });
  });

  it("reports explicitly supplied zero fees as complete", () => {
    expect(
      calculateReceiptFees({
        ...l2Receipt,
        l1Fee: 0n,
        operatorFeeScalar: 0,
        operatorFeeConstant: "0x0",
      }),
    ).toMatchObject({ complete: true, totalFeeWei: 200_000n });
  });

  it.each([null, "", "0x", "-1", -1n, Number.MAX_SAFE_INTEGER + 1])(
    "does not treat malformed or missing fee %s as zero",
    (l1Fee) => {
      expect(calculateReceiptFees({ ...l2Receipt, l1Fee, operatorFee: 0n })).toMatchObject({
        complete: false,
        l1DataFeeWei: undefined,
        totalFeeWei: undefined,
      });
    },
  );
});
