interface FeeReceipt {
  gasUsed?: unknown;
  effectiveGasPrice?: unknown;
  l1Fee?: unknown;
  operatorFee?: unknown;
  operatorFeeScalar?: unknown;
  operatorFeeConstant?: unknown;
  daFootprintGasScalar?: unknown;
}

function quantity(value: unknown): bigint | undefined {
  if (typeof value === "bigint") return value >= 0n ? value : undefined;
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : undefined;
  }
  if (typeof value !== "string" || !/^(?:0x[0-9a-fA-F]+|[0-9]+)$/.test(value)) {
    return undefined;
  }
  return BigInt(value);
}

/**
 * Receipt accounting only; never replaces the pre-submission profit gate.
 * L1 data fees and operator fees are additional to gasUsed * effectiveGasPrice.
 * Jovian's blobGasUsed is DA footprint, not another fee to add to l1Fee.
 * https://specs.optimism.io/protocol/jovian/exec-engine.html
 */
export function calculateReceiptFees(receipt: FeeReceipt) {
  const gasUsed = quantity(receipt.gasUsed);
  const effectiveGasPrice = quantity(receipt.effectiveGasPrice);
  const l2ExecutionFeeWei =
    gasUsed !== undefined && effectiveGasPrice !== undefined
      ? gasUsed * effectiveGasPrice
      : undefined;
  const l1DataFeeWei = quantity(receipt.l1Fee);
  let operatorFeeWei = quantity(receipt.operatorFee);

  if (operatorFeeWei === undefined) {
    const scalar = quantity(receipt.operatorFeeScalar);
    const constant = quantity(receipt.operatorFeeConstant);
    if (scalar === 0n && constant !== undefined) {
      // Both Isthmus and Jovian have the same flat fee when scalar is zero.
      operatorFeeWei = constant;
    } else if (
      scalar !== undefined &&
      constant !== undefined &&
      gasUsed !== undefined &&
      (quantity(receipt.daFootprintGasScalar) ?? 0n) > 0n
    ) {
      // This receipt field is introduced by Jovian; do not apply the old
      // Isthmus /1e6 formula to a nonzero scalar with an unknown fork.
      operatorFeeWei = gasUsed * scalar * 100n + constant;
    }
  }

  const components = { l2ExecutionFeeWei, l1DataFeeWei, operatorFeeWei };
  const missingComponents = Object.entries(components)
    .filter(([, value]) => value === undefined)
    .map(([key]) => key);
  const knownFeeWei = Object.values(components).reduce<bigint>(
    (sum, value) => sum + (value ?? 0n),
    0n,
  );
  return {
    ...components,
    knownFeeWei,
    missingComponents,
    complete: missingComponents.length === 0,
    totalFeeWei: missingComponents.length === 0 ? knownFeeWei : undefined,
  };
}

export function formatReceiptFees(receipt: FeeReceipt) {
  const fees = calculateReceiptFees(receipt);
  return [
    `feeStatus=${fees.complete ? "complete" : "incomplete"}`,
    `totalFeeWei=${fees.totalFeeWei ?? "unknown"}`,
    `l2ExecutionFeeWei=${fees.l2ExecutionFeeWei ?? "unknown"}`,
    `l1DataFeeWei=${fees.l1DataFeeWei ?? "unknown"}`,
    `operatorFeeWei=${fees.operatorFeeWei ?? "unknown"}`,
    `knownFeeWei=${fees.knownFeeWei}`,
    ...(fees.complete ? [] : [`missingFeeComponents=${fees.missingComponents.join(",")}`]),
  ].join(" ");
}
