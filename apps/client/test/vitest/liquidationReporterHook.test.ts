import {
  encodeAbiParameters,
  WaitForTransactionReceiptTimeoutError,
  type Address,
  type BlockTag,
  type Hex,
} from "viem";
import { afterEach, describe, expect, it, vi } from "vitest";

import { LiquidationBot } from "../../src/bot.js";
import type { SubmittedLiquidation } from "../../src/utils/liquidationReportQueue.js";

const LOAN = "0x1111111111111111111111111111111111111111" as Address;
const COLLATERAL = "0x2222222222222222222222222222222222222222" as Address;
const ORACLE = "0x3333333333333333333333333333333333333333" as Address;
const IRM = "0x4444444444444444444444444444444444444444" as Address;
const BORROWER = "0x5555555555555555555555555555555555555555" as Address;
const EXECUTOR = "0x6666666666666666666666666666666666666666" as Address;
const TREASURY = "0x7777777777777777777777777777777777777777" as Address;
const MORPHO = "0x8888888888888888888888888888888888888888" as Address;
const SENDER = "0x9999999999999999999999999999999999999999" as Address;
const NEXT_BORROWER = "0x1212121212121212121212121212121212121212" as Address;
const HASH_A = `0x${"a".repeat(64)}` as Hex;
const HASH_B = `0x${"b".repeat(64)}` as Hex;
const CHAIN_ID = 8453;
const START_MS = Date.UTC(2026, 0, 1);
const SECRET_MARKER = "unit-test-secret-marker";

type Track = (context: SubmittedLiquidation) => Promise<void>;
type Submission = [borrower: Address, outcome: unknown];

interface LiquidateTarget {
  liquidate(
    position: unknown,
    blockTag?: BlockTag,
    lease?: unknown,
    snapshotMeta?: unknown,
  ): Promise<void>;
}

const position = (user: Address) => ({
  user,
  market: {
    params: {
      loanToken: LOAN,
      collateralToken: COLLATERAL,
      oracle: ORACLE,
      irm: IRM,
      lltv: 860_000_000_000_000_000n,
    },
  },
  seizableCollateral: 100n,
  collateral: 200n,
});

const submitted = (transactionId: unknown, extra: Record<string, unknown> = {}) => ({
  kind: "submitted",
  transactionId,
  ...extra,
});

/** Lets detached reporter promise handlers run before asserting on them. */
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

async function convertCollateralToLoan(
  _params: unknown,
  seizedAssets: bigint,
  encoder: { pushCall: (target: Address, value: bigint, data: Hex) => unknown },
) {
  encoder.pushCall(COLLATERAL, 0n, encodeAbiParameters([{ type: "uint256" }], [seizedAssets]));
  return true;
}

function silenceConsole() {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  return {
    warn: vi.spyOn(console, "warn").mockImplementation(() => undefined),
    error: vi.spyOn(console, "error").mockImplementation(() => undefined),
  };
}

/** Real `liquidate` on a constructor-less bot; handleTx is mocked so nothing signs or broadcasts. */
function createBot(handleTx: unknown, overrides: Record<string, unknown> = {}) {
  const spies = {
    markPositionSubmitted: vi.fn(),
    watchSubmittedTransaction: vi.fn(),
    logOutcome: vi.fn(),
    markSubmissionUncertain: vi.fn(),
  };
  const bot: LiquidateTarget & Record<string, unknown> = Object.create(LiquidationBot.prototype);
  Object.assign(bot, {
    logTag: "[reporter-test]",
    chainId: CHAIN_ID,
    client: { account: { address: SENDER } },
    executorAddress: EXECUTOR,
    treasuryAddress: TREASURY,
    chainAddresses: { morpho: MORPHO },
    validateMarket: vi.fn().mockResolvedValue(true),
    checkCooldown: vi.fn().mockReturnValue(true),
    decreaseSeizableCollateral: vi.fn().mockReturnValue(100n),
    planLiquidation: vi.fn().mockResolvedValue({
      seizedAssets: 100n,
      expectedRepaidAssets: 90n,
      hardRepayCapAssets: 1_000n,
      minNetProfitAssets: 1n,
      estimatedRepayUsd: 90,
      partial: true,
    }),
    convertCollateralToLoan,
    handleTx,
    logSkip: vi.fn(),
    ...spies,
    // The nonce-uncertainty spy sits on both plausible owners; reporting must never reach it.
    submissionNonce: { markSubmissionUncertain: spies.markSubmissionUncertain },
    ...overrides,
  });
  return { bot, ...spies };
}

