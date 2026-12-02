export interface CompetitiveFeeSelection {
  maxPriorityFeePerGas: bigint;
  maxFeePerGas: bigint;
}

export function selectCompetitiveFees(
  suggestedPriorityFeePerGas: bigint,
  suggestedMaxFeePerGas: bigint,
  multiplier: number,
  minimumPriorityFeePerGas: bigint,
  maximumPriorityFeePerGas: bigint,
): CompetitiveFeeSelection {
  if (!Number.isFinite(multiplier) || multiplier < 1) {
    throw new Error("priority fee multiplier must be finite and at least 1");
  }
  if (minimumPriorityFeePerGas < 0n || maximumPriorityFeePerGas < minimumPriorityFeePerGas) {
    throw new Error("invalid priority fee bounds");
  }

  const multiplierScale = 10_000n;
  const scaledMultiplier = BigInt(Math.ceil(multiplier * Number(multiplierScale)));
  const multiplied =
    (suggestedPriorityFeePerGas * scaledMultiplier + multiplierScale - 1n) / multiplierScale;
  const maxPriorityFeePerGas =
    multiplied < minimumPriorityFeePerGas
      ? minimumPriorityFeePerGas
      : multiplied > maximumPriorityFeePerGas
        ? maximumPriorityFeePerGas
        : multiplied;
  const baseFeeHeadroom =
    suggestedMaxFeePerGas > suggestedPriorityFeePerGas
      ? suggestedMaxFeePerGas - suggestedPriorityFeePerGas
      : 0n;

  return {
    maxPriorityFeePerGas,
    maxFeePerGas: baseFeeHeadroom + maxPriorityFeePerGas,
  };
}
