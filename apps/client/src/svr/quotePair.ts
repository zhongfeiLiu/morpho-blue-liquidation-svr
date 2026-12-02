import { SVR_BASE as B } from "@morpho-blue-liquidation-bot/config/svrAtlas";
import { decodeFunctionResult, encodeFunctionData, parseAbi, type Hex } from "viem";

import { QUOTE_PAIR_BYTECODE } from "./quotePairArtifact.js";
import type { SvrClient } from "./strategy.js";

export const quotePairAbi = parseAbi([
  "function quotePair(address quoter,bytes collateralToLoan,bytes loanToNative,uint256 seizedAssets,uint256 maxRepaidAssets,uint256 slippageBps) returns(uint256 loanOut,uint256 nativeOut)",
]);

/** One pinned, zero-value eth_call; no deployed helper, wallet or fallback to cached prices. */
export async function quotePair(
  client: Pick<SvrClient, "call">,
  input: {
    collateralToLoan: Hex;
    loanToNative: Hex;
    seizedAssets: bigint;
    maxRepaidAssets: bigint;
    slippageBps: bigint;
    blockNumber: bigint;
  },
): Promise<readonly [bigint, bigint]> {
  if (
    input.seizedAssets <= 0n ||
    input.maxRepaidAssets <= 0n ||
    input.slippageBps < 0n ||
    input.slippageBps > 10000n ||
    input.blockNumber < 0n
  )
    throw new Error("quote-pair-invalid-input");
  let data: Hex | undefined;
  try {
    ({ data } = await client.call({
      code: QUOTE_PAIR_BYTECODE,
      data: encodeFunctionData({
        abi: quotePairAbi,
        functionName: "quotePair",
        args: [
          B.quoter,
          input.collateralToLoan,
          input.loanToNative,
          input.seizedAssets,
          input.maxRepaidAssets,
          input.slippageBps,
        ],
      }),
      blockNumber: input.blockNumber,
      value: 0n,
      batch: false,
      gas: 8000000n,
    }));
  } catch {
    // Unsupported creation-call RPCs and reverted quotes fail closed. No extra
    // fallback request consumes the auction window or reuses an earlier quote.
    throw new Error("deployless-quote-pair-failed");
  }
  if (!data || data.length !== 130) throw new Error("quote-pair-invalid-return-data");
  return decodeFunctionResult({ abi: quotePairAbi, functionName: "quotePair", data });
}
