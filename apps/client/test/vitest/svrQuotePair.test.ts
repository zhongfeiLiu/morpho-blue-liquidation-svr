import { SVR_BASE as B } from "@morpho-blue-liquidation-bot/config/svrAtlas";
import { decodeFunctionData, encodeFunctionResult, type Hex } from "viem";
import { describe, expect, it, vi } from "vitest";

import { quotePair, quotePairAbi } from "../../src/svr/quotePair.js";
import { QUOTE_PAIR_BYTECODE } from "../../src/svr/quotePairArtifact.js";
import type { SvrClient } from "../../src/svr/strategy.js";

const input = {
  collateralToLoan: "0x1234" as Hex,
  loanToNative: "0x5678" as Hex,
  seizedAssets: 100n,
  maxRepaidAssets: 50n,
  slippageBps: 50n,
  blockNumber: 123n,
};
const output = encodeFunctionResult({
  abi: quotePairAbi,
  functionName: "quotePair",
  result: [1000n, 2000n],
});
function setup(data: Hex | undefined = output) {
  const call = vi.fn(async (_request: unknown) => ({ data }));
  return { call, client: { call } as unknown as Pick<SvrClient, "call"> };
}

describe("deployless dual quote read boundary", () => {
  it("uses only one zero-value creation simulation pinned to the original block", async () => {
    const { call, client } = setup();
    expect(await quotePair(client, input)).toEqual([1000n, 2000n]);
    expect(call).toHaveBeenCalledOnce();
    const request = call.mock.calls[0]![0] as Record<string, unknown>;
    expect(request).toMatchObject({
      code: QUOTE_PAIR_BYTECODE,
      blockNumber: 123n,
      value: 0n,
      batch: false,
    });
    expect(request).not.toHaveProperty("to");
    expect(request).not.toHaveProperty("account");
    expect(request).not.toHaveProperty("stateOverride");
    expect(decodeFunctionData({ abi: quotePairAbi, data: request.data as Hex }).args).toEqual([
      B.quoter,
      input.collateralToLoan,
      input.loanToNative,
      100n,
      50n,
      50n,
    ]);
  });
  it.each(["0x", "0x1234", (output + "00") as Hex])("rejects malformed return %s", async (data) => {
    const { client } = setup(data as Hex);
    await expect(quotePair(client, input)).rejects.toThrow("quote-pair-invalid-return-data");
  });
  it.each([
    { seizedAssets: 0n },
    { maxRepaidAssets: 0n },
    { slippageBps: -1n },
    { slippageBps: 10001n },
    { blockNumber: -1n },
  ])("rejects invalid inputs before any RPC %s", async (override) => {
    const { call, client } = setup();
    await expect(quotePair(client, { ...input, ...override })).rejects.toThrow(
      "quote-pair-invalid-input",
    );
    expect(call).not.toHaveBeenCalled();
  });
  it("RPC refusal or quoter revert safely skips without a stale-price fallback or additional reads", async () => {
    const { call, client } = setup();
    call.mockRejectedValue(new Error("untrusted-private-provider-url"));
    await expect(quotePair(client, input)).rejects.toThrow("deployless-quote-pair-failed");
    expect(call).toHaveBeenCalledOnce();
  });
  it("encodes no second-leg proceeds for insufficient loan repayment coverage", async () => {
    const { client } = setup(
      encodeFunctionResult({ abi: quotePairAbi, functionName: "quotePair", result: [50n, 0n] }),
    );
    expect(await quotePair(client, input)).toEqual([50n, 0n]);
  });
});
