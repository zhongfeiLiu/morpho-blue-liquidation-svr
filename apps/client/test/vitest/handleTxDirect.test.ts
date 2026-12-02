import { executorAbi } from "executooor-viem";
import { decodeFunctionData, encodeAbiParameters, type Address, type Hex } from "viem";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const actionMocks = vi.hoisted(() => ({
  getBalance: vi.fn(),
  simulateBlocks: vi.fn(),
  simulateContract: vi.fn(),
  estimateGas: vi.fn(),
  sendRawTransaction: vi.fn(),
}));

// The config package calls dotenv at import time; never load a real .env here.
vi.mock("dotenv", () => ({ default: { config: vi.fn() }, config: vi.fn() }));
vi.mock("viem/actions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("viem/actions")>()),
  getBalance: actionMocks.getBalance,
  simulateBlocks: actionMocks.simulateBlocks,
  simulateContract: actionMocks.simulateContract,
  estimateGas: actionMocks.estimateGas,
  sendRawTransaction: actionMocks.sendRawTransaction,
}));

import { runtimeSafetyConfig } from "../../../config/src/runtimeSafety.js";
import { LiquidationBot } from "../../src/bot.js";
import { ExecutionCancelledError, ExecutionLease } from "../../src/utils/executionLease.js";
import { PendingHeadTracker } from "../../src/utils/pendingFreshness.js";

const LOAN = "0x1111111111111111111111111111111111111111" as Address;
const W_NATIVE = "0x2222222222222222222222222222222222222222" as Address;
const EXECUTOR = "0x3333333333333333333333333333333333333333" as Address;
const TREASURY = "0x4444444444444444444444444444444444444444" as Address;
const EOA = "0x5555555555555555555555555555555555555555" as Address;
const MARKET: Hex = `0x${"66".repeat(32)}`;
const TX_HASH: Hex = `0x${"ab".repeat(32)}`;
const SERIALIZED_TX = "0x02deadbeef" as Hex;
const SEIZED = 1_000n;
const GAS = 800_000n;

interface Outcome {
  kind: string;
  reason?: string;
  metrics?: unknown;
  transactionId?: string;
  nonce?: number;
  direct?: {
    gasLimit: bigint;
    requiredFloorAssets: bigint;
    atomicFloorAssets: bigint;
  };
}

interface HarnessBot {
  safety: Record<string, unknown>;
  pricers: unknown[];
  flashbotAccount?: unknown;
  pendingHeadTracker: PendingHeadTracker;
  handleTx(...args: unknown[]): Promise<Outcome>;
  logOutcome(account: Address, marketId: Hex, outcome: Outcome): void;
}

interface RunOptions {
  lease?: ExecutionLease | null;
  meta?: { blockNumber: bigint; timestamp: bigint } | null;
}

const nowSeconds = () => BigInt(Math.floor(Date.now() / 1_000));
const callsForFloor = (floor: bigint): Hex[] => [
  encodeAbiParameters([{ type: "uint256" }], [floor]),
];
const quote = (fetchedAt = Date.now()) => ({
  suggestedPriorityFeePerGas: 1n,
  maxPriorityFeePerGas: 1n,
  maxFeePerGas: 2n,
  fetchedAt,
});

function floorOfTx(data: Hex) {
  const [calls] = decodeFunctionData({ abi: executorAbi, data }).args as unknown as [Hex[]];
  return BigInt(calls[0]!);
}

