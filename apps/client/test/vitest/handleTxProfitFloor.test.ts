import { executorAbi } from "executooor-viem";
import {
  decodeFunctionData,
  encodeAbiParameters,
  encodeErrorResult,
  type Address,
  type Hex,
} from "viem";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const actionMocks = vi.hoisted(() => ({
  getBalance: vi.fn(),
  simulateBlocks: vi.fn(),
}));

vi.mock("viem/actions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("viem/actions")>()),
  getBalance: actionMocks.getBalance,
  simulateBlocks: actionMocks.simulateBlocks,
}));

import { LiquidationBot } from "../../src/bot.js";
import { ExecutionLease } from "../../src/utils/executionLease.js";
import { PendingHeadTracker } from "../../src/utils/pendingFreshness.js";

const LOAN = "0x1111111111111111111111111111111111111111" as Address;
const W_NATIVE = "0x2222222222222222222222222222222222222222" as Address;
const EXECUTOR = "0x3333333333333333333333333333333333333333" as Address;
const TREASURY = "0x4444444444444444444444444444444444444444" as Address;
const EOA = "0x5555555555555555555555555555555555555555" as Address;
const TX_HASH = `0x${"ab".repeat(32)}`;
const SERIALIZED_TX = "0x02deadbeef" as Hex;
const INITIAL_SEIZED_ASSETS = 1_000n;
const panicAbi = [
  {
    type: "error",
    name: "Panic",
    inputs: [{ name: "code", type: "uint256" }],
  },
] as const;

type CallsBuilder = (seizedAssets: bigint, floor: bigint) => Promise<Hex[] | undefined>;

interface HandleTxTarget {
  handleTx(
    encoder: { address: Address },
    calls: Hex[],
    marketParams: { loanToken: Address },
    blockTag: undefined,
    rebuildCalls: CallsBuilder,
    initialSeizedAssets: bigint,
    initialProfitFloorAssets: bigint,
    timing?: undefined,
    lease?: ExecutionLease,
  ): Promise<{ kind: string; reason?: string }>;
}

function callsForFloor(floor: bigint): Hex[] {
  return [encodeAbiParameters([{ type: "uint256" }], [floor])];
}

function simulatedBlock(grossProfitAssets: bigint, gasUsed = 100n) {
  return [
    {
      number: 101n,
      timestamp: BigInt(Math.floor(Date.now() / 1_000)),
      calls: [
        { status: "success", result: 0n },
        { status: "success", result: 0n },
        { status: "success", gasUsed },
        { status: "success", result: grossProfitAssets },
        { status: "success", result: 0n },
      ],
    },
  ];
}

function failedSimulation(data: Hex, message = "execution reverted") {
  return [
    {
      number: 101n,
      timestamp: BigInt(Math.floor(Date.now() / 1_000)),
      calls: [
        { status: "success", result: 0n },
        { status: "success", result: 0n },
        { status: "failure", data, error: new Error(message), gasUsed: 100n },
        { status: "success", result: 0n },
        { status: "success", result: 0n },
      ],
    },
  ];
}

function panicData(code: bigint) {
  return encodeErrorResult({
    abi: panicAbi,
    errorName: "Panic",
    args: [code],
  });
}

