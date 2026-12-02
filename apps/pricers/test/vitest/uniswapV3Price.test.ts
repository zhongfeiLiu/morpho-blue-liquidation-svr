import { describe, expect, test } from "vitest";

import { sqrtPriceX96ToPrice } from "../../src/uniswapV3/index.js";

describe("Uniswap V3 sqrt price conversion", () => {
  const wethUsdcSqrtPriceX96 = 3_898_106_111_295_580_425_682_944n;

  test("preserves a real WETH/USDC sub-unit raw pool price", () => {
    const price = sqrtPriceX96ToPrice(wethUsdcSqrtPriceX96, 18, 6);

    expect(price).toBeGreaterThan(2_000);
    expect(price).toBeLessThan(3_000);
  });

  test("returns the reciprocal when the priced asset is token1", () => {
    const forward = sqrtPriceX96ToPrice(wethUsdcSqrtPriceX96, 18, 6);
    const reverse = sqrtPriceX96ToPrice(wethUsdcSqrtPriceX96, 18, 6, true);

    expect(forward).toBeDefined();
    expect(reverse).toBeCloseTo(1 / forward!, 16);
  });

  test("rejects a zero sqrt price", () => {
    expect(sqrtPriceX96ToPrice(0n, 18, 6)).toBeUndefined();
  });

  test("converts equal-decimal token pairs", () => {
    expect(sqrtPriceX96ToPrice(2n ** 96n * 2n, 18, 18)).toBe(4);
  });

  test.each([
    [-1, 18],
    [37, 18],
    [18, -1],
    [18, 37],
    [18.5, 18],
    [18, 6.5],
  ])("rejects invalid decimal values (%s, %s)", (token0Decimals, token1Decimals) => {
    expect(sqrtPriceX96ToPrice(2n ** 96n, token0Decimals, token1Decimals)).toBeUndefined();
  });
});