function makeHarness(
  opts: {
    live?: boolean;
    fees?: bigint[];
    safety?: Record<string, unknown>;
  } = {},
) {
  const fees = [...(opts.fees ?? [100_000n])];
  const paused = { value: false };
  const h = {
    paused,
    signTransaction: vi.fn().mockResolvedValue(SERIALIZED_TX),
    broadcast: vi.fn().mockResolvedValue({ hash: TX_HASH, endpointIndex: 0, latencyMs: 1 }),
    commit: vi.fn(),
    markUncertain: vi.fn(),
    reserveSubmissionNonce: vi.fn().mockResolvedValue(7),
    estimateBaseFee: vi.fn(async (..._args: unknown[]) =>
      fees.length > 1 ? fees.shift()! : fees[0]!,
    ),
    getFeeQuote: vi.fn(async () => quote()),
    rebuildCalls: vi.fn(async (_seized: bigint, floor: bigint) => callsForFloor(floor)),
    bot: Object.create(LiquidationBot.prototype) as HarnessBot,
  };
  // Object.create skips the constructor, so every field the tested paths read is set here.
  Object.assign(h.bot, {
    logTag: "[direct-test]",
    chainId: 8453,
    client: { account: { address: EOA, signTransaction: h.signTransaction } },
    wNative: W_NATIVE,
    treasuryAddress: TREASURY,
    safety: {
      liveTrading: opts.live ?? true,
      maxRepayUsd: 50,
      minNetProfitUsd: 0.25,
      maxGasUsd: 1,
      allowedAssets: [LOAN, W_NATIVE],
      executionMode: "direct",
      directGasLimit: GAS,
      ...opts.safety,
    },
    pricers: [{}],
    priceCacheMs: 60_000,
    usdPriceCache: new Map([
      [LOAN.toLowerCase(), { price: 1, fetchedAt: Date.now() }],
      [W_NATIVE.toLowerCase(), { price: 1, fetchedAt: Date.now() }],
    ]),
    priceRefreshes: new Map(),
    decimalsCache: new Map([
      [LOAN.toLowerCase(), 6],
      [W_NATIVE.toLowerCase(), 6],
    ]),
    decimalsRefreshes: new Map(),
    feeQuote: undefined,
    flashbotAccount: undefined,
    submissionNonce: {
      isPaused: () => paused.value,
      commit: h.commit,
      markUncertain: h.markUncertain,
    },
    broadcaster: { endpointCount: 1, broadcast: h.broadcast },
    getFeeQuote: h.getFeeQuote,
    estimateBaseFeeFromPendingSimulation: h.estimateBaseFee,
    reserveSubmissionNonce: h.reserveSubmissionNonce,
    pendingHeadTracker: new PendingHeadTracker(),
    maxPendingLagSeconds: 3n,
    pendingFreshnessAttempts: 3,
    pendingBlockTolerance: 1n,
  });
  return h;
}

type Harness = ReturnType<typeof makeHarness>;

function run(h: Harness, options: RunOptions = {}) {
  const lease =
    options.lease === null ? undefined : (options.lease ?? new ExecutionLease(Infinity));
  const meta =
    options.meta === null
      ? undefined
      : (options.meta ?? { blockNumber: 101n, timestamp: nowSeconds() });
  return h.bot.handleTx(
    { address: EXECUTOR },
    callsForFloor(1n),
    { loanToken: LOAN },
    "pending",
    h.rebuildCalls,
    SEIZED,
    1n,
    undefined,
    lease,
    meta,
  );
}

function expectNoSimulation() {
  expect(actionMocks.simulateBlocks).not.toHaveBeenCalled();
  expect(actionMocks.simulateContract).not.toHaveBeenCalled();
  expect(actionMocks.estimateGas).not.toHaveBeenCalled();
}

function expectNoDelivery(h: Harness) {
  expect(h.reserveSubmissionNonce).not.toHaveBeenCalled();
  expect(h.signTransaction).not.toHaveBeenCalled();
  expect(h.broadcast).not.toHaveBeenCalled();
  expect(actionMocks.sendRawTransaction).not.toHaveBeenCalled();
  expect(h.commit).not.toHaveBeenCalled();
}

