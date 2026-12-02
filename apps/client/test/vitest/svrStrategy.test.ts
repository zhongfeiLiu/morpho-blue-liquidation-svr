import { SVR_BASE as B } from "@morpho-blue-liquidation-bot/config/svrAtlas";
import { decodeFunctionData, encodeFunctionResult, zeroAddress, zeroHash } from "viem";
import { afterEach, describe, it, expect, vi } from "vitest";

import { parseAuction, solverAbi } from "../../src/svr/protocol.js";
import { quotePairAbi } from "../../src/svr/quotePair.js";
import { createSvrClient, SvrStrategy, type SvrClient } from "../../src/svr/strategy.js";

import { cfg, frame, signer, solver } from "./svrFixtures.js";
function setup() {
  const block = {
    number: 100n,
    hash: zeroHash as `0x${string}`,
    timestamp: BigInt(Math.floor(Date.now() / 1000)),
  };
  const client = {
    getBlock: vi.fn(async () => block),
    readContract: vi.fn(async (x: { functionName: string }) => {
      switch (x.functionName) {
        case "idToMarketParams":
          return [B.usdc, B.collateral, B.oracle, B.irm, B.lltv];
        case "market":
          return [
            2000000000n,
            2000000000000000n,
            1000000000n,
            1000000000000000n,
            block.timestamp,
            0n,
          ];
        case "latestRoundData":
          return [1n, 200000000n, block.timestamp, block.timestamp, 1n];
        case "price":
          return 200000000n * 10n ** 28n;
        case "aggregator":
          return B.aggregator;
        case "borrowRateView":
          return 0n;
        default:
          throw new Error("unexpected-call");
      }
    }),
    multicall: vi.fn(async (x: { contracts: { functionName: string }[] }) => [
      [B.usdc, B.collateral, B.oracle, B.irm, B.lltv],
      [2000000000n, 2000000000000000n, 1000000000n, 1000000000000000n, block.timestamp, 0n],
      B.feed,
      zeroAddress,
      zeroAddress,
      zeroAddress,
      [1n, 200000000n, block.timestamp, block.timestamp, 1n],
      200000000n * 10n ** 28n,
      B.aggregator,
      ...x.contracts
        .filter((c) => c.functionName === "position")
        .map(() => [0n, 950000000000000n, 1000000000n]),
    ]),
    simulateContract: vi.fn(async (x: { args: [string, bigint] }) => ({
      result: [
        x.args[0] === cfg().collateralToLoanPath ? 1100000000n : 1000000000000000n,
        [],
        [],
        100000n,
      ],
    })),
    call: vi.fn(async (request: { code?: string }) => ({
      data: request.code
        ? encodeFunctionResult({
            abi: quotePairAbi,
            functionName: "quotePair",
            result: [1100000000n, 1000000000000000n],
          })
        : encodeFunctionResult({
            abi: solverAbi,
            functionName: "execute",
            result: 1500000000000000n,
          }),
    })),
  };
  const log = vi.fn(),
    strategy = new SvrStrategy(cfg(), client as unknown as SvrClient, log);
  strategy.candidates = [signer];
  strategy.candidateAt = Date.now();
  return { client, log, strategy, block };
}
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
describe("SVR one-market forecast strategy", () => {
  it("disables head caching for before/after-signing freshness checks", () => {
    expect(createSvrClient(cfg()).cacheTime).toBe(0);
  });
  it("uses incoming new price, pinned blocks and explicit forecast-only override", async () => {
    const { client, strategy } = setup();
    const result = await strategy.prepare(parseAuction(frame())!);
    expect(result?.forecastOnly).toBe(true);
    expect(result?.borrower).toBe(signer);
    const call = vi.mocked(client.call).mock.calls.find(([request]) => !request.code)![0] as {
      account: string;
      to: string;
      blockNumber: bigint;
      stateOverride: { address: string; code: string }[];
      data: `0x${string}`;
    };
    expect(call.account).toBe(solver);
    expect(call.to).toBe(solver);
    expect(call.blockNumber).toBe(100n);
    expect(call.stateOverride[0]!.address).toBe(B.oracle);
    expect(call.stateOverride[0]!.code).toContain((146443000n * 10n ** 28n).toString(16));
    const plan = decodeFunctionData({ abi: solverAbi, data: call.data }).args[0];
    expect(plan.minNativeOut).toBeGreaterThanOrEqual(
      result!.bid + result!.gasReserve + strategy.cfg.minNetProfitWei,
    );
  });
  it("snapshot isolates position addresses from asynchronous cache refresh", async () => {
    const { client, strategy } = setup();
    const read = client.multicall.getMockImplementation()!;
    client.multicall.mockImplementation(async (x) => {
      const r = await read(x);
      if (x.contracts.some((c) => c.functionName === "position")) strategy.candidates = [solver];
      return r;
    });
    const result = await strategy.prepare(parseAuction(frame())!);
    expect(result?.borrower).toBe(signer);
  });
  it("does not quote positions healthy even at hinted price", async () => {
    const { client, strategy } = setup();
    expect(await strategy.prepare(parseAuction(frame("a", 200000000n))!)).toBeUndefined();
    expect(client.simulateContract).not.toHaveBeenCalled();
  });
  it("fails on expired candidate cache", async () => {
    const { client, strategy } = setup();
    strategy.candidateAt = 0;
    await expect(strategy.prepare(parseAuction(frame())!)).rejects.toThrow("candidate-cache-stale");
    expect(client.readContract).not.toHaveBeenCalled();
  });
  it("fails on a changed feed mapping", async () => {
    const { client, strategy } = setup();
    const read = client.multicall.getMockImplementation()!;
    client.multicall.mockImplementationOnce(async (x) => {
      const result = await read(x);
      result[2] = zeroAddress;
      return result;
    });
    await expect(strategy.prepare(parseAuction(frame())!)).rejects.toThrow("mapping-changed");
  });
  it("isolates a quote failure and reports no viable candidate", async () => {
    const { client, strategy, log } = setup();
    client.call.mockRejectedValue(new Error("no-liquidity"));
    expect(await strategy.prepare(parseAuction(frame())!)).toBeUndefined();
    expect(client.call).toHaveBeenCalledOnce();
    expect(log).toHaveBeenCalledWith(
      "candidate-skipped",
      expect.objectContaining({ reason: "deployless-quote-pair-failed" }),
    );
  });
  it("rejects successful call with insufficient incremental profit", async () => {
    const { client, strategy } = setup();
    const read = client.call.getMockImplementation()!;
    client.call.mockImplementation(async (request) =>
      request.code
        ? read(request)
        : {
            data: encodeFunctionResult({ abi: solverAbi, functionName: "execute", result: 1n }),
          },
    );
    expect(await strategy.prepare(parseAuction(frame())!)).toBeUndefined();
  });
  it("rejects reorged snapshot", async () => {
    const { client, strategy, block, log } = setup();
    client.getBlock
      .mockResolvedValueOnce(block)
      .mockResolvedValueOnce({ ...block, hash: ("0x" + "1".repeat(64)) as `0x${string}` });
    expect(await strategy.prepare(parseAuction(frame())!)).toBeUndefined();
    expect(log).toHaveBeenCalledWith(
      "candidate-skipped",
      expect.objectContaining({ reason: "snapshot-reorg" }),
    );
  });
  it("refreshes candidates without private keys and logs truncated coverage", async () => {
    const { strategy, log } = setup();
    strategy.cfg.maxCandidates = 1;
    const fetcher = vi.fn(async (_url: string, _options: { body: string }) => ({
      ok: true,
      json: async () => ({
        data: {
          marketPositions: { pageInfo: { countTotal: 5 }, items: [{ user: { address: signer } }] },
        },
      }),
    }));
    vi.stubGlobal("fetch", fetcher);
    await strategy.refreshCandidates();
    expect(strategy.candidates).toEqual([signer]);
    expect(log).toHaveBeenCalledWith("candidates", { count: 1, total: 5, truncated: true });
    expect(JSON.parse(fetcher.mock.calls[0]![1].body).query).toContain(B.marketId);
  });
  it("does not freshen cache on API failure", async () => {
    const { strategy } = setup();
    strategy.candidateAt = 1;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: false })),
    );
    await expect(strategy.refreshCandidates()).rejects.toThrow("candidate-api-http");
    expect(strategy.candidateAt).toBe(1);
  });
});