function makeHarness(estimatedFees: bigint[], grossProfitAssets: bigint) {
  const signTransaction = vi.fn().mockResolvedValue(SERIALIZED_TX);
  const broadcast = vi.fn().mockResolvedValue({
    hash: TX_HASH,
    endpointIndex: 0,
    latencyMs: 1,
  });
  const commit = vi.fn();
  const reserveSubmissionNonce = vi.fn().mockResolvedValue(7);
  const estimateBaseFee = vi
    .fn()
    .mockImplementation(async () => estimatedFees.shift() ?? estimatedFees.at(-1) ?? 0n);

  const bot: HandleTxTarget & Record<string, unknown> = Object.create(LiquidationBot.prototype);
  Object.assign(bot, {
    logTag: "[handleTx-test]",
    chainId: 8453,
    client: {
      account: {
        address: EOA,
        signTransaction,
      },
    },
    wNative: W_NATIVE,
    treasuryAddress: TREASURY,
    safety: {
      liveTrading: true,
      maxRepayUsd: 2_500,
      minNetProfitUsd: 0,
      maxGasUsd: 10,
      allowedAssets: [LOAN, W_NATIVE],
    },
    pricers: [{}],
    priceCacheMs: 60_000,
    usdPriceCache: new Map([
      [LOAN.toLowerCase(), { price: 1, fetchedAt: Date.now() }],
      [W_NATIVE.toLowerCase(), { price: 1, fetchedAt: Date.now() }],
    ]),
    decimalsCache: new Map([
      [LOAN.toLowerCase(), 6],
      [W_NATIVE.toLowerCase(), 6],
    ]),
    feeQuote: undefined,
    submissionNonce: {
      isPaused: () => false,
      commit,
    },
    broadcaster: {
      endpointCount: 1,
      broadcast,
    },
    getFeeQuote: vi.fn().mockResolvedValue({
      suggestedPriorityFeePerGas: 1n,
      maxPriorityFeePerGas: 1n,
      maxFeePerGas: 2n,
      fetchedAt: Date.now(),
    }),
    estimateBaseFeeFromPendingSimulation: estimateBaseFee,
    reserveSubmissionNonce,
    // Object.create skips the constructor, so every field handleTx reads is set here.
    pendingHeadTracker: new PendingHeadTracker(),
    maxPendingLagSeconds: 3n,
    pendingFreshnessAttempts: 3,
    pendingBlockTolerance: 1n,
  });

  actionMocks.simulateBlocks.mockImplementation(async () => simulatedBlock(grossProfitAssets));

  return {
    bot,
    signTransaction,
    broadcast,
    commit,
    reserveSubmissionNonce,
    estimateBaseFee,
  };
}

async function handleTx(
  bot: HandleTxTarget,
  initialCalls: Hex[],
  rebuildCalls: CallsBuilder,
  lease?: ExecutionLease,
) {
  return bot.handleTx(
    { address: EXECUTOR },
    initialCalls,
    { loanToken: LOAN },
    undefined,
    rebuildCalls,
    INITIAL_SEIZED_ASSETS,
    1n,
    undefined,
    lease,
  );
}

