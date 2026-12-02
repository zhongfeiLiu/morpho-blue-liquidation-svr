import {
  createPublicClient,
  custom,
  decodeFunctionData,
  encodeAbiParameters,
  encodeFunctionResult,
  getAddress,
  multicall3Abi,
  parseAbiParameters,
  TimeoutError,
  toFunctionSelector,
  type Address,
  type Hex,
} from "viem";
import { base } from "viem/chains";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ fetchMarket: vi.fn() }));
vi.mock("@morpho-org/blue-sdk-viem", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@morpho-org/blue-sdk-viem")>()),
  fetchMarket: mocks.fetchMarket,
}));

import { PendingCandidateScanner } from "../../src/flashblocks.js";

const MARKET: Hex = `0x${"aa".repeat(32)}`;
const ORACLE = getAddress(`0x${"01".repeat(20)}`);
const BASE_FEED = getAddress(`0x${"02".repeat(20)}`);
const BASE_AGGREGATOR = getAddress(`0x${"03".repeat(20)}`);
// An adapter feed: answers QUOTE_FEED_1 but has no aggregator() to forward.
const QUOTE_ADAPTER = getAddress(`0x${"04".repeat(20)}`);

const addressWord = (address: Address) =>
  encodeAbiParameters(parseAbiParameters("address"), [address]);

/** Every other (target, selector) reverts, like a real non-matching contract. */
const ANSWERS = new Map<string, Hex>([
  [`${ORACLE}:${toFunctionSelector("BASE_FEED_1()")}`, addressWord(BASE_FEED)],
  [`${ORACLE}:${toFunctionSelector("QUOTE_FEED_1()")}`, addressWord(QUOTE_ADAPTER)],
  [
    `${ORACLE}:${toFunctionSelector("BASE_FEED_2()")}`,
    addressWord("0x0000000000000000000000000000000000000000"),
  ],
  [`${BASE_FEED}:${toFunctionSelector("aggregator()")}`, addressWord(BASE_AGGREGATOR)],
]);

/** A multicall RPC whose first `failures` requests time out. */
function discoveryClient(failures = 0, firstResponse?: Promise<Hex>) {
  let requests = 0;
  const client = createPublicClient({
    chain: base,
    transport: custom(
      {
        request: async ({ method, params }) => {
          expect(method).toBe("eth_call");
          requests++;
          if (requests === 1 && firstResponse) return firstResponse;
          if (requests <= failures) {
            throw new TimeoutError({ body: {}, url: "https://slow-rpc.invalid" });
          }
          const [call] = params as [{ data: Hex }];
          const decoded = decodeFunctionData({ abi: multicall3Abi, data: call.data });
          if (decoded.functionName !== "aggregate3") throw new Error("unexpected multicall");
          return encodeFunctionResult({
            abi: multicall3Abi,
            functionName: "aggregate3",
            result: decoded.args[0].map(({ target, callData }) => {
              const returnData = ANSWERS.get(`${getAddress(target)}:${callData.slice(0, 10)}`);
              return returnData
                ? { success: true, returnData }
                : { success: false, returnData: "0x" as Hex };
            }),
          });
        },
      },
      { retryCount: 0 },
    ),
  });
  return { client, requests: () => requests };
}

function scanner(client: unknown, wsSubscription?: string) {
  return new PendingCandidateScanner(
    "[startup]",
    base.id,
    client as never,
    { fetchNearRiskCandidates: vi.fn(async () => []) } as never,
    [MARKET],
    { maxCandidates: 10, candidateRefreshMs: 60_000, wsSubscription } as never,
  );
}

const MARKET_PARAMS = {
  loanToken: getAddress(`0x${"0a".repeat(20)}`),
  collateralToken: getAddress(`0x${"0b".repeat(20)}`),
  oracle: ORACLE,
  irm: getAddress(`0x${"0c".repeat(20)}`),
  lltv: 860000000000000000n,
};

/** Starts with fake timers so in-place retry delays cost no wall-clock time. */
async function start(target: PendingCandidateScanner) {
  const started = target.start();
  const outcome = started.then(
    () => undefined,
    (error: unknown) => error,
  );
  await vi.advanceTimersByTimeAsync(10_000);
  target.stop();
  return outcome;
}

