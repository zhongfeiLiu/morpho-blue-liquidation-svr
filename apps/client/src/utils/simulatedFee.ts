/** Operator fee must come from the chain oracle, not a hard-coded fork formula. */
export function calculateSimulatedExecutionFee(
  gasLimit: bigint,
  maxFeePerGas: bigint,
  l1Fee: bigint,
  operatorFee: bigint,
) {
  for (const value of [gasLimit, maxFeePerGas, l1Fee, operatorFee]) {
    if (typeof value !== "bigint" || value < 0n) {
      throw new Error("fee inputs must be non-negative bigints");
    }
  }
  return l1Fee + operatorFee + gasLimit * maxFeePerGas;
}