describe("direct liquidation execution (no whole-transaction pre-simulation)", () => {
  let logSpy: { mock: { calls: unknown[][] } };

  beforeEach(() => {
    for (const mock of Object.values(actionMocks)) mock.mockReset();
    actionMocks.getBalance.mockResolvedValue(10n ** 18n);
    logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("skips before nonce, signing and broadcasting when the full estimated fee is unfunded", async () => {
    actionMocks.getBalance.mockResolvedValue(4_696_429_794_498n);
    const h = makeHarness({ fees: [16_470_423_000_000n] });
    // Keep economic checks independent of this test's large wei values.
    h.bot.safety.maxGasUsd = 100_000_000;
    const outcome = await run(h);
    expect(outcome).toMatchObject({
      kind: "skipped",
      reason: expect.stringContaining("gas funding insufficient"),
    });
    expect(actionMocks.getBalance).toHaveBeenCalledWith(expect.anything(), {
      address: EOA,
      blockTag: "pending",
    });
    expectNoDelivery(h);
  });

  it("fails closed before signing on a gas-balance RPC failure", async () => {
    actionMocks.getBalance.mockRejectedValue(new Error("RPC unavailable"));
    const h = makeHarness();
    expect(await run(h)).toMatchObject({
      kind: "skipped",
      reason: expect.stringContaining("gas funding unknown"),
    });
    expectNoDelivery(h);
  });

  it("rechecks freshness after a slow gas balance response", async () => {
    const h = makeHarness();
    actionMocks.getBalance.mockImplementation(async () => {
      h.bot.pendingHeadTracker.observe(200n);
      return 10n ** 18n;
    });
    expect(await run(h)).toMatchObject({
      kind: "skipped",
      reason: expect.stringContaining("stale"),
    });
    expectNoDelivery(h);
  });

  it("LIVE: signs once with the explicit gas limit and a floor above min-net plus the estimated fee", async () => {
    const h = makeHarness();
    const outcome = await run(h);
    expect(outcome).toMatchObject({ kind: "submitted", transactionId: TX_HASH, nonce: 7 });
    expect(outcome.metrics).toBeUndefined();
    expectNoSimulation();
    expect(h.signTransaction).toHaveBeenCalledTimes(1);
    const tx = h.signTransaction.mock.calls[0]![0] as { data: Hex };
    expect(tx).toMatchObject({
      gas: GAS,
      maxFeePerGas: 2n,
      maxPriorityFeePerGas: 1n,
      nonce: 7,
      to: EXECUTOR,
      value: 0n,
    });
    const direct = outcome.direct!;
    // $0.25 MIN_NET_PROFIT_USD + $0.10 estimated fee at $1 per 6-decimal unit, strictly above.
    expect(direct.requiredFloorAssets).toBeGreaterThanOrEqual(350_001n);
    expect(direct.atomicFloorAssets).toBeGreaterThanOrEqual(direct.requiredFloorAssets);
    expect(floorOfTx(tx.data)).toBe(direct.atomicFloorAssets);
    expect(h.estimateBaseFee.mock.calls.every((call) => call[2] === GAS)).toBe(true);
    expect(h.rebuildCalls.mock.calls.every((call) => call[0] === SEIZED)).toBe(true);
    expect(h.broadcast).toHaveBeenCalledTimes(1);
    expect(h.commit).toHaveBeenCalledWith(7);
  });

  it("dry-run: estimates only, never reserves/signs/broadcasts, never claims all thresholds passed", async () => {
    const h = makeHarness({ live: false });
    const outcome = await run(h);
    expect(outcome.kind).toBe("dry-run");
    expect(outcome.metrics).toBeUndefined();
    expect(outcome.direct?.gasLimit).toBe(GAS);
    expectNoSimulation();
    expectNoDelivery(h);
    h.bot.logOutcome(EOA, MARKET, outcome);
    const lines = logSpy.mock.calls.map((call) => String(call[0]));
    expect(lines.some((line) => line.includes("[DRY-RUN][direct]"))).toBe(true);
    expect(lines.some((line) => line.includes("达到全部阈值"))).toBe(false);
  });

  const cases: [string, (h: Harness) => void, RunOptions][] = [
    [
      "DIRECT_GAS_LIMIT missing",
      (h) => {
        h.bot.safety.directGasLimit = undefined;
      },
      {},
    ],
    [
      "DIRECT_GAS_LIMIT below 21000",
      (h) => {
        h.bot.safety.directGasLimit = 20_999n;
      },
      {},
    ],
    [
      "DIRECT_GAS_LIMIT above 5000000",
      (h) => {
        h.bot.safety.directGasLimit = 5_000_001n;
      },
      {},
    ],
    ["scan metadata missing", () => undefined, { meta: null }],
    [
      "scan metadata stale",
      () => undefined,
      { meta: { blockNumber: 101n, timestamp: nowSeconds() - 60n } },
    ],
    [
      "scan block behind observed head",
      (h) => {
        h.bot.pendingHeadTracker.observe(200n);
      },
      {},
    ],
    ["execution lease missing", () => undefined, { lease: null }],
    [
      "fee quote older than 4s",
      (h) => {
        h.getFeeQuote.mockResolvedValue(quote(Date.now() - 5_000));
      },
      {},
    ],
    [
      "estimated fee above MAX_GAS_USD",
      (h) => {
        h.estimateBaseFee.mockResolvedValue(2_000_000n);
      },
      {},
    ],
    [
      "USD pricer missing",
      (h) => {
        h.bot.pricers = [];
      },
      {},
    ],
    [
      "nonce paused after an uncertain broadcast",
      (h) => {
        h.paused.value = true;
      },
      {},
    ],
    [
      "Flashbots account configured",
      (h) => {
        h.bot.flashbotAccount = {};
      },
      {},
    ],
  ];

  it.each(cases)(
    "fails closed without signing or broadcasting: %s",
    async (_name, setup, options) => {
      const h = makeHarness();
      setup(h);
      const outcome = await run(h, options);
      expect(outcome.kind).toBe("skipped");
      expectNoSimulation();
      expectNoDelivery(h);
    },
  );

  it("a lease cancelled during fee estimation throws before any nonce/sign/broadcast", async () => {
    const h = makeHarness();
    const lease = new ExecutionLease(Infinity);
    h.estimateBaseFee.mockImplementation(async () => {
      lease.cancel("runner deadline");
      return 100_000n;
    });
    await expect(run(h, { lease })).rejects.toBeInstanceOf(ExecutionCancelledError);
    expectNoDelivery(h);
  });

  it.each(["nonce", "sign"] as const)(
    "re-checks scan freshness after %s and never broadcasts a stale attempt",
    async (stage) => {
      const h = makeHarness();
      const advanceHead = () => {
        h.bot.pendingHeadTracker.observe(500n);
      };
      if (stage === "nonce") {
        h.reserveSubmissionNonce.mockImplementation(async () => {
          advanceHead();
          return 7;
        });
      } else {
        h.signTransaction.mockImplementation(async () => {
          advanceHead();
          return SERIALIZED_TX;
        });
      }
      const outcome = await run(h);
      expect(outcome.kind).toBe("skipped");
      expect(h.signTransaction).toHaveBeenCalledTimes(stage === "nonce" ? 0 : 1);
      expect(h.broadcast).not.toHaveBeenCalled();
      expect(h.commit).not.toHaveBeenCalled();
    },
  );

  it("bounds the fee/floor fixpoint to 3 rounds with monotonically rising floors", async () => {
    const h = makeHarness({ fees: [100_000n, 500_000n, 900_000n] });
    const outcome = await run(h);
    expect(outcome.kind).toBe("skipped");
    expect(String(outcome.reason)).toContain("did not converge");
    expect(h.estimateBaseFee).toHaveBeenCalledTimes(3);
    const floors = h.rebuildCalls.mock.calls.map((call) => call[1]);
    expect(floors).toHaveLength(2);
    expect(floors[1]! > floors[0]!).toBe(true);
    expectNoSimulation();
    expectNoDelivery(h);
  });

  it("marks the nonce uncertain and rethrows when broadcast delivery is unknown", async () => {
    const h = makeHarness();
    h.broadcast.mockRejectedValue(new Error("broadcast timeout"));
    await expect(run(h)).rejects.toThrow("broadcast timeout");
    expect(h.signTransaction).toHaveBeenCalledTimes(1);
    expect(h.markUncertain).toHaveBeenCalledWith(5_000);
    expect(h.commit).not.toHaveBeenCalled();
  });

  it("default simulated mode is unchanged and still runs the pending simulation", async () => {
    const h = makeHarness({
      live: false,
      fees: [20_000n],
      safety: {
        executionMode: undefined,
        directGasLimit: undefined,
        minNetProfitUsd: 0,
        maxGasUsd: 10,
      },
    });
    actionMocks.simulateBlocks.mockImplementation(async () => [
      {
        number: 101n,
        timestamp: nowSeconds(),
        calls: [
          { status: "success", result: 0n },
          { status: "success", result: 0n },
          { status: "success", gasUsed: 100n },
          { status: "success", result: 30_000n },
          { status: "success", result: 0n },
        ],
      },
    ]);
    const outcome = await run(h);
    expect(actionMocks.simulateBlocks).toHaveBeenCalled();
    expect(outcome.kind).toBe("dry-run");
    expect(outcome.metrics).toBeDefined();
    expect(outcome.direct).toBeUndefined();
    expectNoDelivery(h);
  });
});

describe("LIQUIDATION_EXECUTION_MODE / DIRECT_GAS_LIMIT parsing", () => {
  const KEYS = [
    "MARKET_IDS_8453",
    "ALLOWED_ASSETS_8453",
    "MARKET_MAX_REPAY_USD_8453",
    "LIQUIDATION_EXECUTION_MODE",
    "DIRECT_GAS_LIMIT",
    "LIVE_TRADING",
    "MAX_REPAY_USD",
    "MIN_NET_PROFIT_USD",
    "MAX_GAS_USD",
  ];
  let saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));
    for (const key of KEYS) Reflect.deleteProperty(process.env, key);
    process.env.MARKET_IDS_8453 = MARKET;
    process.env.ALLOWED_ASSETS_8453 = `${LOAN},${W_NATIVE}`;
  });

  afterEach(() => {
    for (const key of KEYS) {
      const value = saved[key];
      if (value === undefined) Reflect.deleteProperty(process.env, key);
      else process.env[key] = value;
    }
  });

  const parse = (mode?: string, gas?: string) => {
    if (mode !== undefined) process.env.LIQUIDATION_EXECUTION_MODE = mode;
    if (gas !== undefined) process.env.DIRECT_GAS_LIMIT = gas;
    return runtimeSafetyConfig(8453);
  };

  it("defaults to simulated and ignores DIRECT_GAS_LIMIT outside direct mode", () => {
    const config = parse(undefined, "not-a-number");
    expect(config.executionMode).toBe("simulated");
    expect(config.directGasLimit).toBeUndefined();
  });

  it("accepts direct only with an explicit in-range decimal gas limit", () => {
    const config = parse("direct", "800000");
    expect(config.executionMode).toBe("direct");
    expect(config.directGasLimit).toBe(800_000n);
  });

  it.each([
    [undefined],
    [""],
    ["20999"],
    ["5000001"],
    ["8e5"],
    ["0x10000"],
    [" 800000"],
    ["800000.0"],
  ] as [string | undefined][])("rejects direct mode with DIRECT_GAS_LIMIT=%s", (gas) => {
    expect(() => parse("direct", gas)).toThrow(/DIRECT_GAS_LIMIT/);
  });

  it("rejects unknown execution modes", () => {
    expect(() => parse("Direct")).toThrow(/LIQUIDATION_EXECUTION_MODE/);
  });
});

