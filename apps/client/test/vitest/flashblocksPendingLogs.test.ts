import { getChainAddresses } from "@morpho-org/blue-sdk";
import { blueAbi } from "@morpho-org/blue-sdk-viem";
import { encodeAbiParameters, encodeEventTopics, type Hex } from "viem";
import { describe, expect, it } from "vitest";

import {
  buildPendingLogSubscriptionRequests,
  decodeMorphoRiskCandidate,
} from "../../src/flashblocks.js";

const MARKET_ID = `0x${"11".repeat(32)}` as const;
const OTHER_MARKET_ID = `0x${"22".repeat(32)}` as const;
const CALLER = "0x1111111111111111111111111111111111111111";
const BORROWER = "0x2222222222222222222222222222222222222222";
const RECEIVER = "0x3333333333333333333333333333333333333333";
const MORPHO = getChainAddresses(8453).morpho;

function borrowLog(marketId = MARKET_ID) {
  return {
    address: MORPHO,
    topics: encodeEventTopics({
      abi: blueAbi,
      eventName: "Borrow",
      args: { id: marketId, onBehalf: BORROWER, receiver: RECEIVER },
    }) as Hex[],
    data: encodeAbiParameters(
      [{ type: "address" }, { type: "uint256" }, { type: "uint256" }],
      [CALLER, 100n, 10n],
    ),
  };
}

describe("Flashblocks pendingLogs candidate decoding", () => {
  it("adds the onBehalf borrower immediately for an allowlisted pending Borrow", () => {
    expect(decodeMorphoRiskCandidate(borrowLog(), MORPHO, [MARKET_ID])).toEqual({
      marketId: MARKET_ID,
      user: BORROWER,
    });
  });

  it("rejects removed, foreign-contract, and non-allowlisted logs", () => {
    expect(
      decodeMorphoRiskCandidate({ ...borrowLog(), removed: true }, MORPHO, [MARKET_ID]),
    ).toBeUndefined();
    expect(
      decodeMorphoRiskCandidate({ ...borrowLog(), address: CALLER }, MORPHO, [MARKET_ID]),
    ).toBeUndefined();
    expect(
      decodeMorphoRiskCandidate(borrowLog(OTHER_MARKET_ID), MORPHO, [MARKET_ID]),
    ).toBeUndefined();
  });

  it("builds narrowly filtered pendingLogs subscriptions without leaking internal labels", () => {
    const [request] = buildPendingLogSubscriptionRequests([
      {
        label: "morpho-risk",
        address: MORPHO,
        topics: [[`0x${"aa".repeat(32)}`], [MARKET_ID]],
      },
    ]);

    expect(request).toEqual({
      jsonrpc: "2.0",
      id: 1,
      method: "eth_subscribe",
      params: [
        "pendingLogs",
        {
          address: MORPHO,
          topics: [[`0x${"aa".repeat(32)}`], [MARKET_ID]],
        },
      ],
    });
    expect(JSON.stringify(request)).not.toContain("morpho-risk");
  });
});
