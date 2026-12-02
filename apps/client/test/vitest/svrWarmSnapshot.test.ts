import { SVR_BASE as B } from "@morpho-blue-liquidation-bot/config/svrAtlas";
import {
  decodeFunctionData,
  encodeFunctionResult,
  HttpRequestError,
  zeroAddress,
  zeroHash,
} from "viem";
import { afterEach, describe, expect, it, vi } from "vitest";

import { SvrEngine, type EngineDeps } from "../../src/svr/engine.js";
import { parseAuction, solverAbi } from "../../src/svr/protocol.js";
import { quotePairAbi } from "../../src/svr/quotePair.js";
import { createSvrReadFetch } from "../../src/svr/readContext.js";
import { snapshotFailureDetails } from "../../src/svr/snapshotFailure.js";
import { SvrStrategy, type SvrClient } from "../../src/svr/strategy.js";

import { cfg, frame, signer, solver } from "./svrFixtures.js";

function setup(latency = 0) {
  const config = cfg("live");
  const block = {
    number: 100n,
    hash: zeroHash,
    parentHash: zeroHash,
    timestamp: BigInt(Math.floor(Date.now() / 1000)),
  };
  const wait = async <T>(v: T) => {
    if (latency) await new Promise((r) => setTimeout(r, latency));
    return v;
  };
  const client = {
    getBlock: vi.fn(async () => wait(block)),
    readContract: vi.fn(async (x: { functionName: string }) => {
      const values: Record<string, unknown> = {
        idToMarketParams: [B.usdc, B.collateral, B.oracle, B.irm, B.lltv],
        market: [
          2000000000n,
          2000000000000000n,
          1000000000n,
          1000000000000000n,
          block.timestamp,
          0n,
        ],
        latestRoundData: [1n, 200000000n, block.timestamp, block.timestamp, 1n],
        price: 200000000n * 10n ** 28n,
        aggregator: B.aggregator,
        borrowRateView: 0n,
      };
      if (!(x.functionName in values)) throw new Error("unexpected-call");
      return wait(values[x.functionName]);
    }),
    multicall: vi.fn(async (x: { contracts: { functionName: string }[] }) =>
      wait([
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
    ),
    simulateContract: vi.fn(async (x: { args: [string, bigint] }) =>
      wait({
        result: [
          x.args[0] === config.collateralToLoanPath ? 1100000000n : 1000000000000000n,
          [],
          [],
          100000n,
        ],
      }),
    ),
    call: vi.fn(async (request: { code?: string }) =>
      wait({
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
      }),
    ),
  };
  const log = vi.fn(),
    strategy = new SvrStrategy(config, client as unknown as SvrClient, log);
  strategy.candidates = [signer];
  strategy.candidateAt = Date.now();
  return { strategy, client, block, log, config, wait };
}
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("SVR warmed pinned snapshots", () => {
  it("moves market/position reads outside auctions but retains quotes, forecast and canonical-block check", async () => {
    const { strategy, client, log } = setup();
    await strategy.refreshSnapshot();
    client.getBlock.mockClear();
    client.readContract.mockClear();
    client.multicall.mockClear();
    const p = await strategy.prepare(parseAuction(frame())!);
    expect(p?.borrower).toBe(signer);
    expect(client.readContract).not.toHaveBeenCalled();
    expect(client.multicall).not.toHaveBeenCalled();
    expect(client.simulateContract).not.toHaveBeenCalled();
    expect(client.call).toHaveBeenCalledTimes(2);
    expect(client.getBlock).toHaveBeenCalledWith({ blockNumber: 100n });
    expect(log).toHaveBeenCalledWith("snapshot-used", expect.objectContaining({ warmed: true }));
  });
  it("does not refresh identical state repeatedly within the same canonical block", async () => {
    const { strategy, client } = setup();
    await strategy.refreshSnapshot();
    client.readContract.mockClear();
    client.multicall.mockClear();
    await strategy.refreshSnapshot();
    expect(client.readContract).not.toHaveBeenCalled();
    expect(client.multicall).not.toHaveBeenCalled();
  });
  it("does not remap warmed positions to a newly refreshed address list", async () => {
    const { strategy, client } = setup();
    await strategy.refreshSnapshot();
    strategy.candidates = [solver];
    const p = await strategy.prepare(parseAuction(frame())!);
    expect(p?.borrower).toBe(signer);
    const request = client.call.mock.calls.find(([request]) => !request.code)![0] as {
      data: `0x${string}`;
    };
    expect(decodeFunctionData({ abi: solverAbi, data: request.data }).args[0].borrower).toBe(
      signer,
    );
  });
  it("cannot use a stale warmed block or stale candidate identity snapshot", async () => {
    vi.useFakeTimers();
    const { strategy, client } = setup();
    await strategy.refreshSnapshot();
    await vi.advanceTimersByTimeAsync(strategy.cfg.maxBlockAgeMs + 1000);
    await expect(strategy.prepare(parseAuction(frame())!)).rejects.toThrow("chain-head-stale");
    expect(client.simulateContract).not.toHaveBeenCalled();
  });
  it("rejects a reorg even when cached forecast state was fresh", async () => {
    const { strategy, client, block, log } = setup();
    await strategy.refreshSnapshot();
    client.getBlock.mockResolvedValue({
      ...block,
      hash: ("0x" + "a".repeat(64)) as typeof zeroHash,
    });
    expect(await strategy.prepare(parseAuction(frame())!)).toBeUndefined();
    expect(log).toHaveBeenCalledWith(
      "candidate-skipped",
      expect.objectContaining({ reason: "snapshot-reorg" }),
    );
  });
  it("cancellation prevents late quotes from scheduling further calls", async () => {
    const { strategy, client } = setup();
    await strategy.refreshSnapshot();
    let resolve!: (v: Awaited<ReturnType<typeof client.call>>) => void;
    client.call.mockImplementationOnce(
      () =>
        new Promise((r) => {
          resolve = r;
        }),
    );
    const control = new AbortController(),
      task = strategy.prepare(parseAuction(frame())!, undefined, control.signal);
    const outcome = expect(task).rejects.toThrow("expired-read");
    await vi.waitFor(() => {
      expect(client.call).toHaveBeenCalledOnce();
    });
    control.abort(new Error("expired-read"));
    await outcome;
    resolve({
      data: encodeFunctionResult({
        abi: quotePairAbi,
        functionName: "quotePair",
        result: [1100000000n, 1000000000000000n],
      }),
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(client.call).toHaveBeenCalledOnce();
  });
  it("stop cancels a hanging warmer and prevents late snapshot publication", async () => {
    const { strategy, client, log } = setup();
    let resolve!: (v: Awaited<ReturnType<typeof client.getBlock>>) => void;
    client.getBlock.mockImplementationOnce(
      () =>
        new Promise((r) => {
          resolve = r;
        }),
    );
    const warm = strategy.refreshSnapshot(),
      outcome = expect(warm).rejects.toThrow("svr-stopped");
    await vi.waitFor(() => {
      expect(client.getBlock).toHaveBeenCalledOnce();
    });
    strategy.stop();
    await outcome;
    resolve({
      number: 100n,
      hash: zeroHash,
      parentHash: zeroHash,
      timestamp: BigInt(Math.floor(Date.now() / 1000)),
    });
    await Promise.resolve();
    expect(client.readContract).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalledWith("snapshot-ready", expect.anything());
  });
  it("preserves economics: warmed small proceeds remain rejected rather than forced into a bid", async () => {
    const { strategy, client, log } = setup();
    await strategy.refreshSnapshot();
    client.call.mockResolvedValueOnce({
      data: encodeFunctionResult({
        abi: quotePairAbi,
        functionName: "quotePair",
        result: [1100000000n, 1n],
      }),
    });
    expect(await strategy.prepare(parseAuction(frame())!)).toBeUndefined();
    expect(client.call).toHaveBeenCalledOnce();
    expect(log).toHaveBeenCalledWith(
      "candidate-skipped",
      expect.objectContaining({ reason: "nonprofitable-after-costs" }),
    );
  });
  it("synthetic 250ms RTT: warmed full engine reaches mock submit within 1500ms; cold path expires", async () => {
    vi.useFakeTimers();
    async function run(warm: boolean) {
      const { strategy, client, block, config, log, wait } = setup(250);
      if (warm) {
        const task = strategy.refreshSnapshot();
        await vi.advanceTimersByTimeAsync(750);
        await task;
      }
      const deps: EngineDeps = {
        prepare: (a, s) => strategy.prepare(a, undefined, s),
        head: () => client.getBlock(),
        verify: () => wait(undefined),
        bonded: () => wait(10n ** 18n),
        authorized: () => wait(undefined),
        reserve: vi.fn(),
        sign: vi.fn(async () => "0x1234" as const),
        submit: vi.fn(async () => ({ accepted: true })),
        ready: () => true,
        log,
      };
      const started = Date.now(),
        task = new SvrEngine(config, deps).handle(frame(warm ? "warm" : "cold"));
      await vi.advanceTimersByTimeAsync(1500);
      await task;
      return { deps, log, elapsed: Date.now() - started, block };
    }
    const cold = await run(false);
    expect(cold.deps.submit).not.toHaveBeenCalled();
    const warm = await run(true);
    expect(warm.deps.submit).toHaveBeenCalledOnce();
    expect(warm.log).toHaveBeenCalledWith(
      "preparation-result",
      expect.objectContaining({ outcome: "candidate", elapsedMs: 500 }),
    );
  });
});

describe("SVR draft-validation handoff", () => {
  it("validates exactly the same calldata and bid while forecast is still in flight", async () => {
    const { strategy, client, block } = setup();
    await strategy.refreshSnapshot();
    let finish!: (value: Awaited<ReturnType<typeof client.call>>) => void;
    const original = await client.call({});
    const read = client.call.getMockImplementation()!;
    client.call.mockImplementation((request) =>
      request.code
        ? read(request)
        : new Promise((resolve) => {
            finish = resolve;
          }),
    );
    const validate = vi.fn(async () => {
      finish(original);
      return block;
    });
    const p = await strategy.prepare(parseAuction(frame())!, undefined, undefined, validate);
    expect(p).toBeDefined();
    expect(validate).toHaveBeenCalledWith({ data: p!.data, bid: p!.bid });
    strategy.stop();
  });
  it.each([0n, 1n])(
    "reuses verified head at offset %s as an exact canonical witness without another pinned read",
    async (offset) => {
      const { strategy, client, block } = setup();
      await strategy.refreshSnapshot();
      client.getBlock.mockClear();
      const p = await strategy.prepare(parseAuction(frame())!, undefined, undefined, async () => ({
        ...block,
        number: block.number + offset,
        parentHash: block.hash,
      }));
      expect(p).toBeDefined();
      expect(client.getBlock).not.toHaveBeenCalled();
    },
  );
  it.each(["void", "wrong-hash", "wrong-parent", "two-blocks-ahead"])(
    "rejects %s draft canonical evidence",
    async (kind) => {
      const { strategy, client, block, log } = setup();
      await strategy.refreshSnapshot();
      client.getBlock.mockClear();
      const other = ("0x" + "f".repeat(64)) as typeof zeroHash;
      const witness =
        kind === "void"
          ? undefined
          : {
              ...block,
              number:
                block.number +
                (kind === "wrong-parent" ? 1n : kind === "two-blocks-ahead" ? 2n : 0n),
              hash: kind === "wrong-hash" ? other : block.hash,
              parentHash: kind === "wrong-parent" ? other : block.hash,
            };
      const validate = (async () => witness) as import("../../src/svr/engine.js").DraftValidator;
      expect(
        await strategy.prepare(parseAuction(frame())!, undefined, undefined, validate),
      ).toBeUndefined();
      expect(client.getBlock).not.toHaveBeenCalled();
      expect(log).toHaveBeenCalledWith(
        "candidate-skipped",
        expect.objectContaining({ reason: "snapshot-reorg" }),
      );
    },
  );
  it("cannot produce a candidate whose live draft verification fails", async () => {
    const { strategy } = setup();
    await strategy.refreshSnapshot();
    const validate = vi.fn(async () => {
      throw Error("Solver EIP712 hash mismatch");
    });
    expect(
      await strategy.prepare(parseAuction(frame())!, undefined, undefined, validate),
    ).toBeUndefined();
    expect(validate).toHaveBeenCalledOnce();
    strategy.stop();
  });
});

describe("bounded snapshot RPC recovery", () => {
  const limited = (retryAfter?: string) =>
    new HttpRequestError({
      status: 429,
      url: "https://do-not-log.invalid/secret",
      headers: new Headers(retryAfter ? { "retry-after": retryAfter } : {}),
    });
  it("merges all nine fixed calls and positions into one strict same-block aggregate", async () => {
    const { strategy, client } = setup();
    strategy.candidates = [signer, solver];
    await strategy.refreshSnapshot();
    expect(client.multicall).toHaveBeenCalledOnce();
    expect(client.multicall).toHaveBeenCalledWith(
      expect.objectContaining({
        blockNumber: 100n,
        allowFailure: false,
        batchSize: 32768,
      }),
    );
    const request = client.multicall.mock.calls[0]![0];
    expect(request.contracts).toHaveLength(11);
    expect(request.contracts.slice(9)).toEqual([
      expect.objectContaining({ functionName: "position", args: [B.marketId, signer] }),
      expect.objectContaining({ functionName: "position", args: [B.marketId, solver] }),
    ]);
  });
  it("aborts all same-round residual HTTP when an aggregate rejects early", async () => {
    const { strategy, client } = setup();
    let siblingAborted = false;
    const signals: AbortSignal[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_input: unknown, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            const signal = init!.signal!;
            signals.push(signal);
            signal.addEventListener(
              "abort",
              () => {
                siblingAborted = true;
                reject(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
              },
              { once: true },
            );
          }),
      ),
    );
    const readFetch = createSvrReadFetch(3000);
    client.multicall.mockImplementationOnce(() => {
      const sibling = readFetch("https://fake.invalid/");
      return Promise.all([Promise.reject(limited()), sibling]) as never;
    });
    await expect(strategy.refreshSnapshot()).rejects.toThrow("HttpRequestError");
    expect(signals).toHaveLength(1);
    expect(signals[0]!.aborted).toBe(true);
    expect(siblingAborted).toBe(true);
    expect(client.readContract).not.toHaveBeenCalled();
  });
  it("has only one in-flight warmer and releases its slot after success", async () => {
    vi.useFakeTimers();
    const { strategy, client, block } = setup();
    let resolve!: (value: typeof block) => void;
    client.getBlock.mockImplementationOnce(
      () =>
        new Promise((r) => {
          resolve = r;
        }),
    );
    const first = strategy.refreshSnapshot();
    await Promise.resolve();
    await strategy.refreshSnapshot();
    expect(client.getBlock).toHaveBeenCalledOnce();
    resolve(block);
    await first;
    await vi.advanceTimersByTimeAsync(2000);
    await strategy.refreshSnapshot();
    expect(client.getBlock).toHaveBeenCalledTimes(2);
  });
  it("backs off 429 without timers, respects the gate, and resets after success", async () => {
    vi.useFakeTimers();
    const { strategy, client, block } = setup();
    client.multicall.mockRejectedValueOnce(limited());
    const failure = await strategy.refreshSnapshot().catch(snapshotFailureDetails);
    expect(failure).toMatchObject({
      kind: "rate-limited",
      stage: "snapshot-state",
      status: 429,
      backoffMs: 2000,
    });
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(1999);
    await strategy.refreshSnapshot();
    expect(client.getBlock).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    await strategy.refreshSnapshot();
    expect(client.getBlock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(2000);
    block.number++;
    block.timestamp = BigInt(Math.floor(Date.now() / 1000));
    client.multicall.mockRejectedValueOnce(limited());
    const afterSuccess = await strategy.refreshSnapshot().catch(snapshotFailureDetails);
    expect(afterSuccess).toMatchObject({ backoffMs: 2000 });
  });
  it("leaves cold auction reads independent of the background retry gate", async () => {
    const { strategy, client } = setup();
    client.multicall.mockRejectedValueOnce(limited("30"));
    await expect(strategy.refreshSnapshot()).rejects.toThrow();
    const result = await strategy.prepare(parseAuction(frame())!);
    expect(result).toBeDefined();
    expect(client.multicall).toHaveBeenCalledTimes(2);
  });
  it("does not extend stale snapshot lifetime while backing off", async () => {
    vi.useFakeTimers();
    const { strategy, client, block } = setup();
    await strategy.refreshSnapshot();
    await vi.advanceTimersByTimeAsync(2000);
    block.number++;
    client.multicall.mockRejectedValueOnce(limited("30"));
    await expect(strategy.refreshSnapshot()).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(strategy.cfg.maxBlockAgeMs + 1);
    client.call.mockClear();
    await expect(strategy.prepare(parseAuction(frame())!)).rejects.toThrow("chain-head-stale");
    expect(client.call).not.toHaveBeenCalled();
  });
  it("cannot publish a snapshot that became stale during its read", async () => {
    vi.useFakeTimers();
    const { strategy, client, block, log } = setup();
    block.timestamp -= 5n;
    client.readContract.mockImplementationOnce(async () => {
      await new Promise((r) => setTimeout(r, 1500));
      return 0n;
    });
    const task = strategy.refreshSnapshot();
    const outcome = expect(task).rejects.toThrow("chain-head-stale");
    await vi.advanceTimersByTimeAsync(1500);
    await outcome;
    expect(log).not.toHaveBeenCalledWith("snapshot-ready", expect.anything());
  });
  it("caps a long Retry-After at session end and never requests again at that deadline", async () => {
    vi.useFakeTimers();
    const { strategy, client } = setup();
    strategy.setWarmSessionDeadline(Date.now() + 5000);
    client.multicall.mockRejectedValueOnce(limited("999999999"));
    expect(await strategy.refreshSnapshot().catch(snapshotFailureDetails)).toMatchObject({
      backoffMs: 5000,
      retryAfterBeyondSession: true,
    });
    await vi.advanceTimersByTimeAsync(5000);
    await strategy.refreshSnapshot();
    await vi.advanceTimersByTimeAsync(5000);
    await strategy.refreshSnapshot();
    expect(client.getBlock).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });
  it("stop while in backoff cannot later issue another request", async () => {
    vi.useFakeTimers();
    const { strategy, client } = setup();
    client.multicall.mockRejectedValueOnce(limited());
    await expect(strategy.refreshSnapshot()).rejects.toThrow();
    strategy.stop();
    await vi.advanceTimersByTimeAsync(10000);
    await strategy.refreshSnapshot();
    expect(client.getBlock).toHaveBeenCalledOnce();
  });
  it("retains the exact 3-second overall deadline and rejects late results", async () => {
    vi.useFakeTimers();
    const { strategy, client, block, log } = setup();
    let resolve!: (value: typeof block) => void;
    client.getBlock.mockImplementationOnce(
      () =>
        new Promise((r) => {
          resolve = r;
        }),
    );
    const task = strategy.refreshSnapshot();
    const failure = task.catch(snapshotFailureDetails);
    await vi.advanceTimersByTimeAsync(3000);
    expect(await failure).toMatchObject({
      reason: "snapshot-read-deadline",
      kind: "timeout",
      stage: "head",
      elapsedMs: 3000,
      backoffMs: 1000,
    });
    resolve(block);
    await vi.advanceTimersByTimeAsync(0);
    expect(client.multicall).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalledWith("snapshot-ready", expect.anything());
    expect(vi.getTimerCount()).toBe(0);
  });
  it("keeps mapping and genuine revert failures visible rather than reporting successful recovery", async () => {
    const { strategy, client, log } = setup();
    const error = Object.assign(new Error("sensitive revert text"), {
      name: "ContractFunctionRevertedError",
    });
    client.multicall.mockRejectedValueOnce(error);
    expect(await strategy.refreshSnapshot().catch(snapshotFailureDetails)).toMatchObject({
      kind: "contract",
      stage: "snapshot-state",
      backoffMs: 0,
    });
    expect(log).not.toHaveBeenCalledWith("snapshot-ready", expect.anything());
  });
});

describe("snapshot success rate gate", () => {
  it("starts at most once per two seconds and does not log a gate skip as a fresh success", async () => {
    vi.useFakeTimers();
    const { strategy, client, log } = setup();
    await strategy.refreshSnapshot();
    const successCount = log.mock.calls.filter(([event]) => event === "snapshot-ready").length;
    await vi.advanceTimersByTimeAsync(1999);
    await strategy.refreshSnapshot();
    expect(client.getBlock).toHaveBeenCalledOnce();
    expect(log.mock.calls.filter(([event]) => event === "snapshot-ready")).toHaveLength(
      successCount,
    );
    await vi.advanceTimersByTimeAsync(1);
    await strategy.refreshSnapshot();
    expect(client.getBlock).toHaveBeenCalledTimes(2);
    expect(client.multicall).toHaveBeenCalledOnce(); // same hash fast path still reuses exact block state
    expect(vi.getTimerCount()).toBe(0);
  });
});

it("keeps a startup Retry-After beyond the session gated through its finalized end", async () => {
  vi.useFakeTimers();
  const { strategy, client } = setup();
  strategy.cfg.durationMs = 5000;
  client.multicall.mockRejectedValueOnce(
    new HttpRequestError({
      status: 429,
      url: "https://fake.invalid",
      headers: new Headers({ "retry-after": "60" }),
    }),
  );
  expect(await strategy.refreshSnapshot().catch(snapshotFailureDetails)).toMatchObject({
    backoffMs: 5000,
    retryAfterBeyondSession: true,
  });
  strategy.setWarmSessionDeadline(Date.now() + 6000);
  await vi.advanceTimersByTimeAsync(5000);
  await strategy.refreshSnapshot();
  await vi.advanceTimersByTimeAsync(999);
  await strategy.refreshSnapshot();
  await vi.advanceTimersByTimeAsync(1);
  await strategy.refreshSnapshot();
  expect(client.getBlock).toHaveBeenCalledOnce();
});

describe("optional snapshot-only client routing", () => {
  function split() {
    const primary = setup(),
      secondary = setup();
    const strategy = new SvrStrategy(
      primary.config,
      primary.client as unknown as SvrClient,
      primary.log,
      secondary.client as unknown as SvrClient,
    );
    strategy.candidates = [signer];
    strategy.candidateAt = Date.now();
    return { strategy, primary, secondary };
  }
  it("routes every warmer read to secondary and leaves quote/forecast/canonical on primary", async () => {
    const { strategy, primary, secondary } = split();
    await strategy.refreshSnapshot();
    expect(secondary.client.getBlock).toHaveBeenCalledOnce();
    expect(secondary.client.multicall).toHaveBeenCalledOnce();
    expect(secondary.client.readContract).toHaveBeenCalledWith(
      expect.objectContaining({ functionName: "borrowRateView", blockNumber: 100n }),
    );
    expect(primary.client.getBlock).not.toHaveBeenCalled();
    expect(primary.client.multicall).not.toHaveBeenCalled();
    expect(primary.client.readContract).not.toHaveBeenCalled();
    expect(await strategy.prepare(parseAuction(frame())!)).toBeDefined();
    expect(primary.client.call).toHaveBeenCalledTimes(2);
    expect(primary.client.getBlock).toHaveBeenCalledWith({ blockNumber: 100n });
    expect(secondary.client.call).not.toHaveBeenCalled();
  });
  it("routes a cold auction entirely through primary, never borrowing the background endpoint", async () => {
    const { strategy, primary, secondary } = split();
    expect(await strategy.prepare(parseAuction(frame())!)).toBeDefined();
    expect(primary.client.multicall).toHaveBeenCalledOnce();
    expect(primary.client.readContract).toHaveBeenCalledOnce();
    expect(primary.client.call).toHaveBeenCalledTimes(2);
    expect(secondary.client.getBlock).not.toHaveBeenCalled();
    expect(secondary.client.multicall).not.toHaveBeenCalled();
    expect(secondary.client.readContract).not.toHaveBeenCalled();
    expect(secondary.client.call).not.toHaveBeenCalled();
  });
  it("still rejects a secondary snapshot whose hash disagrees with primary canonical evidence", async () => {
    const { strategy, primary, secondary } = split();
    secondary.block.hash = ("0x" + "a".repeat(64)) as typeof zeroHash;
    await strategy.refreshSnapshot();
    expect(await strategy.prepare(parseAuction(frame())!)).toBeUndefined();
    expect(primary.log).toHaveBeenCalledWith(
      "candidate-skipped",
      expect.objectContaining({ reason: "snapshot-reorg" }),
    );
  });
});

describe("SVR execute-only fast preparation", () => {
  function fast(latency = 0) {
    const h = setup(latency);
    h.config.executionProfile = "bounded-fast";
    h.config.trial = {
      id: "fast-test",
      totalRiskWei: 10n ** 16n,
      allowGasLoss: true,
      maxAttempts: 0,
    };
    h.config.maxConcurrentAuctions = 0;
    return h;
  }
  it("replaces quote + forecast with one executable forecast and explicit canonical witness", async () => {
    const h = fast();
    await h.strategy.refreshSnapshot();
    h.client.call.mockClear();
    h.client.multicall.mockClear();
    const p = await h.strategy.prepare(parseAuction(frame())!);
    expect(p?.canonicalHash).toBe(zeroHash);
    expect(h.client.call).toHaveBeenCalledTimes(1);
    expect(h.client.call.mock.calls[0]![0]).not.toHaveProperty("code");
    expect(h.client.multicall).not.toHaveBeenCalled();
    expect(h.client.getBlock).toHaveBeenCalledWith({ blockNumber: 100n });
    const plan = decodeFunctionData({ abi: solverAbi, data: p!.data }).args[0];
    expect(plan.minLoanOut).toBe(1n);
    expect(plan.minNativeOut).toBe(h.config.minNetProfitWei);
    expect(p!.bid).toBeGreaterThan(0n);
  });
  it("two auctions join the same in-flight warmer instead of starting two cold reads", async () => {
    const h = fast(10);
    const warming = h.strategy.refreshSnapshot();
    const tasks = ["a", "b"].map((id) => h.strategy.prepare(parseAuction(frame(id))!));
    await warming;
    const results = await Promise.all(tasks);
    expect(results.every(Boolean)).toBe(true);
    expect(h.client.multicall).toHaveBeenCalledTimes(1);
    expect(
      h.log.mock.calls.filter(
        ([event, detail]) => event === "preparation-stage" && detail.stage === "cold-snapshot",
      ),
    ).toHaveLength(0);
  });
  it("at a controlled 600 ms RPC latency, fast mode submits at 600 ms while quoted mode misses 1500 ms", async () => {
    vi.useFakeTimers();
    const results: { profile: string; completedMs: number; submittedMs: number | null }[] = [];
    for (const profile of ["quoted", "bounded-fast"] as const) {
      vi.setSystemTime(new Date("2026-11-11T00:00:00Z"));
      const h = fast(600);
      h.config.executionProfile = profile;
      const warming = h.strategy.refreshSnapshot();
      await vi.advanceTimersByTimeAsync(1800);
      await warming;
      let submittedMs: number | null = null,
        completedMs = 0;
      const start = Date.now();
      const e = new SvrEngine(h.config, {
        prepare: (a, signal, validate) => h.strategy.prepare(a, undefined, signal, validate),
        head: () => h.client.getBlock(),
        verify: async () => {
          await h.wait(undefined);
        },
        bonded: () => h.wait(10n ** 18n),
        reserve: vi.fn(),
        authorized: async () => {},
        sign: async () => "0x",
        submit: async () => {
          submittedMs = Date.now() - start;
          return { mock: true };
        },
        ready: () => true,
        log: h.log,
      });
      const task = e.handle(frame()).then(() => {
        completedMs = Date.now() - start;
      });
      await vi.advanceTimersByTimeAsync(2000);
      await task;
      e.stop();
      h.strategy.stop();
      results.push({ profile, completedMs, submittedMs });
    }
    expect(results).toEqual([
      { profile: "quoted", completedMs: 1800, submittedMs: null },
      { profile: "bounded-fast", completedMs: 600, submittedMs: 600 },
    ]);
  });
  it("does not expire borrower addresses when their actual on-chain positions are freshly read", async () => {
    const h = fast();
    h.strategy.candidateAt = Date.now() - 86400000;
    await h.strategy.refreshSnapshot();
    expect((await h.strategy.prepare(parseAuction(frame())!))?.borrower).toBe(signer);
    expect(h.client.multicall).toHaveBeenCalledTimes(1);
    expect(h.log).toHaveBeenCalledWith(
      "snapshot-ready",
      expect.objectContaining({ candidateDiscoveryAgeMs: expect.any(Number) }),
    );
  });
  it("reports missing warm state honestly without misclassifying it as no candidate", async () => {
    const h = fast();
    await expect(h.strategy.prepare(parseAuction(frame())!)).rejects.toThrow("snapshot-not-ready");
    expect(h.client.multicall).not.toHaveBeenCalled();
    expect(h.client.call).not.toHaveBeenCalled();
  });
  it("still rejects canonical hash changes and execution reverts", async () => {
    const h = fast();
    await h.strategy.refreshSnapshot();
    h.client.getBlock.mockResolvedValue({
      ...h.block,
      hash: `0x${"ab".repeat(32)}` as typeof zeroHash,
    });
    expect(await h.strategy.prepare(parseAuction(frame())!)).toBeUndefined();
    expect(h.log).toHaveBeenCalledWith(
      "candidate-skipped",
      expect.objectContaining({ reason: "snapshot-reorg" }),
    );
    h.client.getBlock.mockResolvedValue(h.block);
    h.client.call.mockRejectedValue(new Error("position is healthy"));
    expect(await h.strategy.prepare(parseAuction(frame())!)).toBeUndefined();
  });
  it("retains the fee/risk ceiling even without quote RPCs", async () => {
    const h = fast();
    await h.strategy.refreshSnapshot();
    h.config.maxGasReserveWei = 1n;
    expect(await h.strategy.prepare(parseAuction(frame())!)).toBeUndefined();
    expect(h.log).toHaveBeenCalledWith(
      "candidate-skipped",
      expect.objectContaining({ reason: "gas-reserve-cap" }),
    );
  });
});