describe("PendingCandidateScanner startup", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "setInterval"] });
    mocks.fetchMarket.mockReset();
    mocks.fetchMarket.mockResolvedValue({ id: MARKET, params: MARKET_PARAMS });
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("skips oracle discovery when the trigger does not use pendingLogs filters", async () => {
    const rpc = discoveryClient();
    const target = scanner(rpc.client, "httpPolling");
    expect(await start(target)).toBeUndefined();
    // Production runs HTTP polling; these reads cost 1-2 minutes of startup there.
    expect(rpc.requests()).toBe(0);
    expect(target.getPendingLogFilters()).toEqual([]);
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining("skipped"));
  });

  it("derives oracle, feed and aggregator triggers in two requests", async () => {
    const rpc = discoveryClient();
    const target = scanner(rpc.client, "pendingLogs");
    expect(await start(target)).toBeUndefined();
    expect(rpc.requests()).toBe(2);
    const oracleFilter = target.getPendingLogFilters().find((f) => f.label === "oracle");
    expect(new Set(oracleFilter?.address as Address[])).toEqual(
      new Set([ORACLE, BASE_FEED, BASE_AGGREGATOR, QUOTE_ADAPTER]),
    );
    expect(console.warn).not.toHaveBeenCalled();
  });

  it("does not let an old startup overwrite the new generation's feed filters", async () => {
    let resolveOld!: (value: Hex) => void;
    const oldResponse = new Promise<Hex>((resolve) => {
      resolveOld = resolve;
    });
    const rpc = discoveryClient(0, oldResponse);
    const target = scanner(rpc.client, "pendingLogs");
    try {
      const oldStart = target.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(rpc.requests()).toBe(1);
      target.stop();
      await target.start();
      const currentFilters = target.getPendingLogFilters();
      expect(currentFilters.find((filter) => filter.label === "oracle")?.address).toContain(
        BASE_AGGREGATOR,
      );
      resolveOld(
        encodeFunctionResult({
          abi: multicall3Abi,
          functionName: "aggregate3",
          result: Array.from({ length: 6 }, () => ({ success: false, returnData: "0x" as Hex })),
        }),
      );
      await oldStart;
      expect(target.getPendingLogFilters()).toEqual(currentFilters);
      expect(vi.getTimerCount()).toBe(1);
    } finally {
      target.stop();
    }
  });

  it("does not let an old startup replace market definitions after stop/start", async () => {
    let resolveOld!: (value: unknown) => void;
    const oldMarket = new Promise((resolve) => {
      resolveOld = resolve;
    });
    mocks.fetchMarket.mockReturnValueOnce(oldMarket);
    const rpc = discoveryClient();
    const target = scanner(rpc.client, "pendingLogs");
    try {
      const oldStart = target.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(mocks.fetchMarket).toHaveBeenCalledOnce();
      target.stop();
      await target.start();
      const state = target as unknown as { marketDefinitions: Map<string, unknown> };
      const currentDefinitions = state.marketDefinitions;
      resolveOld({ id: MARKET, params: { ...MARKET_PARAMS, oracle: QUOTE_ADAPTER } });
      await oldStart;
      expect(state.marketDefinitions).toBe(currentDefinitions);
      expect(rpc.requests()).toBe(2);
      expect(vi.getTimerCount()).toBe(1);
    } finally {
      target.stop();
    }
  });

  it("retries a timed-out discovery request instead of silently dropping feeds", async () => {
    // 2026-09-24 05:07: one timed-out read left 13 of 14 trigger addresses.
    const rpc = discoveryClient(1);
    const target = scanner(rpc.client, "pendingLogs");
    expect(await start(target)).toBeUndefined();
    expect(rpc.requests()).toBe(3);
    const oracleFilter = target.getPendingLogFilters().find((f) => f.label === "oracle");
    expect(oracleFilter?.address).toHaveLength(4);
    expect(console.warn).not.toHaveBeenCalled();
  });

  it("starts with the oracle itself and says so when discovery keeps failing", async () => {
    const rpc = discoveryClient(Number.POSITIVE_INFINITY);
    const target = scanner(rpc.client, "pendingLogs");
    expect(await start(target)).toBeUndefined();
    expect(rpc.requests()).toBe(3);
    const oracleFilter = target.getPendingLogFilters().find((f) => f.label === "oracle");
    expect(oracleFilter?.address).toEqual([ORACLE]);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("incomplete"));
  });

  it("retries a timed-out market definition read in place", async () => {
    mocks.fetchMarket
      .mockRejectedValueOnce(new TimeoutError({ body: {}, url: "https://slow-rpc.invalid" }))
      .mockResolvedValueOnce({ id: MARKET, params: MARKET_PARAMS });
    const target = scanner(discoveryClient().client, "httpPolling");
    expect(await start(target)).toBeUndefined();
    expect(mocks.fetchMarket).toHaveBeenCalledTimes(2);
  });

  it("fails at once on a contract error, which a retry cannot fix", async () => {
    mocks.fetchMarket.mockRejectedValue(new Error("execution reverted"));
    const target = scanner(discoveryClient().client, "httpPolling");
    expect(await start(target)).toBeInstanceOf(Error);
    expect(mocks.fetchMarket).toHaveBeenCalledTimes(1);
  });

  it("gives up after three timed-out market reads so the launch retry takes over", async () => {
    mocks.fetchMarket.mockRejectedValue(
      new TimeoutError({ body: {}, url: "https://slow-rpc.invalid" }),
    );
    const target = scanner(discoveryClient().client, "httpPolling");
    expect(await start(target)).toBeInstanceOf(TimeoutError);
    expect(mocks.fetchMarket).toHaveBeenCalledTimes(3);
  });
});