describe("handleTx dynamic atomic profit floor wiring", () => {
  beforeEach(() => {
    actionMocks.simulateBlocks.mockReset();
    actionMocks.getBalance.mockReset().mockResolvedValue(10n ** 18n);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each(["simulation", "nonce", "signing"] as const)(
    "never delivers a cancelled execution when %s completes late",
    async (stage) => {
      const h = makeHarness([20_000n, 20_000n], 30_000n);
      const lease = new ExecutionLease(Infinity);
      if (stage === "simulation") {
        actionMocks.simulateBlocks.mockImplementation(async () => {
          lease.cancel("watchdog expired");
          return simulatedBlock(30_000n);
        });
      } else if (stage === "nonce") {
        h.reserveSubmissionNonce.mockImplementation(async () => {
          lease.cancel("watchdog expired");
          return 7;
        });
      } else {
        h.signTransaction.mockImplementation(async () => {
          lease.cancel("watchdog expired");
          return SERIALIZED_TX;
        });
      }
      await expect(
        handleTx(h.bot, callsForFloor(1n), async (_size, floor) => callsForFloor(floor), lease),
      ).rejects.toThrow("watchdog expired");
      expect(h.broadcast).not.toHaveBeenCalled();
      expect(h.commit).not.toHaveBeenCalled();
      if (stage !== "signing") expect(h.signTransaction).not.toHaveBeenCalled();
      expect(lease.submissionStarted).toBe(stage !== "simulation");
      expect(lease.safeToDetach).toBe(stage === "simulation");
    },
  );

  it("skips an unfunded simulated transaction before reserving a nonce or signing", async () => {
    actionMocks.getBalance.mockResolvedValue(0n);
    const h = makeHarness([100n, 100n], 1_000_000n);
    const rebuild = vi.fn(async (_size: bigint, floor: bigint) => callsForFloor(floor));
    expect(await handleTx(h.bot, callsForFloor(1n), rebuild)).toMatchObject({
      kind: "skipped",
      reason: expect.stringContaining("gas funding insufficient"),
    });
    expect(h.reserveSubmissionNonce).not.toHaveBeenCalled();
    expect(h.signTransaction).not.toHaveBeenCalled();
    expect(h.broadcast).not.toHaveBeenCalled();
  });

  it("passes an active execution lease through the final submit boundary", async () => {
    const h = makeHarness([20_000n, 20_000n], 30_000n);
    const lease = new ExecutionLease(Infinity);
    await expect(
      handleTx(h.bot, callsForFloor(1n), async (_size, floor) => callsForFloor(floor), lease),
    ).resolves.toMatchObject({ kind: "submitted" });
    expect(lease.submissionStarted).toBe(true);
    expect(h.signTransaction).toHaveBeenCalledOnce();
    expect(h.broadcast).toHaveBeenCalledOnce();
  });

  it.each(["missing", "old-timestamp", "old-block"] as const)(
    "never signs a profitable LIVE simulation with %s metadata",
    async (kind) => {
      const harness = makeHarness([20_000n, 20_000n], 30_000n);
      if (kind === "old-block") {
        (harness.bot.pendingHeadTracker as PendingHeadTracker).observe(110n);
      }
      actionMocks.simulateBlocks.mockImplementation(async () => {
        const result = simulatedBlock(30_000n);
        if (kind === "missing") return [{ calls: result[0]!.calls }];
        if (kind === "old-timestamp") result[0]!.timestamp -= 60n;
        return result;
      });
      const outcome = await handleTx(harness.bot, callsForFloor(1n), async (_size, floor) =>
        callsForFloor(floor),
      );
      expect(outcome).toMatchObject({ kind: "skipped", reason: expect.stringContaining("stale") });
      expect(harness.reserveSubmissionNonce).not.toHaveBeenCalled();
      expect(harness.signTransaction).not.toHaveBeenCalled();
      expect(harness.broadcast).not.toHaveBeenCalled();
      expect(harness.commit).not.toHaveBeenCalled();
    },
  );

  it.each(["nonce", "signing"] as const)(
    "does not broadcast when a fresh simulation expires during %s",
    async (stage) => {
      const harness = makeHarness([20_000n, 20_000n], 30_000n);
      let now = Date.now();
      vi.spyOn(Date, "now").mockImplementation(() => now);
      const delay = () => {
        now += 10_000;
      };
      if (stage === "nonce") {
        harness.reserveSubmissionNonce.mockImplementation(async () => {
          delay();
          return 7;
        });
      } else {
        harness.signTransaction.mockImplementation(async () => {
          delay();
          return SERIALIZED_TX;
        });
      }
      const outcome = await handleTx(harness.bot, callsForFloor(1n), async (_size, floor) =>
        callsForFloor(floor),
      );
      expect(outcome).toMatchObject({ kind: "skipped", reason: expect.stringContaining("stale") });
      expect(harness.broadcast).not.toHaveBeenCalled();
      expect(harness.commit).not.toHaveBeenCalled();
      if (stage === "nonce") expect(harness.signTransaction).not.toHaveBeenCalled();
    },
  );

  it("overlaps fee reads with each simulation without skipping the final floor simulation", async () => {
    vi.useFakeTimers();
    const harness = makeHarness([20_000n, 20_000n], 20_001n);
    const getFeeQuote = vi.fn(
      () =>
        new Promise((resolve) =>
          setTimeout(() => {
            resolve({
              suggestedPriorityFeePerGas: 1n,
              maxPriorityFeePerGas: 1n,
              maxFeePerGas: 2n,
              fetchedAt: Date.now(),
            });
          }, 100),
        ),
    );
    Object.assign(harness.bot, { getFeeQuote });
    actionMocks.simulateBlocks.mockImplementation(
      () =>
        new Promise((resolve) =>
          setTimeout(() => {
            resolve(simulatedBlock(20_001n));
          }, 200),
        ),
    );
    const start = Date.now();
    const result = handleTx(harness.bot, callsForFloor(1n), async (_size, floor) =>
      callsForFloor(floor),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(getFeeQuote).toHaveBeenCalledOnce();
    expect(actionMocks.simulateBlocks).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(199);
    expect(harness.estimateBaseFee).not.toHaveBeenCalled();
    expect(harness.signTransaction).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(201);
    await expect(result).resolves.toMatchObject({ kind: "submitted" });
    // The former serialized sequence cost 2 * (200 + 100) = 600 ms.
    expect(Date.now() - start).toBe(400);
    expect(actionMocks.simulateBlocks).toHaveBeenCalledTimes(2);
    expect(harness.signTransaction).toHaveBeenCalledOnce();
  });

  it("returns a healthy simulation failure without waiting for a speculative fee and handles its rejection", async () => {
    const harness = makeHarness([20_000n], 20_001n);
    let rejectFee!: (error: unknown) => void;
    const getFeeQuote = vi.fn(
      () =>
        new Promise((_resolve, reject) => {
          rejectFee = reject;
        }),
    );
    Object.assign(harness.bot, { getFeeQuote });
    actionMocks.simulateBlocks.mockResolvedValue(failedSimulation("0x", "position is healthy"));
    const result = await handleTx(harness.bot, callsForFloor(1n), async () => callsForFloor(1n));
    expect(result).toMatchObject({ kind: "skipped", reason: expect.stringContaining("healthy") });
    rejectFee(new Error("late fee timeout"));
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(harness.estimateBaseFee).not.toHaveBeenCalled();
    expect(harness.signTransaction).not.toHaveBeenCalled();
    expect(harness.broadcast).not.toHaveBeenCalled();
  });

  it("still fails closed when fee prefetch and the final fee read both fail", async () => {
    const harness = makeHarness([20_000n], 20_001n);
    const getFeeQuote = vi.fn().mockRejectedValue(new Error("fee provider unavailable"));
    Object.assign(harness.bot, { getFeeQuote });
    const result = await handleTx(harness.bot, callsForFloor(1n), async () => callsForFloor(1n));
    expect(result).toMatchObject({
      kind: "skipped",
      reason: expect.stringContaining("fee provider unavailable"),
    });
    expect(getFeeQuote).toHaveBeenCalledTimes(2);
    expect(harness.signTransaction).not.toHaveBeenCalled();
    expect(harness.broadcast).not.toHaveBeenCalled();
  });

  it("does not retain a prefetched fee quote beyond the normal TTL during a slow simulation", async () => {
    vi.useFakeTimers();
    const harness = makeHarness([20_000n, 20_000n], 20_001n);
    const getFeeQuote = vi.fn().mockImplementation(async () => ({
      suggestedPriorityFeePerGas: 1n,
      maxPriorityFeePerGas: 1n,
      maxFeePerGas: BigInt(getFeeQuote.mock.calls.length),
      fetchedAt: Date.now(),
    }));
    Object.assign(harness.bot, { getFeeQuote });
    actionMocks.simulateBlocks.mockImplementationOnce(
      () =>
        new Promise((resolve) =>
          setTimeout(() => {
            resolve(simulatedBlock(20_001n));
          }, 4_001),
        ),
    );
    const result = handleTx(harness.bot, callsForFloor(1n), async (_size, floor) =>
      callsForFloor(floor),
    );
    await vi.advanceTimersByTimeAsync(4_001);
    await expect(result).resolves.toMatchObject({ kind: "submitted" });
    expect(getFeeQuote).toHaveBeenCalledTimes(3);
    expect(harness.estimateBaseFee).toHaveBeenNthCalledWith(
      1,
      EXECUTOR,
      expect.any(String),
      120n,
      expect.objectContaining({ maxFeePerGas: 2n }),
    );
    expect(harness.signTransaction.mock.calls[0]?.[0].maxFeePerGas).toBe(3n);
  });

  it("rebuilds floor=fee+1 and signs/broadcasts only the rebuilt calldata", async () => {
    const harness = makeHarness([20_000n, 20_000n], 20_001n);
    const initialCalls = callsForFloor(1n);
    const finalCalls = callsForFloor(20_001n);
    const rebuildCalls = vi.fn(async (_seizedAssets: bigint, floor: bigint) =>
      callsForFloor(floor),
    );

    const outcome = await handleTx(harness.bot, initialCalls, rebuildCalls);

    expect(outcome.kind).toBe("submitted");
    expect(rebuildCalls).toHaveBeenCalledTimes(1);
    expect(rebuildCalls).toHaveBeenCalledWith(INITIAL_SEIZED_ASSETS, 20_001n);
    expect(actionMocks.simulateBlocks).toHaveBeenCalledTimes(2);

    const secondSimulationCalls = actionMocks.simulateBlocks.mock.calls[1]![1].blocks[0].calls[2]
      .args[0] as Hex[];
    expect(secondSimulationCalls).toEqual(finalCalls);

    expect(harness.signTransaction).toHaveBeenCalledTimes(1);
    const signedData = harness.signTransaction.mock.calls[0]![0].data as Hex;
    const decoded = decodeFunctionData({ abi: executorAbi, data: signedData });
    expect(decoded.functionName).toBe("exec_606BaXt");
    expect(decoded.args[0]).toEqual(finalCalls);

    expect(harness.broadcast).toHaveBeenCalledOnce();
    expect(harness.broadcast).toHaveBeenCalledWith(SERIALIZED_TX);
    expect(harness.reserveSubmissionNonce).toHaveBeenCalledOnce();
    expect(harness.commit).toHaveBeenCalledWith(7);
  });

  it("keeps the pending timestamp node-controlled and still broadcasts live", async () => {
    // Regression for the missed Base liquidation on 2026-08-26: the pending
    // state already contained an oracle update at T, while the local wall clock
    // was still at T-1. Overriding the simulation timestamp with Date.now()
    // moved block.timestamp backwards and made Morpho's accrual underflow.
    const pendingTimestamp = 2_000_000_001n;
    vi.spyOn(Date, "now").mockReturnValue(Number(pendingTimestamp - 1n) * 1_000);

    const harness = makeHarness([20_000n, 20_000n], 20_001n);
    const rebuildCalls = vi.fn(async (_seizedAssets: bigint, floor: bigint) =>
      callsForFloor(floor),
    );

    const outcome = await handleTx(harness.bot, callsForFloor(1n), rebuildCalls);

    expect(outcome.kind).toBe("submitted");
    expect(actionMocks.simulateBlocks).toHaveBeenCalledTimes(2);
    for (const simulationCall of actionMocks.simulateBlocks.mock.calls) {
      const options = simulationCall[1];
      expect(options.blockTag).toBe("pending");
      expect(options.blocks[0].blockOverrides).toBeUndefined();
    }
    expect(harness.signTransaction).toHaveBeenCalledOnce();
    expect(harness.broadcast).toHaveBeenCalledOnce();
    expect(harness.commit).toHaveBeenCalledWith(7);
  });

  it.each([20_000n, 19_999n])(
    "rejects gross=%s when fee is 20000 without signing",
    async (grossProfitAssets) => {
      const harness = makeHarness([20_000n], grossProfitAssets);
      const rebuildCalls = vi.fn(async (_seizedAssets: bigint, floor: bigint) =>
        callsForFloor(floor),
      );

      const outcome = await handleTx(harness.bot, callsForFloor(1n), rebuildCalls);

      expect(outcome).toMatchObject({
        kind: "skipped",
        reason: expect.stringContaining("below dynamic floor 20001"),
      });
      expect(rebuildCalls).not.toHaveBeenCalled();
      expect(harness.signTransaction).not.toHaveBeenCalled();
      expect(harness.broadcast).not.toHaveBeenCalled();
      expect(harness.reserveSubmissionNonce).not.toHaveBeenCalled();
    },
  );

  it("fails closed without signing when the required floor still rises on round three", async () => {
    const harness = makeHarness([20_000n, 30_000n, 40_000n], 100_000n);
    const rebuildCalls = vi.fn(async (_seizedAssets: bigint, floor: bigint) =>
      callsForFloor(floor),
    );

    const outcome = await handleTx(harness.bot, callsForFloor(1n), rebuildCalls);

    expect(outcome).toEqual({
      kind: "skipped",
      reason: "dynamic profit floor did not converge",
    });
    expect(actionMocks.simulateBlocks).toHaveBeenCalledTimes(3);
    // Each rebuild pads the required floor by 10% (well inside half the margin).
    expect(rebuildCalls.mock.calls).toEqual([
      [INITIAL_SEIZED_ASSETS, 22_001n],
      [INITIAL_SEIZED_ASSETS, 33_001n],
    ]);
    expect(harness.estimateBaseFee).toHaveBeenCalledTimes(3);
    expect(harness.signTransaction).not.toHaveBeenCalled();
    expect(harness.broadcast).not.toHaveBeenCalled();
    expect(harness.reserveSubmissionNonce).not.toHaveBeenCalled();
  });

  it("absorbs the fee creeping up after the rebuild instead of rebuilding again", async () => {
    // Production 2026-09-15: the floor rose 76345 -> 77144 between rounds, so an
    // exact-floor rebuild needed a second rebuild and a third simulation.
    const harness = makeHarness([20_000n, 21_000n], 100_000n);
    const rebuildCalls = vi.fn(async (_seizedAssets: bigint, floor: bigint) =>
      callsForFloor(floor),
    );

    const outcome = await handleTx(harness.bot, callsForFloor(1n), rebuildCalls);

    expect(outcome.kind).toBe("submitted");
    expect(actionMocks.simulateBlocks).toHaveBeenCalledTimes(2);
    expect(rebuildCalls.mock.calls).toEqual([[INITIAL_SEIZED_ASSETS, 22_001n]]);
    const signedData = harness.signTransaction.mock.calls[0]![0].data as Hex;
    const decoded = decodeFunctionData({ abi: executorAbi, data: signedData });
    expect(decoded.args[0]).toEqual(callsForFloor(22_001n));
  });

  it("never pads the rebuilt floor past half of the simulated margin", async () => {
    const harness = makeHarness([20_000n, 20_000n], 20_401n);
    const rebuildCalls = vi.fn(async (_seizedAssets: bigint, floor: bigint) =>
      callsForFloor(floor),
    );

    const outcome = await handleTx(harness.bot, callsForFloor(1n), rebuildCalls);

    expect(outcome.kind).toBe("submitted");
    // required 20001, margin 400: the pad stops at 200, leaving 200 for drift.
    expect(rebuildCalls.mock.calls).toEqual([[INITIAL_SEIZED_ASSETS, 20_201n]]);
  });

  it("keeps the floor rebuild available after two panic 0x11 resizes", async () => {
    const harness = makeHarness([20_000n, 20_000n], 20_001n);
    actionMocks.simulateBlocks
      .mockResolvedValueOnce(failedSimulation(panicData(17n)))
      .mockResolvedValueOnce(failedSimulation(panicData(17n)))
      .mockResolvedValueOnce(simulatedBlock(20_001n))
      .mockResolvedValueOnce(simulatedBlock(20_001n));
    const rebuildCalls = vi.fn(async (seizedAssets: bigint, floor: bigint) => [
      encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }], [seizedAssets, floor]),
    ]);

    const outcome = await handleTx(harness.bot, callsForFloor(1n), rebuildCalls);

    expect(outcome.kind).toBe("submitted");
    expect(actionMocks.simulateBlocks).toHaveBeenCalledTimes(4);
    expect(rebuildCalls.mock.calls).toEqual([
      [700n, 1n],
      [490n, 1n],
      [490n, 20_001n],
    ]);
    expect(harness.signTransaction).toHaveBeenCalledOnce();
  });

  it("shrinks after panic 0x11 and keeps the smaller core for the dynamic floor", async () => {
    const harness = makeHarness([20_000n, 20_000n], 20_001n);
    actionMocks.simulateBlocks
      .mockResolvedValueOnce(failedSimulation(panicData(17n)))
      .mockResolvedValueOnce(simulatedBlock(20_001n))
      .mockResolvedValueOnce(simulatedBlock(20_001n));

    const callsForAttempt = (seizedAssets: bigint, floor: bigint) => [
      encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }], [seizedAssets, floor]),
    ];
    const rebuildCalls = vi.fn(async (seizedAssets: bigint, floor: bigint) =>
      callsForAttempt(seizedAssets, floor),
    );

    const outcome = await handleTx(
      harness.bot,
      callsForAttempt(INITIAL_SEIZED_ASSETS, 1n),
      rebuildCalls,
    );

    expect(outcome.kind).toBe("submitted");
    expect(actionMocks.simulateBlocks).toHaveBeenCalledTimes(3);
    expect(rebuildCalls.mock.calls).toEqual([
      [700n, 1n],
      [700n, 20_001n],
    ]);

    const signedData = harness.signTransaction.mock.calls[0]![0].data as Hex;
    const decoded = decodeFunctionData({ abi: executorAbi, data: signedData });
    expect(decoded.functionName).toBe("exec_606BaXt");
    expect(decoded.args[0]).toEqual(callsForAttempt(700n, 20_001n));
  });

  it.each([
    ["a different panic code", panicData(18n)],
    ["malformed revert data", "0xdeadbeef" as Hex],
  ])("does not resize for %s", async (_label, data) => {
    const harness = makeHarness([20_000n], 20_001n);
    actionMocks.simulateBlocks.mockResolvedValueOnce(failedSimulation(data));
    const rebuildCalls = vi.fn(async (_seizedAssets: bigint, floor: bigint) =>
      callsForFloor(floor),
    );

    const outcome = await handleTx(harness.bot, callsForFloor(1n), rebuildCalls);

    expect(outcome).toMatchObject({
      kind: "skipped",
      reason: expect.stringContaining("transaction simulation failed"),
    });
    expect(actionMocks.simulateBlocks).toHaveBeenCalledOnce();
    expect(rebuildCalls).not.toHaveBeenCalled();
    expect(harness.signTransaction).not.toHaveBeenCalled();
  });

  it("uses at most three simulations for repeated panic 0x11", async () => {
    const harness = makeHarness([20_000n], 20_001n);
    actionMocks.simulateBlocks.mockResolvedValue(failedSimulation(panicData(17n)));
    const rebuildCalls = vi.fn(async (_seizedAssets: bigint, floor: bigint) =>
      callsForFloor(floor),
    );

    const outcome = await handleTx(harness.bot, callsForFloor(1n), rebuildCalls);

    expect(outcome).toMatchObject({ kind: "skipped" });
    expect(actionMocks.simulateBlocks).toHaveBeenCalledTimes(3);
    expect(rebuildCalls.mock.calls).toEqual([
      [700n, 1n],
      [490n, 1n],
    ]);
    expect(harness.signTransaction).not.toHaveBeenCalled();
    expect(harness.broadcast).not.toHaveBeenCalled();
  });

  it.each([
    {
      label: "returns no calls",
      rebuild: async () => undefined,
      reason: "returned no executable calls",
    },
    {
      label: "throws",
      rebuild: async () => {
        throw new Error("route rebuild failed");
      },
      reason: "route rebuild failed",
    },
  ])("fails closed when a panic resize builder $label", async ({ rebuild, reason }) => {
    const harness = makeHarness([20_000n], 20_001n);
    actionMocks.simulateBlocks.mockResolvedValueOnce(failedSimulation(panicData(17n)));
    const rebuildCalls = vi.fn(rebuild);

    const outcome = await handleTx(harness.bot, callsForFloor(1n), rebuildCalls);

    expect(outcome).toMatchObject({
      kind: "skipped",
      reason: expect.stringContaining(reason),
    });
    expect(actionMocks.simulateBlocks).toHaveBeenCalledOnce();
    expect(rebuildCalls).toHaveBeenCalledWith(700n, 1n);
    expect(harness.signTransaction).not.toHaveBeenCalled();
    expect(harness.broadcast).not.toHaveBeenCalled();
  });
});

