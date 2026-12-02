import { chainConfigs, FEE_TIERS } from "@morpho-blue-liquidation-bot/config";
import type { ExecutorEncoder } from "executooor-viem";
import {
  decodeFunctionData,
  encodeFunctionResult,
  getAddress,
  type Address,
  type Hex,
  zeroAddress,
} from "viem";
import { readContract, simulateBlocks } from "viem/actions";
import { base } from "viem/chains";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  uniswapV3FactoryAbi,
  uniswapV3QuoterV2Abi,
  uniswapV3SwapRouter02Abi,
} from "../../../liquidity-venues/src/abis/uniswapV3.js";
import {
  encodeUniswapV3Path,
  UniswapV3Venue,
} from "../../../liquidity-venues/src/uniswapV3/index.js";

vi.mock("viem/actions", () => ({ readContract: vi.fn(), simulateBlocks: vi.fn() }));

const WETH = chainConfigs[base.id]!.wNative;
const SRC = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" as Address;
const DST = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" as Address;
const POOL = "0xcccccccccccccccccccccccccccccccccccccccc" as Address;
const EXECUTOR = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee" as Address;

function encoder(client?: ExecutorEncoder["client"]) {
  return {
    address: EXECUTOR,
    client: client ?? { chain: base },
    erc20Approve: vi.fn(),
    pushCall: vi.fn(),
  } as unknown as ExecutorEncoder & {
    erc20Approve: ReturnType<typeof vi.fn>;
    pushCall: ReturnType<typeof vi.fn>;
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function discoveredPools() {
  return FEE_TIERS.map((fee) => ({
    success: true,
    returnData: encodeFunctionResult({
      abi: uniswapV3FactoryAbi,
      functionName: "getPool",
      result: fee === 100 ? POOL : zeroAddress,
    }),
  }));
}

function allFeePools() {
  return FEE_TIERS.map((_, index) => ({
    success: true,
    returnData: encodeFunctionResult({
      abi: uniswapV3FactoryAbi,
      functionName: "getPool",
      result: `0x${(index + 1).toString(16).padStart(40, "0")}`,
    }),
  }));
}

function singleQuote(amountOut = 20_000n) {
  return [
    {
      calls: [
        {
          status: "success",
          gasUsed: 120_000n,
          data: encodeFunctionResult({
            abi: uniswapV3QuoterV2Abi,
            functionName: "quoteExactInputSingle",
            result: [amountOut, 0n, 0, 0n],
          }),
        },
      ],
    },
  ];
}

function decodedSwap(target: ReturnType<typeof encoder>) {
  return decodeFunctionData({
    abi: uniswapV3SwapRouter02Abi,
    data: target.pushCall.mock.calls[0]![2] as Hex,
  }).args[0];
}

describe("Uniswap quote fast path (offline RPC-stage regression)", () => {
  beforeEach(() => {
    vi.mocked(readContract).mockReset();
    vi.mocked(simulateBlocks).mockReset();
  });
  afterEach(() => vi.restoreAllMocks());

  it("reduces direct discovery from four RPCs to one and keeps warmed conversion at one pending RPC", async () => {
    const venue = new UniswapV3Venue();
    const target = encoder();
    vi.mocked(readContract).mockResolvedValueOnce(discoveredPools() as never);

    expect(await venue.supportsRoute(target, WETH, DST)).toBe(true);
    expect(readContract).toHaveBeenCalledTimes(1);
    const discovery = vi.mocked(readContract).mock.calls[0]![1];
    expect(discovery.functionName).toBe("aggregate3");
    const discoveryCalls = discovery.args![0] as {
      allowFailure: boolean;
      callData: Hex;
    }[];
    expect(
      discoveryCalls.map(
        (call) => decodeFunctionData({ abi: uniswapV3FactoryAbi, data: call.callData }).args[2],
      ),
    ).toEqual(FEE_TIERS);
    expect(discoveryCalls.every((call) => !call.allowFailure)).toBe(true);
    expect(FEE_TIERS.length).toBe(4); // Previous implementation issued one RPC per fee.

    vi.mocked(readContract).mockClear();
    vi.mocked(simulateBlocks).mockResolvedValueOnce(singleQuote() as never);
    expect(await venue.supportsRoute(target, WETH, DST)).toBe(true);
    expect(readContract).not.toHaveBeenCalled();
    await venue.convert(target, { src: WETH, dst: DST, srcAmount: 1_234n });
    expect(readContract).not.toHaveBeenCalled();
    expect(simulateBlocks).toHaveBeenCalledTimes(1);
    const quote = vi.mocked(simulateBlocks).mock.calls[0]![1];
    expect(quote).toMatchObject({ blockTag: "pending", validation: false });
    expect(quote.blocks).toHaveLength(1);
    expect(quote.blocks[0]).not.toHaveProperty("blockOverrides");
    expect(quote.blocks[0]).not.toHaveProperty("stateOverrides");
    const quoteCalls = quote.blocks[0]!.calls as { data: Hex; gas: bigint }[];
    expect(quoteCalls[0]!.gas).toBe(1_000_000n);
    const request = decodeFunctionData({
      abi: uniswapV3QuoterV2Abi,
      data: quoteCalls[0]!.data,
    });
    expect(request.functionName).toBe("quoteExactInputSingle");
    if (request.functionName !== "quoteExactInputSingle") throw new Error("Wrong quote selector");
    expect(request.args[0].amountIn).toBe(1_234n);
    expect(request.args[0].fee).toBe(100);
    expect(decodedSwap(target)).toMatchObject({ amountIn: 1_234n, amountOutMinimum: 18_000n });
  });

  it("starts all three discovery batches in parallel rather than twelve individual RPCs", async () => {
    const venue = new UniswapV3Venue();
    const target = encoder();
    const gate = deferred<ReturnType<typeof discoveredPools>>();
    vi.mocked(readContract).mockReturnValue(gate.promise as never);
    const task = venue.supportsRoute(target, SRC, DST);
    expect(readContract).toHaveBeenCalledTimes(3);
    expect(
      vi
        .mocked(readContract)
        .mock.calls.every(
          ([, call]) =>
            call.functionName === "aggregate3" && (call.args![0] as unknown[]).length === 4,
        ),
    ).toBe(true);
    gate.resolve(discoveredPools());
    expect(await task).toBe(true);
  });

  it("coalesces concurrent reverse/case-variant pool discovery without caching a price", async () => {
    const venue = new UniswapV3Venue();
    const target = encoder();
    const gate = deferred<ReturnType<typeof discoveredPools>>();
    vi.mocked(readContract).mockReturnValue(gate.promise as never);
    const tasks = [
      venue.supportsRoute(target, WETH, DST),
      venue.supportsRoute(target, getAddress(DST), getAddress(WETH)),
      venue.supportsRoute(target, WETH, getAddress(DST)),
    ];
    expect(readContract).toHaveBeenCalledTimes(1);
    gate.resolve(discoveredPools());
    expect(await Promise.all(tasks)).toEqual([true, true, true]);
    await venue.supportsRoute(target, getAddress(DST), WETH);
    expect(readContract).toHaveBeenCalledTimes(1);
  });

  it("retries incomplete discovery instead of permanently caching a missing pool", async () => {
    const venue = new UniswapV3Venue();
    const target = encoder();
    vi.mocked(readContract)
      .mockResolvedValueOnce(discoveredPools().slice(0, 1) as never)
      .mockResolvedValueOnce(discoveredPools() as never);
    await expect(venue.supportsRoute(target, WETH, DST)).rejects.toThrow(
      "Incomplete pool discovery",
    );
    await expect(venue.supportsRoute(target, WETH, DST)).resolves.toBe(true);
    expect(readContract).toHaveBeenCalledTimes(2);
  });

  it("does not cache a rejected discovery and retains the no-multicall compatibility path", async () => {
    const venue = new UniswapV3Venue();
    const target = encoder({ chain: { id: base.id } } as ExecutorEncoder["client"]);
    vi.mocked(readContract).mockRejectedValueOnce(new Error("provider unavailable"));
    vi.mocked(readContract).mockResolvedValue(POOL as never);
    await expect(venue.supportsRoute(target, WETH, DST)).rejects.toThrow("provider unavailable");
    await expect(venue.supportsRoute(target, WETH, DST)).resolves.toBe(true);
    expect(readContract).toHaveBeenCalledTimes(8);
    expect(
      vi.mocked(readContract).mock.calls.every(([, call]) => call.functionName === "getPool"),
    ).toBe(true);
  });

  it("coalesces only simultaneous exact-amount quotes on the same pending client", async () => {
    const venue = new UniswapV3Venue();
    const first = encoder();
    const second = encoder(first.client);
    vi.mocked(readContract).mockResolvedValueOnce(discoveredPools() as never);
    await venue.supportsRoute(first, WETH, DST);
    vi.mocked(readContract).mockClear();
    const gate = deferred<ReturnType<typeof singleQuote>>();
    vi.mocked(simulateBlocks).mockReturnValue(gate.promise as never);
    const tasks = [first, second].map((target) =>
      venue.convert(target, {
        src: WETH,
        dst: DST,
        srcAmount: 1_000n,
      }),
    );
    expect(readContract).not.toHaveBeenCalled();
    expect(simulateBlocks).toHaveBeenCalledTimes(1);
    gate.resolve(singleQuote());
    await Promise.all(tasks);
    expect(first.pushCall).toHaveBeenCalledOnce();
    expect(second.pushCall).toHaveBeenCalledOnce();
    expect(decodedSwap(first)).toEqual(decodedSwap(second));
  });

  it("does not reuse a completed quote even within the same millisecond", async () => {
    vi.spyOn(Date, "now").mockReturnValue(1_000);
    const venue = new UniswapV3Venue();
    const first = encoder();
    const second = encoder(first.client);
    vi.mocked(readContract).mockResolvedValueOnce(discoveredPools() as never);
    await venue.supportsRoute(first, WETH, DST);
    vi.mocked(readContract).mockClear();
    vi.mocked(simulateBlocks)
      .mockResolvedValueOnce(singleQuote(20_000n) as never)
      .mockResolvedValueOnce(singleQuote(10_000n) as never);
    await venue.convert(first, { src: WETH, dst: DST, srcAmount: 1_000n });
    await venue.convert(second, { src: WETH, dst: DST, srcAmount: 1_000n });
    expect(readContract).not.toHaveBeenCalled();
    expect(simulateBlocks).toHaveBeenCalledTimes(2);
    expect(decodedSwap(first).amountOutMinimum).toBe(18_000n);
    expect(decodedSwap(second).amountOutMinimum).toBe(9_000n);
  });

  it("isolates four gas-exhausted routes in a 20-route pending quote and retains the best executable route", async () => {
    const venue = new UniswapV3Venue();
    const target = encoder();
    vi.mocked(readContract).mockResolvedValue(allFeePools() as never);
    await venue.supportsRoute(target, SRC, DST);
    vi.mocked(readContract).mockClear();
    const failures = new Set([0, 6, 11, 16]);
    const calls = Array.from({ length: 20 }, (_, index) => {
      if (failures.has(index)) return { status: "failure", data: "0x", gasUsed: 988_879n };
      const amountOut = index === 19 ? 25_000n : 20_000n;
      return {
        status: "success",
        gasUsed: 150_000n,
        data:
          index < 4
            ? singleQuote(amountOut)[0]!.calls[0]!.data
            : encodeFunctionResult({
                abi: uniswapV3QuoterV2Abi,
                functionName: "quoteExactInput",
                result: [amountOut, [0n, 0n], [0, 0], 0n],
              }),
      };
    });
    vi.mocked(simulateBlocks).mockResolvedValueOnce([{ calls }] as never);

    await venue.convert(target, { src: SRC, dst: DST, srcAmount: 10_000n });
    expect(readContract).not.toHaveBeenCalled();
    expect(simulateBlocks).toHaveBeenCalledOnce();
    const request = vi.mocked(simulateBlocks).mock.calls[0]![1];
    expect(request).toMatchObject({ blockTag: "pending", validation: false });
    expect(request.blocks).toHaveLength(1);
    const block = request.blocks[0]!;
    expect(Object.keys(block)).toEqual(["calls"]);
    expect(block.calls).toHaveLength(20);
    let totalGas = 0n;
    for (const call of block.calls as { data: Hex; gas: bigint }[]) {
      expect(call.gas).toBe(1_000_000n);
      totalGas += call.gas;
      const decoded = decodeFunctionData({ abi: uniswapV3QuoterV2Abi, data: call.data });
      expect(
        decoded.functionName === "quoteExactInputSingle"
          ? decoded.args[0].amountIn
          : decoded.args[1],
      ).toBe(10_000n);
    }
    expect(totalGas).toBe(20_000_000n);
    expect(decodedSwap(target)).toMatchObject({
      path: encodeUniswapV3Path([SRC, WETH, DST], [10_000, 10_000]),
      amountIn: 10_000n,
      amountOutMinimum: 22_500n,
    });
  });

  it("ignores malformed, zero and reverted quote outputs without discarding a later valid direct route", async () => {
    const venue = new UniswapV3Venue();
    const target = encoder();
    vi.mocked(readContract).mockResolvedValueOnce(allFeePools() as never);
    await venue.supportsRoute(target, WETH, DST);
    vi.mocked(readContract).mockClear();
    vi.mocked(simulateBlocks).mockResolvedValueOnce([
      {
        calls: [
          singleQuote(0n)[0]!.calls[0]!,
          { status: "success", data: "0x1234", gasUsed: 100_000n },
          { ...singleQuote(999_999n)[0]!.calls[0]!, status: "failure" },
          singleQuote(20_000n)[0]!.calls[0]!,
        ],
      },
    ] as never);

    await venue.convert(target, { src: WETH, dst: DST, srcAmount: 1_000n });
    expect(readContract).not.toHaveBeenCalled();
    expect(decodedSwap(target)).toMatchObject({
      path: encodeUniswapV3Path([WETH, DST], [10_000]),
      amountOutMinimum: 18_000n,
    });
  });

  it.each(["missing-block", "missing-call", "extra-call"] as const)(
    "rejects %s responses without a raw fallback, and permits a fresh retry",
    async (kind) => {
      const venue = new UniswapV3Venue();
      const target = encoder();
      vi.mocked(readContract).mockResolvedValueOnce(discoveredPools() as never);
      await venue.supportsRoute(target, WETH, DST);
      vi.mocked(readContract).mockClear();
      const invalid =
        kind === "missing-block"
          ? []
          : [
              {
                calls:
                  kind === "missing-call"
                    ? []
                    : [...singleQuote()[0]!.calls, ...singleQuote()[0]!.calls],
              },
            ];
      vi.mocked(simulateBlocks)
        .mockResolvedValueOnce(invalid as never)
        .mockResolvedValueOnce(singleQuote() as never);
      await expect(
        venue.convert(target, { src: WETH, dst: DST, srcAmount: 1_000n }),
      ).rejects.toThrow("Incomplete gas-bounded pending quote response");
      expect(readContract).not.toHaveBeenCalled();
      expect(target.pushCall).not.toHaveBeenCalled();
      expect(target.erc20Approve).not.toHaveBeenCalled();
      await venue.convert(target, { src: WETH, dst: DST, srcAmount: 1_000n });
      expect(simulateBlocks).toHaveBeenCalledTimes(2);
      expect(target.pushCall).toHaveBeenCalledOnce();
    },
  );

  it.each(["amount", "client"] as const)(
    "never coalesces across a different %s",
    async (difference) => {
      const venue = new UniswapV3Venue();
      const first = encoder();
      const second = encoder(difference === "client" ? undefined : first.client);
      vi.mocked(readContract).mockResolvedValueOnce(discoveredPools() as never);
      await venue.supportsRoute(first, WETH, DST);
      vi.mocked(readContract).mockClear();
      const gate = deferred<ReturnType<typeof singleQuote>>();
      vi.mocked(simulateBlocks).mockReturnValue(gate.promise as never);
      const one = venue.convert(first, { src: WETH, dst: DST, srcAmount: 1_000n });
      const two = venue.convert(second, {
        src: WETH,
        dst: DST,
        srcAmount: difference === "amount" ? 1_001n : 1_000n,
      });
      expect(readContract).not.toHaveBeenCalled();
      expect(simulateBlocks).toHaveBeenCalledTimes(2);
      gate.resolve(singleQuote());
      await Promise.all([one, two]);
    },
  );

  it("rejects same-token casing variants before making an RPC", async () => {
    expect(await new UniswapV3Venue().supportsRoute(encoder(), DST, getAddress(DST))).toBe(false);
    expect(readContract).not.toHaveBeenCalled();
  });
});