describe("bounded gas-loss direct fast path", () => {
  beforeEach(() => {
    for (const mock of Object.values(actionMocks)) mock.mockReset();
    actionMocks.getBalance.mockResolvedValue(10n ** 18n);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
  });
  afterEach(() => vi.restoreAllMocks());
  async function fastHarness() {
    const h = makeHarness({
      safety: {
        directFastPath: true,
        directAllowGasLoss: true,
        minNetProfitUsd: 0,
      },
    });
    Object.assign(h.bot, {
      feeQuote: quote(),
      fastFeeEnvelope: {
        gasLimit: GAS,
        overheadWei: 100_000n,
        fetchedAt: Date.now(),
      },
    });
    await (h.bot as unknown as { checkGasFunding(n: bigint): Promise<unknown> }).checkGasFunding(
      100_000n,
    );
    actionMocks.getBalance.mockClear();
    return h;
  }
  it("publishes funded readiness from the warm envelope before any liquidation opportunity", async () => {
    const h = makeHarness({
      safety: { directFastPath: true, directAllowGasLoss: true, minNetProfitUsd: 0 },
    });
    Object.assign(h.bot, {
      refreshFeeQuote: async () => {
        Object.assign(h.bot, { feeQuote: quote() });
      },
      warmDirectFeeEnvelope: async () => {
        Object.assign(h.bot, {
          fastFeeEnvelope: { gasLimit: GAS, overheadWei: 100000n, fetchedAt: Date.now() },
        });
      },
    });
    const warm = h.bot as unknown as { warmFeeQuote(): Promise<void>; gasFundingStatus(): unknown };
    await warm.warmFeeQuote();
    expect(warm.gasFundingStatus()).toMatchObject({
      ready: true,
      state: "sufficient",
      requiredWei: (GAS * 2n + 100000n).toString(),
    });
    expect(actionMocks.getBalance).toHaveBeenCalledOnce();
    expectNoDelivery(h);
  });
  it("encodes one-unit gross floor and uses no per-attempt fee, balance or simulation RPC", async () => {
    const h = await fastHarness();
    const result = await run(h);
    expect(result).toMatchObject({
      kind: "submitted",
      direct: { requiredFloorAssets: 1n, atomicFloorAssets: 1n, feeRounds: 1 },
    });
    expect(h.getFeeQuote).not.toHaveBeenCalled();
    expect(h.estimateBaseFee).not.toHaveBeenCalled();
    expect(h.rebuildCalls).not.toHaveBeenCalled();
    expect(actionMocks.getBalance).not.toHaveBeenCalled();
    expectNoSimulation();
    expect(floorOfTx(h.signTransaction.mock.calls[0]![0].data)).toBe(1n);
  });
  it("still supports dry-run without signing or broadcasting", async () => {
    const h = await fastHarness();
    h.bot.safety.liveTrading = false;
    expect(await run(h)).toMatchObject({ kind: "dry-run" });
    expectNoDelivery(h);
  });
  it("does not mistake MIN_NET_PROFIT_USD=0 alone for consent to gas loss", async () => {
    const h = makeHarness({ safety: { minNetProfitUsd: 0 } });
    const result = await run(h);
    expect(result.direct!.requiredFloorAssets).toBeGreaterThan(1n);
  });
  it.each(["envelope", "fee", "price", "funding"])(
    "rejects stale %s without an on-demand read",
    async (part) => {
      const h = await fastHarness();
      if (part === "envelope")
        Object.assign(h.bot, {
          fastFeeEnvelope: {
            gasLimit: GAS,
            overheadWei: 1n,
            fetchedAt: Date.now() - 4001,
          },
        });
      if (part === "fee") Object.assign(h.bot, { feeQuote: quote(Date.now() - 4001) });
      if (part === "price") Object.assign(h.bot, { usdPriceCache: new Map() });
      if (part === "funding") Object.assign(h.bot, { nativeGasFunding: undefined });
      expect(await run(h)).toMatchObject({ kind: "skipped" });
      expectNoDelivery(h);
      expect(actionMocks.getBalance).not.toHaveBeenCalled();
      expect(h.getFeeQuote).not.toHaveBeenCalled();
    },
  );
  it("does not permit the warmed gas limit or MAX_GAS_USD to be bypassed", async () => {
    const h = await fastHarness();
    h.bot.safety.maxGasUsd = 1e-20;
    expect(await run(h)).toMatchObject({
      kind: "skipped",
      reason: expect.stringContaining("MAX_GAS_USD"),
    });
    expectNoDelivery(h);
    h.bot.safety.maxGasUsd = 1;
    h.bot.safety.directGasLimit = GAS + 1n;
    expect(await run(h)).toMatchObject({
      kind: "skipped",
      reason: expect.stringContaining("envelope"),
    });
    expectNoDelivery(h);
  });
  it("does not silently raise the fee envelope for oversized calldata", async () => {
    const h = await fastHarness();
    const result = await h.bot.handleTx(
      { address: EXECUTOR },
      [`0x${"ab".repeat(9000)}`],
      { loanToken: LOAN },
      "pending",
      h.rebuildCalls,
      SEIZED,
      1n,
      undefined,
      new ExecutionLease(Infinity),
      { blockNumber: 101n, timestamp: nowSeconds() },
    );
    expect(result).toMatchObject({
      kind: "skipped",
      reason: expect.stringContaining("calldata exceeds"),
    });
    expectNoDelivery(h);
  });
});
