import {
  chainConfigs,
  uniswapV3QuoterV2Addresses,
  uniswapV3SwapRouter02Addresses,
} from "@morpho-blue-liquidation-bot/config";
import type { ExecutorEncoder } from "executooor-viem";
import { decodeFunctionData, encodeFunctionResult, getAddress, type Address, type Hex } from "viem";
import { readContract, simulateBlocks } from "viem/actions";
import { base, unichain } from "viem/chains";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  uniswapV3PoolAbi,
  uniswapV3QuoterV2Abi,
  uniswapV3SwapRouter02Abi,
} from "../../src/abis/uniswapV3.js";
import { encodeUniswapV3Path, UniswapV3Venue } from "../../src/uniswapV3/index.js";

vi.mock("viem/actions", () => ({ readContract: vi.fn(), simulateBlocks: vi.fn() }));

const SRC = "0x1111111111111111111111111111111111111111" as Address;
const DST = "0x2222222222222222222222222222222222222222" as Address;
const POOL = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" as Address;
const SECOND_POOL = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" as Address;
const EXECUTOR = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee" as Address;
const MULTICALL = "0xcccccccccccccccccccccccccccccccccccccccc" as Address;
const TEST_QUOTER = "0xdddddddddddddddddddddddddddddddddddddddd" as Address;
const FEE = 3_000;

interface VenueInternals {
  pools: Record<Address, Record<Address, Address[]>>;
  poolFees: Map<string, number>;
  selectedRoutes: Map<unknown, unknown>;
}

function seedDirectPool(venue: UniswapV3Venue) {
  const internals = venue as unknown as VenueInternals;
  internals.pools = { [SRC]: { [DST]: [POOL] } } as VenueInternals["pools"];
  internals.poolFees = new Map([[POOL.toLowerCase(), FEE]]);
  return internals;
}

function fakeEncoder(chainId: number) {
  const erc20Approve = vi.fn();
  const pushCall = vi.fn();
  const encoder = {
    address: EXECUTOR,
    client: {
      chain: {
        id: chainId,
        contracts: { multicall3: { address: MULTICALL } },
      },
    },
    erc20Approve,
    pushCall,
  } as unknown as ExecutorEncoder;

  return { encoder, erc20Approve, pushCall };
}

function successfulSingleQuote(amountOut: bigint) {
  return [
    {
      success: true,
      returnData: encodeFunctionResult({
        abi: uniswapV3QuoterV2Abi,
        functionName: "quoteExactInputSingle",
        result: [amountOut, 0n, 0, 0n],
      }),
    },
  ] as const;
}

function successfulPathQuote(amountOut: bigint) {
  return [
    {
      success: true,
      returnData: encodeFunctionResult({
        abi: uniswapV3QuoterV2Abi,
        functionName: "quoteExactInput",
        result: [amountOut, [0n, 0n], [0, 0], 0n],
      }),
    },
  ] as const;
}

function simulatedQuotes(quotes: readonly { success: boolean; returnData: Hex }[]) {
  return [
    {
      calls: quotes.map((quote) => ({
        status: quote.success ? "success" : "failure",
        data: quote.returnData,
        gasUsed: 150_000n,
      })),
    },
  ];
}

