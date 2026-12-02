import { FEE_TIERS } from "@morpho-blue-liquidation-bot/config";
import { decodeFunctionData, type Address } from "viem";
import { describe, expect, it } from "vitest";

import { uniswapV3SwapRouter02Abi } from "../../src/abis/uniswapV3.js";
import {
  buildWrappedNativeRouteCandidates,
  encodeSwapRouter02ExactInput,
  encodeUniswapV3Path,
  selectBestPoolQuote,
  selectPreferredRouteQuote,
} from "../../src/uniswapV3/index.js";

const SRC = "0x1111111111111111111111111111111111111111" as Address;
const WETH = "0x4200000000000000000000000000000000000006" as Address;
const DST = "0x2222222222222222222222222222222222222222" as Address;
const POOL_A = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" as Address;
const POOL_B = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" as Address;
const POOL_C = "0xcccccccccccccccccccccccccccccccccccccccc" as Address;

describe("Uniswap V3 amount-aware route selection", () => {
  it("covers the Base 1 bp pool tier", () => {
    expect(FEE_TIERS).toContain(100);
  });

  it("selects actual output rather than a static liquidity proxy", () => {
    expect(
      selectBestPoolQuote([
        { pool: "fee100", amountOut: 101n },
        { pool: "fee500", amountOut: 105n },
        { pool: "fee3000", amountOut: 99n },
      ]),
    ).toEqual({ pool: "fee500", amountOut: 105n });
  });

  it("compares direct and wrapped-native quotes by actual amountOut", () => {
    const direct = { kind: "direct" as const, pool: POOL_A, fee: 500, amountOut: 100n };
    const wrapped = {
      kind: "wrapped-native" as const,
      pools: [POOL_B, POOL_C] as const,
      fees: [3_000, 100] as const,
      intermediate: WETH,
      path: encodeUniswapV3Path([SRC, WETH, DST], [3_000, 100]),
      amountOut: 105n,
    };

    expect(selectBestPoolQuote([direct, wrapped])).toBe(wrapped);
  });

  it("requires a one-basis-point output advantage before paying for the wrapped route", () => {
    const direct = { kind: "direct" as const, pool: POOL_A, fee: 500, amountOut: 10_000n };
    const wrapped = {
      kind: "wrapped-native" as const,
      pools: [POOL_B, POOL_C] as const,
      fees: [3_000, 100] as const,
      intermediate: WETH,
      path: encodeUniswapV3Path([SRC, WETH, DST], [3_000, 100]),
      amountOut: 10_000n,
    };

    expect(selectPreferredRouteQuote([direct, wrapped])).toBe(direct);
    expect(selectPreferredRouteQuote([direct, { ...wrapped, amountOut: 10_001n }])).toEqual({
      ...wrapped,
      amountOut: 10_001n,
    });
  });

  it("still selects a wrapped route when no direct quote succeeds", () => {
    const wrapped = {
      kind: "wrapped-native" as const,
      pools: [POOL_B, POOL_C] as const,
      fees: [3_000, 100] as const,
      intermediate: WETH,
      path: encodeUniswapV3Path([SRC, WETH, DST], [3_000, 100]),
      amountOut: 10_000n,
    };

    expect(selectPreferredRouteQuote([wrapped])).toBe(wrapped);
  });

  it("enumerates every fee combination for the two-hop route", () => {
    const candidates = buildWrappedNativeRouteCandidates(
      SRC,
      WETH,
      DST,
      [
        { pool: POOL_A, fee: 500 },
        { pool: POOL_B, fee: 3_000 },
      ],
      [
        { pool: POOL_B, fee: 100 },
        { pool: POOL_C, fee: 500 },
      ],
    );

    expect(candidates).toHaveLength(4);
    expect(candidates.map(({ fees }) => fees)).toEqual([
      [500, 100],
      [500, 500],
      [3_000, 100],
      [3_000, 500],
    ]);
  });

  it("encodes the canonical two-hop path and a single router exactInput amount", () => {
    const path = encodeUniswapV3Path([SRC, WETH, DST], [3_000, 100]);
    expect(path).toBe(`0x${SRC.slice(2)}000bb8${WETH.slice(2)}000064${DST.slice(2)}`);

    const call = encodeSwapRouter02ExactInput({
      path,
      recipient: DST,
      amountIn: 123n,
      amountOutMinimum: 456n,
    });
    const decoded = decodeFunctionData({ abi: uniswapV3SwapRouter02Abi, data: call });
    expect(decoded.functionName).toBe("exactInput");
    expect(decoded.args[0]).toEqual({
      path,
      recipient: DST,
      amountIn: 123n,
      amountOutMinimum: 456n,
    });
  });

  it("rejects malformed paths instead of guessing", () => {
    expect(() => encodeUniswapV3Path([SRC, DST], [100, 500])).toThrow("exactly one more token");
    expect(() => encodeUniswapV3Path([SRC, DST], [0x1000000])).toThrow("Invalid");
  });
});
