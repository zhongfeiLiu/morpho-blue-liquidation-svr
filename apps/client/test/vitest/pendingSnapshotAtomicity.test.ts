import type { NearRiskCandidate } from "@morpho-blue-liquidation-bot/data-providers";
import { getChainAddresses, MarketParams } from "@morpho-org/blue-sdk";
import {
  createPublicClient,
  custom,
  decodeFunctionData,
  encodeAbiParameters,
  encodeFunctionResult,
  multicall3Abi,
  parseAbiParameters,
  toFunctionSelector,
  type Hex,
} from "viem";
import { base } from "viem/chains";
import { expect, it } from "vitest";

import { PendingCandidateScanner } from "../../src/flashblocks.js";

it("reads all 500 candidates and their metadata in one real viem eth_call", async () => {
  const timestamp = BigInt(Math.floor(Date.now() / 1000));
  const params = new MarketParams({
    loanToken: "0x1111111111111111111111111111111111111111",
    collateralToken: "0x2222222222222222222222222222222222222222",
    oracle: "0x3333333333333333333333333333333333333333",
    irm: getChainAddresses(base.id).adaptiveCurveIrm,
    lltv: 860000000000000000n,
  });
  const encoded = new Map<string, Hex>([
    [
      toFunctionSelector("getBlockNumber()"),
      encodeAbiParameters(parseAbiParameters("uint256"), [100n]),
    ],
    [
      toFunctionSelector("getCurrentBlockTimestamp()"),
      encodeAbiParameters(parseAbiParameters("uint256"), [timestamp]),
    ],
    [
      toFunctionSelector("market(bytes32)"),
      encodeAbiParameters(parseAbiParameters("uint128,uint128,uint128,uint128,uint128,uint128"), [
        0n,
        0n,
        0n,
        0n,
        timestamp,
        0n,
      ]),
    ],
    [
      toFunctionSelector("price()"),
      encodeAbiParameters(parseAbiParameters("uint256"), [10n ** 36n]),
    ],
    [
      toFunctionSelector("rateAtTarget(bytes32)"),
      encodeAbiParameters(parseAbiParameters("int256"), [0n]),
    ],
    [
      toFunctionSelector("position(bytes32,address)"),
      encodeAbiParameters(parseAbiParameters("uint256,uint128,uint128"), [0n, 0n, 0n]),
    ],
  ]);
  let requests = 0;
  const client = createPublicClient({
    chain: base,
    transport: custom({
      request: async ({ method, params: rpcParams }) => {
        expect(method).toBe("eth_call");
        const [call, tag] = rpcParams as [{ data: Hex }, string];
        expect(tag).toBe("pending");
        requests++;
        const decoded = decodeFunctionData({ abi: multicall3Abi, data: call.data });
        if (decoded.functionName !== "aggregate3") throw new Error("unexpected multicall");
        return encodeFunctionResult({
          abi: multicall3Abi,
          functionName: "aggregate3",
          result: decoded.args[0].map(({ callData }) => {
            const returnData = encoded.get(callData.slice(0, 10));
            if (!returnData) throw new Error("unknown selector");
            return { success: true, returnData };
          }),
        });
      },
    }),
  });
  const scanner = new PendingCandidateScanner(
    "[atomicity]",
    base.id,
    client as never,
    {} as never,
    [params.id],
    { maxCandidates: 500 } as never,
  );
  const internals = scanner as unknown as {
    apiCandidates: NearRiskCandidate[];
    marketDefinitions: Map<string, MarketParams>;
  };
  internals.marketDefinitions.set(params.id.toLowerCase(), params);
  internals.apiCandidates = Array.from({ length: 500 }, (_, i) => ({
    marketId: params.id,
    user: `0x${(i + 1).toString(16).padStart(40, "0")}`,
  }));
  const result = await scanner.scanPending();
  expect(result.metrics.positionsRead).toBe(500);
  expect(result.metrics.pendingBlockNumber).toBe(100n);
  expect(result.positions).toEqual([]);
  expect(requests).toBe(1);
});