/** Adds the header fields a real eth_simulateV1 block carries. */
function withHeader<T extends Record<string, unknown>[]>(
  blocks: T,
  number: bigint,
  timestamp: bigint,
) {
  return blocks.map((block) => ({ ...block, number, timestamp })) as unknown as T;
}

describe("handleTx pending simulation freshness", () => {
  const nowSeconds = () => BigInt(Math.floor(Date.now() / 1_000));

  beforeEach(() => {
    actionMocks.simulateBlocks.mockReset();
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("re-simulates when a lagging backend answered and decides on the current state", async () => {
    const harness = makeHarness([20_000n], 20_001n);
    const now = nowSeconds();
    actionMocks.simulateBlocks
      // A backend four blocks behind: the position may already be liquidated there.
      .mockResolvedValueOnce(
        withHeader(failedSimulation("0x", "position is healthy"), 101n, now - 10n),
      )
      .mockResolvedValueOnce(withHeader(failedSimulation("0x", "position is healthy"), 106n, now));

    const outcome = await handleTx(harness.bot, callsForFloor(1n), async () => callsForFloor(1n));

    expect(actionMocks.simulateBlocks).toHaveBeenCalledTimes(2);
    expect(outcome.kind).toBe("skipped");
    // The simulated block sits on top of its base, so the base is what is recorded.
    expect((harness.bot.pendingHeadTracker as PendingHeadTracker).highestBlock).toBe(105n);
  });

  it("re-simulates on state older than a block the scanner already acted on", async () => {
    const harness = makeHarness([20_000n], 20_001n);
    (harness.bot.pendingHeadTracker as PendingHeadTracker).observe(120n);
    const now = nowSeconds();
    actionMocks.simulateBlocks
      // Timestamp looks current, but block 111 (base 110) predates block 120.
      .mockResolvedValueOnce(withHeader(failedSimulation("0x", "position is healthy"), 111n, now))
      .mockResolvedValueOnce(withHeader(failedSimulation("0x", "position is healthy"), 121n, now));

    await handleTx(harness.bot, callsForFloor(1n), async () => callsForFloor(1n));

    expect(actionMocks.simulateBlocks).toHaveBeenCalledTimes(2);
  });

  it("does not re-simulate when an explicit block tag pins the base state", async () => {
    const harness = makeHarness([20_000n], 20_001n);
    actionMocks.simulateBlocks.mockResolvedValue(
      withHeader(failedSimulation("0x", "position is healthy"), 101n, nowSeconds() - 60n),
    );

    await (
      harness.bot as unknown as { handleTx: (...args: unknown[]) => Promise<unknown> }
    ).handleTx(
      { address: EXECUTOR },
      callsForFloor(1n),
      { loanToken: LOAN },
      "latest",
      async () => callsForFloor(1n),
      INITIAL_SEIZED_ASSETS,
      1n,
    );

    expect(actionMocks.simulateBlocks).toHaveBeenCalledOnce();
  });

  it("proceeds with the newest simulation when every read in the budget is stale", async () => {
    const harness = makeHarness([20_000n], 20_001n);
    const now = nowSeconds();
    actionMocks.simulateBlocks
      .mockResolvedValueOnce(
        withHeader(failedSimulation("0x", "position is healthy"), 101n, now - 12n),
      )
      .mockResolvedValueOnce(
        withHeader(failedSimulation("0x", "position is healthy"), 104n, now - 6n),
      )
      .mockResolvedValueOnce(
        withHeader(failedSimulation("0x", "position is healthy"), 102n, now - 10n),
      );

    const outcome = await handleTx(harness.bot, callsForFloor(1n), async () => callsForFloor(1n));

    // Bounded: three reads, then a decision instead of an unbounded wait.
    expect(actionMocks.simulateBlocks).toHaveBeenCalledTimes(3);
    expect(outcome.kind).toBe("skipped");
    expect((harness.bot.pendingHeadTracker as PendingHeadTracker).highestBlock).toBe(103n);
  });
});
