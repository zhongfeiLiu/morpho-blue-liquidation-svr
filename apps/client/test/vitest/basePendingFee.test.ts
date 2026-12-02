import type { Address, Hex } from "viem";
import { base } from "viem/chains";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const actions = vi.hoisted(() => ({ readContract: vi.fn(), estimateL1Fee: vi.fn() }));
vi.mock("viem/actions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("viem/actions")>()),
  readContract: actions.readContract,
}));
vi.mock("viem/op-stack", async (importOriginal) => ({
  ...(await importOriginal<typeof import("viem/op-stack")>()),
  estimateL1Fee: actions.estimateL1Fee,
}));

import { LiquidationBot } from "../../src/bot.js";

interface FeeQuote {
  suggestedPriorityFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
  maxFeePerGas: bigint;
  fetchedAt: number;
}
interface FeeTarget {
  estimateBaseFeeFromPendingSimulation(
    to: Address,
    data: Hex,
    gas: bigint,
    quote: FeeQuote,
  ): Promise<bigint>;
}
const EXECUTOR = "0x1111111111111111111111111111111111111111" as Address;
const quote: FeeQuote = {
  suggestedPriorityFeePerGas: 1n,
  maxPriorityFeePerGas: 1n,
  maxFeePerGas: 2n,
  fetchedAt: 0,
};

function harness(chain: unknown = base): FeeTarget {
  return Object.assign(Object.create(LiquidationBot.prototype), {
    chainId: 8453,
    client: { chain, account: { address: EXECUTOR } },
  });
}

beforeEach(() => {
  vi.resetAllMocks();
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("Base canonical pending operator fee", () => {
  it("asks the configured oracle for the exact gas limit at pending", async () => {
    actions.estimateL1Fee.mockResolvedValue(31n);
    actions.readContract.mockResolvedValue(5_000_000_000_007n);
    const fee = await harness().estimateBaseFeeFromPendingSimulation(
      EXECUTOR,
      "0xabcdef",
      100_000n,
      quote,
    );
    expect(fee).toBe(5_000_000_200_042n); // L2=200000, L1=ceil(31*1.1)=35
    expect(actions.readContract).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
      address: base.contracts.gasPriceOracle.address,
      abi: expect.any(Array),
      functionName: "getOperatorFee",
      args: [100_000n],
      blockTag: "pending",
    });
    expect(actions.estimateL1Fee.mock.calls[0]![1]).toMatchObject({
      to: EXECUTOR,
      data: "0xabcdef",
      gas: 100_000n,
      maxFeePerGas: 2n,
      maxPriorityFeePerGas: 1n,
    });
  });

  it("does not reuse a zero quote after the operator fee changes", async () => {
    actions.estimateL1Fee.mockResolvedValue(0n);
    actions.readContract.mockResolvedValueOnce(0n).mockResolvedValueOnce(50_000n);
    const bot = harness();
    expect(await bot.estimateBaseFeeFromPendingSimulation(EXECUTOR, "0x", 100n, quote)).toBe(200n);
    expect(await bot.estimateBaseFeeFromPendingSimulation(EXECUTOR, "0x", 100n, quote)).toBe(
      50_200n,
    );
    expect(actions.readContract).toHaveBeenCalledTimes(2);
  });

  it("fails closed on unsupported or unavailable operator-fee reads", async () => {
    actions.estimateL1Fee.mockResolvedValue(0n);
    actions.readContract.mockRejectedValue(new Error("getOperatorFee unavailable"));
    await expect(
      harness().estimateBaseFeeFromPendingSimulation(EXECUTOR, "0x", 100n, quote),
    ).rejects.toThrow("getOperatorFee unavailable");
  });

  it("fails closed on an unavailable L1 fee", async () => {
    actions.estimateL1Fee.mockRejectedValue(new Error("L1 fee unavailable"));
    actions.readContract.mockResolvedValue(0n);
    await expect(
      harness().estimateBaseFeeFromPendingSimulation(EXECUTOR, "0x", 100n, quote),
    ).rejects.toThrow("L1 fee unavailable");
  });

  it("never substitutes a zero fee for a malformed oracle result", async () => {
    actions.estimateL1Fee.mockResolvedValue(0n);
    actions.readContract.mockResolvedValue(undefined);
    await expect(
      harness().estimateBaseFeeFromPendingSimulation(EXECUTOR, "0x", 100n, quote),
    ).rejects.toThrow("fee inputs");
  });

  it("requires the oracle address in the configured chain", async () => {
    await expect(
      harness({}).estimateBaseFeeFromPendingSimulation(EXECUTOR, "0x", 100n, quote),
    ).rejects.toThrow("GasPriceOracle address");
    expect(actions.readContract).not.toHaveBeenCalled();
  });
});