function expectSubmittedHandling(harness: ReturnType<typeof createBot>, expected: Submission[]) {
  const { markPositionSubmitted, watchSubmittedTransaction, logOutcome } = harness;
  expect(markPositionSubmitted.mock.calls.map((call) => call[1])).toStrictEqual(
    expected.map(([borrower]) => borrower),
  );
  expect(watchSubmittedTransaction.mock.calls.map((call) => call.slice(1))).toStrictEqual(expected);
  expect(logOutcome.mock.calls.map((call) => [call[0], call[2]])).toStrictEqual(expected);
  expect(harness.markSubmissionUncertain).not.toHaveBeenCalled();
}

describe("liquidation reporter hook", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("tracks one exact context per submitted ACK for simulated and direct outcomes", async () => {
    const { warn, error } = silenceConsole();
    const now = vi.spyOn(Date, "now").mockReturnValue(START_MS);
    // handleTx resolving is the broadcast ACK; the clock moves when that ACK is observed.
    const acknowledge = (outcome: unknown, ackMs: number) => async () => {
      now.mockReturnValue(ackMs);
      return outcome;
    };
    const simulatedOutcome = submitted(HASH_A, { mode: "simulated", estimatedNetUsd: 1.5 });
    const directOutcome = submitted(HASH_B, {
      mode: "direct",
      gasLimit: 900_000n,
      serializedTransaction: "0x02",
    });
    const handleTx = vi
      .fn()
      .mockImplementationOnce(acknowledge(simulatedOutcome, START_MS + 1_000))
      .mockImplementationOnce(acknowledge(directOutcome, START_MS + 2_000));
    const track = vi.fn<Track>().mockResolvedValue(undefined);
    const harness = createBot(handleTx, { liquidationReporter: { track } });

    await harness.bot.liquidate(position(BORROWER), "pending");
    await harness.bot.liquidate(position(NEXT_BORROWER), undefined, undefined, { pending: true });

    const marketId: unknown = harness.markPositionSubmitted.mock.calls[0]?.[0];
    expect(marketId).toMatch(/^0x[0-9a-fA-F]{64}$/);
    const context = (hash: Hex, borrower: Address, ackMs: number): SubmittedLiquidation => ({
      chainId: CHAIN_ID,
      hash,
      marketId: marketId as Hex,
      borrower,
      executor: EXECUTOR,
      treasury: TREASURY,
      morpho: MORPHO,
      loanToken: LOAN,
      sender: SENDER,
      submittedAt: new Date(ackMs).toISOString(),
    });
    // Strict equality also rejects copied outcome extras and `detectedAt: undefined`.
    expect(track.mock.calls).toStrictEqual([
      [context(HASH_A, BORROWER, START_MS + 1_000)],
      [context(HASH_B, NEXT_BORROWER, START_MS + 2_000)],
    ]);
    expect(harness.markPositionSubmitted.mock.calls).toStrictEqual([
      [marketId, BORROWER],
      [marketId, NEXT_BORROWER],
    ]);
    expectSubmittedHandling(harness, [
      [BORROWER, simulatedOutcome],
      [NEXT_BORROWER, directOutcome],
    ]);
    expect(warn).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });

  const reporterFailures: { name: string; track: Track; warnings: number }[] = [
    {
      name: "throws a receipt-timeout error synchronously",
      track: () => {
        throw new WaitForTransactionReceiptTimeoutError({ hash: HASH_A });
      },
      warnings: 2,
    },
    {
      name: "rejects asynchronously",
      track: () => Promise.reject(new Error(`report queue failed: ${SECRET_MARKER}`)),
      warnings: 2,
    },
    { name: "never settles", track: () => new Promise<void>(() => undefined), warnings: 0 },
  ];

  it.each(reporterFailures)(
    "keeps cooldown, watcher, logging and the next candidate when the reporter $name",
    async ({ track: implementation, warnings }) => {
      const { warn, error } = silenceConsole();
      const outcome = submitted(HASH_A);
      const track = vi.fn<Track>(implementation);
      const harness = createBot(vi.fn().mockResolvedValue(outcome), {
        liquidationReporter: { track },
      });

      await harness.bot.liquidate(position(BORROWER));
      await harness.bot.liquidate(position(NEXT_BORROWER));
      await settle();

      expect(track).toHaveBeenCalledTimes(2);
      expectSubmittedHandling(harness, [
        [BORROWER, outcome],
        [NEXT_BORROWER, outcome],
      ]);
      expect(error).not.toHaveBeenCalled();
      // One static warning per failure, without the error object or its message.
      const messages = warn.mock.calls.map((args) => args.map(String).join(" "));
      expect(messages).toHaveLength(warnings);
      expect(new Set(messages).size).toBeLessThanOrEqual(1);
      for (const message of messages) {
        expect(message).not.toContain(SECRET_MARKER);
        expect(message).not.toContain(HASH_A);
        expect(message).not.toMatch(/timed out/i);
      }
    },
  );

  it("does nothing without a reporter and never touches the client account", async () => {
    const { warn, error } = silenceConsole();
    const outcome = submitted(HASH_A);
    // Harness may omit the optional reporter; `client: {}` would throw on any account access.
    const harness = createBot(vi.fn().mockResolvedValue(outcome), { client: {} });

    await harness.bot.liquidate(position(BORROWER));

    expectSubmittedHandling(harness, [[BORROWER, outcome]]);
    expect(warn).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });

  it("ignores submitted outcomes whose transactionId is not a 32-byte hash", async () => {
    const { warn, error } = silenceConsole();
    const invalidIds = [
      undefined,
      42,
      "",
      "not-a-hash",
      "a".repeat(66),
      `0x${"a".repeat(63)}`,
      `0x${"a".repeat(65)}`,
      `0x${"g".repeat(64)}`,
    ];
    const handleTx = vi.fn();
    const track = vi.fn<Track>().mockResolvedValue(undefined);
    const harness = createBot(handleTx, { liquidationReporter: { track } });

    const expected: Submission[] = [];
    for (const transactionId of invalidIds) {
      const outcome = submitted(transactionId);
      handleTx.mockResolvedValueOnce(outcome);
      expected.push([BORROWER, outcome]);
      await harness.bot.liquidate(position(BORROWER));
    }

    expect(track).not.toHaveBeenCalled();
    expectSubmittedHandling(harness, expected);
    expect(warn).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });

  it("does not track dry-run, skipped or failed handleTx results", async () => {
    const { warn, error } = silenceConsole();
    // Stand-in non-submitted kinds: only a submitted ACK may reach the queue.
    const handleTx = vi
      .fn()
      .mockResolvedValueOnce({ kind: "dry-run", transactionId: HASH_A })
      .mockResolvedValueOnce({ kind: "skipped", reason: "test skip", transactionId: HASH_A })
      .mockRejectedValueOnce(new Error("handleTx failed"));
    const track = vi.fn<Track>().mockResolvedValue(undefined);
    const harness = createBot(handleTx, { liquidationReporter: { track } });

    for (let attempt = 0; attempt < 3; attempt += 1) {
      await harness.bot.liquidate(position(BORROWER));
    }
    await settle();

    expect(handleTx).toHaveBeenCalledTimes(3);
    expect(track).not.toHaveBeenCalled();
    expect(harness.markPositionSubmitted).not.toHaveBeenCalled();
    expect(harness.watchSubmittedTransaction).not.toHaveBeenCalled();
    expect(harness.logOutcome).toHaveBeenCalledTimes(2);
    expect(harness.markSubmissionUncertain).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledOnce();
    expect(warn).not.toHaveBeenCalled();
  });
});