describe("Uniswap V3 direct-route execution safety", () => {
  beforeEach(() => {
    vi.mocked(readContract).mockReset();
    vi.mocked(simulateBlocks).mockReset();
  });

  afterEach(() => {
    Reflect.deleteProperty(uniswapV3QuoterV2Addresses, unichain.id);
    Reflect.deleteProperty(uniswapV3SwapRouter02Addresses, unichain.id);
    vi.restoreAllMocks();
  });

  it("uses SwapRouter02 exactInput with a single-hop path and a 10% disaster guardrail", async () => {
    const venue = new UniswapV3Venue();
    seedDirectPool(venue);
    const { encoder, erc20Approve, pushCall } = fakeEncoder(base.id);
    const amountIn = 1_000n;
    const amountOut = 20_000n;
    vi.mocked(simulateBlocks).mockResolvedValue(
      simulatedQuotes(successfulSingleQuote(amountOut)) as never,
    );

    await expect(
      venue.convert(encoder, { src: SRC, dst: DST, srcAmount: amountIn }),
    ).resolves.toEqual({ src: DST, dst: DST, srcAmount: 0n });

    const router = uniswapV3SwapRouter02Addresses[base.id]!;
    expect(erc20Approve).toHaveBeenCalledOnce();
    expect(erc20Approve).toHaveBeenCalledWith(SRC, router, amountIn);
    expect(pushCall).toHaveBeenCalledOnce();

    const [target, value, data] = pushCall.mock.calls[0] as [Address, bigint, Hex];
    expect(target).toBe(router);
    expect(value).toBe(0n);
    const decoded = decodeFunctionData({ abi: uniswapV3SwapRouter02Abi, data });
    expect(decoded.functionName).toBe("exactInput");
    expect(decoded.args[0]).toEqual({
      path: encodeUniswapV3Path([SRC, DST], [FEE]),
      recipient: getAddress(EXECUTOR),
      amountIn,
      amountOutMinimum: (amountOut * 9_000n) / 10_000n,
    });
    expect(decoded.args[0].path).toBe(`0x${SRC.slice(2)}000bb8${DST.slice(2)}`);
    expect((decoded.args[0].path.length - 2) / 2).toBe(20 + 3 + 20);
  });

  it("uses the same 10% disaster guardrail for a quoted wrapped-native path", async () => {
    const venue = new UniswapV3Venue();
    const internals = venue as unknown as VenueInternals;
    const wrappedNative = chainConfigs[base.id]!.wNative;
    internals.pools = {
      [SRC]: { [wrappedNative]: [POOL] },
      [wrappedNative]: { [DST]: [SECOND_POOL] },
    } as VenueInternals["pools"];
    internals.poolFees = new Map([
      [POOL.toLowerCase(), 3_000],
      [SECOND_POOL.toLowerCase(), 500],
    ]);
    const { encoder, erc20Approve, pushCall } = fakeEncoder(base.id);
    const amountIn = 1_000n;
    const amountOut = 20_000n;
    vi.mocked(simulateBlocks).mockResolvedValue(
      simulatedQuotes(successfulPathQuote(amountOut)) as never,
    );

    await expect(
      venue.convert(encoder, { src: SRC, dst: DST, srcAmount: amountIn }),
    ).resolves.toEqual({ src: DST, dst: DST, srcAmount: 0n });

    const router = uniswapV3SwapRouter02Addresses[base.id]!;
    expect(erc20Approve).toHaveBeenCalledWith(SRC, router, amountIn);
    const [target, value, data] = pushCall.mock.calls[0] as [Address, bigint, Hex];
    expect(target).toBe(router);
    expect(value).toBe(0n);
    const decoded = decodeFunctionData({ abi: uniswapV3SwapRouter02Abi, data });
    expect(decoded.functionName).toBe("exactInput");
    expect(decoded.args[0]).toEqual({
      path: encodeUniswapV3Path([SRC, wrappedNative, DST], [3_000, 500]),
      recipient: getAddress(EXECUTOR),
      amountIn,
      amountOutMinimum: (amountOut * 9_000n) / 10_000n,
    });
  });

  it("fails closed on Base when no route has a valid bounded-gas pending quote", async () => {
    const venue = new UniswapV3Venue();
    const internals = seedDirectPool(venue);
    const { encoder, erc20Approve, pushCall } = fakeEncoder(base.id);
    vi.mocked(simulateBlocks).mockResolvedValueOnce(
      simulatedQuotes([{ success: false, returnData: "0x" }]) as never,
    );

    await expect(venue.convert(encoder, { src: SRC, dst: DST, srcAmount: 1_000n })).rejects.toThrow(
      "No valid gas-bounded pending Base quote",
    );
    expect(readContract).not.toHaveBeenCalled();
    expect(erc20Approve).not.toHaveBeenCalled();
    expect(pushCall).not.toHaveBeenCalled();
    expect(internals.selectedRoutes.size).toBe(0);
  });

  it("does not fan out liquidity reads or encode a Base swap when the quote RPC fails", async () => {
    const venue = new UniswapV3Venue();
    const internals = seedDirectPool(venue);
    const { encoder, erc20Approve, pushCall } = fakeEncoder(base.id);
    vi.mocked(simulateBlocks).mockRejectedValueOnce(new Error("simulation unavailable"));

    await expect(venue.convert(encoder, { src: SRC, dst: DST, srcAmount: 1_000n })).rejects.toThrow(
      "No valid gas-bounded pending Base quote: simulation unavailable",
    );
    expect(readContract).not.toHaveBeenCalled();
    expect(erc20Approve).not.toHaveBeenCalled();
    expect(pushCall).not.toHaveBeenCalled();
    expect(internals.selectedRoutes.size).toBe(0);
  });

  it("retains the liquidity-ranked raw-pool fallback on chains without a quoter", async () => {
    const venue = new UniswapV3Venue();
    const internals = seedDirectPool(venue);
    const { encoder, erc20Approve, pushCall } = fakeEncoder(unichain.id);
    vi.mocked(readContract).mockResolvedValue(123_456n as never);

    await expect(
      venue.convert(encoder, { src: SRC, dst: DST, srcAmount: 1_000n }),
    ).resolves.toEqual({ src: DST, dst: DST, srcAmount: 0n });

    expect(readContract).toHaveBeenCalledWith(
      encoder.client,
      expect.objectContaining({ address: POOL, functionName: "liquidity" }),
    );
    expect(erc20Approve).not.toHaveBeenCalled();
    expect(pushCall).toHaveBeenCalledOnce();
    const [target, , data] = pushCall.mock.calls[0] as [Address, bigint, Hex];
    expect(target).toBe(POOL);
    expect(decodeFunctionData({ abi: uniswapV3PoolAbi, data }).functionName).toBe("swap");
    expect(internals.selectedRoutes.size).toBe(0);
  });

  it("preserves a non-Base configured quoter's legacy unpriced fallback", async () => {
    uniswapV3QuoterV2Addresses[unichain.id] = TEST_QUOTER;
    const venue = new UniswapV3Venue();
    seedDirectPool(venue);
    const { encoder, erc20Approve, pushCall } = fakeEncoder(unichain.id);
    vi.mocked(readContract)
      .mockResolvedValueOnce([{ success: false, returnData: "0x" }] as never)
      .mockResolvedValueOnce(123_456n as never);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    await venue.convert(encoder, { src: SRC, dst: DST, srcAmount: 1_000n });
    expect(simulateBlocks).not.toHaveBeenCalled();
    expect(readContract).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("unpriced raw-pool route"));
    expect(erc20Approve).not.toHaveBeenCalled();
    expect(pushCall).toHaveBeenCalledOnce();
  });

  it("falls back to the raw pool only when a quoted chain has no router", async () => {
    uniswapV3QuoterV2Addresses[unichain.id] = TEST_QUOTER;
    const venue = new UniswapV3Venue();
    seedDirectPool(venue);
    const { encoder, erc20Approve, pushCall } = fakeEncoder(unichain.id);
    vi.mocked(readContract).mockResolvedValue(successfulSingleQuote(20_000n) as never);

    await venue.convert(encoder, { src: SRC, dst: DST, srcAmount: 1_000n });

    expect(erc20Approve).not.toHaveBeenCalled();
    expect(pushCall).toHaveBeenCalledOnce();
    const [target, , data] = pushCall.mock.calls[0] as [Address, bigint, Hex];
    expect(target).toBe(POOL);
    expect(decodeFunctionData({ abi: uniswapV3PoolAbi, data }).functionName).toBe("swap");
  });
});
