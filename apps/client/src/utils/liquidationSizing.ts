const USD_FIXED_SCALE = 100_000_000;

function scaledInteger(value: number, rounding: "Down" | "Up") {
  if (!Number.isFinite(value) || value <= 0) return undefined;

  const scaled =
    rounding === "Down" ? Math.floor(value * USD_FIXED_SCALE) : Math.ceil(value * USD_FIXED_SCALE);
  if (!Number.isSafeInteger(scaled) || scaled <= 0) return undefined;

  return BigInt(scaled);
}

function assetScale(decimals: number) {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36) return undefined;
  return 10n ** BigInt(decimals);
}

function divUp(numerator: bigint, denominator: bigint) {
  return (numerator + denominator - 1n) / denominator;
}

/**
 * Converts a USD limit to token units while rounding the result down.
 * The USD amount is rounded down and the token price up, so the returned
 * allowance cannot be enlarged by fixed-point conversion.
 */
export function usdToAssetAmountDown(usd: number, priceUsd: number, decimals: number) {
  const usdScaled = scaledInteger(usd, "Down");
  const priceScaled = scaledInteger(priceUsd, "Up");
  const scale = assetScale(decimals);
  if (usdScaled === undefined || priceScaled === undefined || scale === undefined) return undefined;

  return (usdScaled * scale) / priceScaled;
}

/**
 * Converts a required USD amount to token units while rounding the result up.
 * This is used for an atomic minimum-gross-profit transfer after liquidation.
 */
export function usdToAssetAmountUp(usd: number, priceUsd: number, decimals: number) {
  const usdScaled = scaledInteger(usd, "Up");
  const priceScaled = scaledInteger(priceUsd, "Down");
  const scale = assetScale(decimals);
  if (usdScaled === undefined || priceScaled === undefined || scale === undefined) return undefined;

  return divUp(usdScaled * scale, priceScaled);
}

/**
 * Converts a USD threshold to the smallest token amount that is strictly
 * greater than it. The USD side is rounded up and the price side down first,
 * so this remains conservative while still allowing exactly one token unit
 * above an exactly representable fee threshold.
 */
export function usdToAssetAmountStrictlyAbove(usd: number, priceUsd: number, decimals: number) {
  if (!Number.isFinite(usd) || usd < 0) return undefined;

  const usdScaled = usd === 0 ? 0n : scaledInteger(usd, "Up");
  const priceScaled = scaledInteger(priceUsd, "Down");
  const scale = assetScale(decimals);
  if (usdScaled === undefined || priceScaled === undefined || scale === undefined) return undefined;

  return divUp(usdScaled * scale, priceScaled) + 1n;
}

export interface LiquidationSizingQuote {
  repaidShares: bigint;
  repaidAssets: bigint;
}

/**
 * Finds the largest collateral amount whose expected repayment is within the
 * configured native loan-token cap. Morpho's repayment function is monotonic,
 * so bigint binary search avoids floating-point sizing and rounding overflow.
 */
export function findMaxSeizedAssets(
  maxSeizedAssets: bigint,
  maxExpectedRepayAssets: bigint,
  quote: (seizedAssets: bigint) => LiquidationSizingQuote | undefined,
) {
  if (maxSeizedAssets <= 0n || maxExpectedRepayAssets <= 0n) return undefined;

  let low = 0n;
  let high = maxSeizedAssets;

  while (low < high) {
    const middle = (low + high + 1n) / 2n;
    const candidate = quote(middle);
    if (
      candidate !== undefined &&
      candidate.repaidShares > 0n &&
      candidate.repaidAssets > 0n &&
      candidate.repaidAssets <= maxExpectedRepayAssets
    ) {
      low = middle;
    } else {
      high = middle - 1n;
    }
  }

  if (low === 0n) return undefined;
  const selected = quote(low);
  if (
    selected === undefined ||
    selected.repaidShares <= 0n ||
    selected.repaidAssets <= 0n ||
    selected.repaidAssets > maxExpectedRepayAssets
  ) {
    return undefined;
  }

  return {
    seizedAssets: low,
    ...selected,
  };
}
