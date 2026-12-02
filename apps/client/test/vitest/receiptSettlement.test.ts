import {
  encodeAbiParameters,
  encodeEventTopics,
  parseAbi,
  parseAbiParameters,
  type Address,
  type Hex,
} from "viem";
import { describe, expect, it } from "vitest";

import {
  settleLiquidation,
  validateSubmittedLiquidation,
  type SubmittedLiquidation,
} from "../../src/utils/receiptSettlement.js";

// Repeated-byte fixtures only: no real keys, deployments or endpoints.
const HASH = `0x${"11".repeat(32)}` as Hex;
const OTHER_HASH = `0x${"12".repeat(32)}` as Hex;
const BLOCK_HASH = `0x${"22".repeat(32)}` as Hex;
const MARKET_ID = `0x${"33".repeat(32)}` as Hex;
const OTHER_MARKET_ID = `0x${"34".repeat(32)}` as Hex;
const SENDER = `0x${"a1".repeat(20)}` as Address;
const EXECUTOR = `0x${"e1".repeat(20)}` as Address;
const TREASURY = `0x${"7e".repeat(20)}` as Address;
const MORPHO = `0x${"b1".repeat(20)}` as Address;
const LOAN = `0x${"c1".repeat(20)}` as Address;
const COLLATERAL = `0x${"c2".repeat(20)}` as Address;
const BORROWER = `0x${"d1".repeat(20)}` as Address;
const OTHER_BORROWER = `0x${"d2".repeat(20)}` as Address;
const DEX = `0x${"de".repeat(20)}` as Address;
const STRANGER = `0x${"5a".repeat(20)}` as Address;
const FAKE = `0x${"fa".repeat(20)}` as Address;
const BLOCK_NUMBER = 123n;

const REPAID = 10n ** 24n + 7n;
const SEIZED = 3n * 10n ** 20n;
const OLD_BALANCE = 999n;
const FLOOR = 2n ** 55n + 1n;
const PROFIT = 2n ** 60n + 12_345n; // above 2^53: must stay exact
const SWAP_OUT = REPAID + PROFIT;

const abi = parseAbi([
  "event Liquidate(bytes32 indexed id, address indexed caller, address indexed borrower, uint256 repaidAssets, uint256 repaidShares, uint256 seizedAssets, uint256 badDebtAssets, uint256 badDebtShares)",
  "event Transfer(address indexed from, address indexed to, uint256 value)",
]);

const CONTEXT: SubmittedLiquidation = {
  chainId: 8453,
  hash: HASH,
  marketId: MARKET_ID,
  borrower: BORROWER,
  executor: EXECUTOR,
  treasury: TREASURY,
  morpho: MORPHO,
  loanToken: LOAN,
  sender: SENDER,
  submittedAt: "2026-10-16T00:00:00.000Z",
};

type Patch = Record<string, unknown>;

interface MockLog {
  address: Address;
  topics: readonly unknown[];
  data: Hex;
}

const upperHex = (value: string): string => `0x${value.slice(2).toUpperCase()}`;

function liquidate(
  options: { emitter?: Address; id?: Hex; caller?: Address; borrower?: Address; repaid?: bigint } = {},
): MockLog {
  const repaid = options.repaid ?? REPAID;
  return {
    address: options.emitter ?? MORPHO,
    topics: encodeEventTopics({
      abi,
      eventName: "Liquidate",
      args: {
        id: options.id ?? MARKET_ID,
        caller: options.caller ?? EXECUTOR,
        borrower: options.borrower ?? BORROWER,
      },
    }),
    data: encodeAbiParameters(parseAbiParameters("uint256, uint256, uint256, uint256, uint256"), [
      repaid,
      repaid * 1_000_000n,
      SEIZED,
      0n,
      0n,
    ]),
  };
}

function transfer(token: Address, from: Address, to: Address, amount: bigint): MockLog {
  return {
    address: token,
    topics: encodeEventTopics({ abi, eventName: "Transfer", args: { from, to } }),
    data: encodeAbiParameters(parseAbiParameters("uint256"), [amount]),
  };
}

// Actual order: Morpho emits Liquidate and sends collateral before the callback; the
// callback skims the OLD executor loan balance to treasury (internal) and swaps; Morpho
// then pulls the exact repayment; finally the executor sends the profit floor and
// sweeps the rest to treasury.
function happyFlow(): MockLog[] {
  return [
    liquidate(), // 0
    transfer(COLLATERAL, MORPHO, EXECUTOR, SEIZED), // 1
    transfer(LOAN, EXECUTOR, TREASURY, OLD_BALANCE), // 2 old-balance skim
    transfer(COLLATERAL, EXECUTOR, DEX, SEIZED), // 3
    transfer(LOAN, DEX, EXECUTOR, SWAP_OUT), // 4
    transfer(LOAN, EXECUTOR, MORPHO, REPAID), // 5 repayment
    transfer(LOAN, EXECUTOR, TREASURY, FLOOR), // 6 profit floor
    transfer(LOAN, STRANGER, DEX, 5n), // 7 unrelated parties
    transfer(LOAN, EXECUTOR, TREASURY, PROFIT - FLOOR), // 8 sweep
  ];
}

function flow(edit: (logs: MockLog[]) => void): MockLog[] {
  const logs = happyFlow();
  edit(logs);
  return logs;
}

function receiptFor(
  logs: readonly MockLog[],
  options: { rpc?: boolean; reverse?: boolean; patch?: Patch; logPatches?: Record<number, Patch> } = {},
): Patch {
  const rpc = options.rpc === true;
  const num = (value: bigint): unknown => (rpc ? `0x${value.toString(16)}` : value);
  const addr = (value: Address): string => (rpc ? upperHex(value) : value);
  const built = logs.map((log, index) => ({
    address: addr(log.address),
    topics: log.topics,
    data: log.data,
    logIndex: rpc ? `0x${index.toString(16)}` : index,
    transactionHash: HASH,
    blockHash: BLOCK_HASH,
    blockNumber: num(BLOCK_NUMBER),
    removed: false,
    ...(options.logPatches?.[index] ?? {}),
  }));
  return {
    transactionHash: HASH,
    blockHash: BLOCK_HASH,
    blockNumber: num(BLOCK_NUMBER),
    from: addr(SENDER),
    to: addr(EXECUTOR),
    status: rpc ? "0x1" : "success",
    gasUsed: num(100_000n),
    effectiveGasPrice: num(2n),
    l1Fee: num(5n),
    operatorFee: num(0n),
    logs: options.reverse === true ? [...built].reverse() : built,
    ...(options.patch ?? {}),
  };
}

function expectUnverified(receipt: unknown, context: SubmittedLiquidation = CONTEXT): void {
  const result = settleLiquidation(context, receipt);
  expect(result?.status).toBe("unverified");
  expect(result?.grossProfitAssets).toBeUndefined();
  expect(result?.reason).toEqual(expect.any(String));
  expect(result?.blockNumber).toBe(BLOCK_NUMBER);
}

describe("settleLiquidation", () => {
  it.each([
    { rpc: false, reverse: false },
    { rpc: true, reverse: false },
    { rpc: false, reverse: true },
  ])("realizes exact post-repayment profit (rpc=$rpc, reverse=$reverse)", (options) => {
    const result = settleLiquidation(CONTEXT, receiptFor(happyFlow(), options));
    expect(result).toMatchObject({
      status: "liquidated",
      hash: HASH,
      blockHash: BLOCK_HASH,
      blockNumber: BLOCK_NUMBER,
      repaidAssets: REPAID,
      grossProfitAssets: PROFIT,
      fees: { complete: true, totalFeeWei: 200_005n },
    });
    // The pre-repayment old-balance skim (999) is internal and never counted.
    expect(result?.grossProfitAssets).toBe(1_152_921_504_606_859_321n);
    expect(result?.reason).toBeUndefined();
  });

  it("does not count other-token transfers as loan income", () => {
    const logs = [
      ...happyFlow(),
      transfer(FAKE, DEX, EXECUTOR, 10n ** 30n),
      transfer(FAKE, EXECUTOR, TREASURY, 10n ** 30n),
    ];
    expect(settleLiquidation(CONTEXT, receiptFor(logs))).toMatchObject({
      status: "liquidated",
      grossProfitAssets: PROFIT,
    });
  });

  it.each<[string, MockLog[]]>([
    ["Liquidate from a fake Morpho", flow((logs) => { logs[0] = liquidate({ emitter: FAKE }); })],
    ["missing Liquidate event", happyFlow().slice(1)],
    [
      "loan flow from a fake token",
      happyFlow().map((log) => (log.address === LOAN ? { ...log, address: FAKE } : log)),
    ],
    ["Liquidate for another market", flow((logs) => { logs[0] = liquidate({ id: OTHER_MARKET_ID }); })],
    ["Liquidate for another borrower", flow((logs) => { logs[0] = liquidate({ borrower: OTHER_BORROWER }); })],
    ["Liquidate by another caller", flow((logs) => { logs[0] = liquidate({ caller: STRANGER }); })],
    ["Liquidate with zero repaidAssets", flow((logs) => { logs[0] = liquidate({ repaid: 0n }); })],
  ])("%s -> unverified", (_name, logs) => {
    expectUnverified(receiptFor(logs));
  });

  it.each<[string, MockLog[]]>([
    [
      "repayment differs from repaidAssets",
      flow((logs) => { logs[5] = transfer(LOAN, EXECUTOR, MORPHO, REPAID - 1n); }),
    ],
    ["missing repayment", flow((logs) => logs.splice(5, 1))],
    ["second repayment", flow((logs) => logs.splice(5, 0, transfer(LOAN, EXECUTOR, MORPHO, REPAID)))],
    ["repayment before Liquidate", flow((logs) => logs.unshift(...logs.splice(5, 1)))],
    [
      "treasury outflow after repayment",
      flow((logs) => logs.splice(7, 0, transfer(LOAN, TREASURY, STRANGER, 1n))),
    ],
    [
      "executor pays a stranger after repayment",
      flow((logs) => logs.splice(7, 0, transfer(LOAN, EXECUTOR, STRANGER, 1n))),
    ],
    ["no treasury transfer after repayment", flow((logs) => logs.splice(6))],
    [
      "external top-up of treasury",
      flow((logs) => logs.splice(4, 0, transfer(LOAN, STRANGER, TREASURY, 7n))),
    ],
    [
      "old balance swept after repayment",
      flow((logs) => {
        logs.splice(2, 1);
        logs[7] = transfer(LOAN, EXECUTOR, TREASURY, PROFIT - FLOOR + OLD_BALANCE);
      }),
    ],
    [
      "Morpho-sourced loan tokens swept as profit",
      flow((logs) => {
        logs.splice(4, 0, transfer(LOAN, MORPHO, EXECUTOR, 1n));
        logs[9] = transfer(LOAN, EXECUTOR, TREASURY, PROFIT - FLOOR + 1n);
      }),
    ],
    [
      "loan Transfer with an extra topic",
      flow((logs) => {
        const log = transfer(LOAN, EXECUTOR, TREASURY, FLOOR);
        logs[6] = { ...log, topics: [...log.topics, MARKET_ID] };
      }),
    ],
    [
      "loan Transfer with two data words",
      flow((logs) => {
        logs[6] = {
          ...transfer(LOAN, EXECUTOR, TREASURY, FLOOR),
          data: encodeAbiParameters(parseAbiParameters("uint256, uint256"), [FLOOR, 0n]),
        };
      }),
    ],
  ])("%s -> unverified", (_name, logs) => {
    expectUnverified(receiptFor(logs));
  });

  it.each<[string, Patch]>([
    [
      "second Liquidate for another borrower and market",
      receiptFor(
        flow((logs) => logs.splice(1, 0, liquidate({ id: OTHER_MARKET_ID, borrower: OTHER_BORROWER }))),
      ),
    ],
    ["duplicate logIndex", receiptFor(happyFlow(), { logPatches: { 8: { logIndex: 7 } } })],
    ["missing logIndex", receiptFor(happyFlow(), { logPatches: { 3: { logIndex: undefined } } })],
    ["negative logIndex", receiptFor(happyFlow(), { logPatches: { 3: { logIndex: -1 } } })],
    [
      "log from another transaction",
      receiptFor(happyFlow(), { logPatches: { 6: { transactionHash: OTHER_HASH } } }),
    ],
    ["log from another block", receiptFor(happyFlow(), { logPatches: { 6: { blockHash: OTHER_HASH } } })],
    ["log with another block number", receiptFor(happyFlow(), { logPatches: { 6: { blockNumber: 124n } } })],
    ["removed log", receiptFor(happyFlow(), { logPatches: { 4: { removed: true } } })],
    ["malformed unrelated topic", receiptFor(happyFlow(), { logPatches: { 1: { topics: ["0x1234"] } } })],
    ["odd-length data", receiptFor(happyFlow(), { logPatches: { 1: { data: "0x123" } } })],
    ["missing logs", receiptFor(happyFlow(), { patch: { logs: undefined } })],
  ])("%s -> unverified", (_name, receipt) => {
    expectUnverified(receipt);
  });

  it.each([
    { rpc: false, status: "reverted" },
    { rpc: true, status: "0x0" },
  ])("reverted ($status) has zero income and keeps incomplete fees", ({ rpc, status }) => {
    const result = settleLiquidation(
      CONTEXT,
      receiptFor([], { rpc, patch: { status, l1Fee: undefined } }),
    );
    expect(result).toMatchObject({ status: "reverted", grossProfitAssets: 0n, blockNumber: BLOCK_NUMBER });
    expect(result?.repaidAssets).toBeUndefined();
    expect(result?.fees).toMatchObject({
      complete: false,
      totalFeeWei: undefined,
      knownFeeWei: 200_000n,
      missingComponents: ["l1DataFeeWei"],
    });
  });

  const hostile = Object.defineProperty({}, "transactionHash", {
    get() {
      throw new Error("hostile getter");
    },
  });

  it.each<[string, unknown]>([
    ["null", null],
    ["a string", "0x1"],
    ["an array", [receiptFor(happyFlow())]],
    ["a throwing getter", hostile],
    ["another transaction hash", receiptFor(happyFlow(), { patch: { transactionHash: OTHER_HASH } })],
    ["another sender", receiptFor(happyFlow(), { patch: { from: STRANGER } })],
    ["another target", receiptFor(happyFlow(), { patch: { to: MORPHO } })],
    ["no target", receiptFor(happyFlow(), { patch: { to: null } })],
    ["no block hash", receiptFor(happyFlow(), { patch: { blockHash: null } })],
    ["pending block number", receiptFor(happyFlow(), { patch: { blockNumber: null } })],
    ["block number zero", receiptFor(happyFlow(), { patch: { blockNumber: "0x0" } })],
    ["unsafe numeric block number", receiptFor(happyFlow(), { patch: { blockNumber: 2 ** 53 } })],
    ["unknown status", receiptFor(happyFlow(), { patch: { status: "0x2" } })],
    ["missing status", receiptFor(happyFlow(), { patch: { status: undefined } })],
  ])("receipt with %s is not bindable", (_name, receipt) => {
    expect(settleLiquidation(CONTEXT, receipt)).toBeUndefined();
  });

  it("keeps degenerate accounting contexts unverified", () => {
    expectUnverified(receiptFor(happyFlow()), { ...CONTEXT, treasury: EXECUTOR });
    expectUnverified(receiptFor(happyFlow()), { ...CONTEXT, morpho: upperHex(TREASURY) as Address });
  });
});

describe("validateSubmittedLiquidation", () => {
  it("returns an explicit sanitized copy", () => {
    const detectedAt = "2026-10-15T23:59:59+02:00";
    const stored = { ...CONTEXT, detectedAt, privateKey: "not-a-real-secret", extra: { nested: true } };
    const result = validateSubmittedLiquidation(stored);
    expect(result).toEqual({ ...CONTEXT, detectedAt });
    expect(result).not.toHaveProperty("privateKey");
    expect(result).not.toBe(stored);
    expect(validateSubmittedLiquidation(CONTEXT)).not.toHaveProperty("detectedAt");
    expect(validateSubmittedLiquidation({ ...CONTEXT, submittedAt: "2028-02-29T12:00:00Z" })).toBeDefined();
  });

  it.each<Patch>([
    { chainId: 0 },
    { chainId: 1.5 },
    { chainId: "8453" },
    { hash: HASH.slice(0, 64) },
    { marketId: `${MARKET_ID}00` },
    { borrower: `0x${"zz".repeat(20)}` },
    { sender: undefined },
    { submittedAt: "2026-02-30T00:00:00Z" },
    { submittedAt: "yesterday" },
    { detectedAt: "2026-10-16" },
    { treasury: EXECUTOR },
    { morpho: upperHex(TREASURY) },
    { morpho: EXECUTOR },
  ])("rejects %o", (patch) => {
    expect(validateSubmittedLiquidation({ ...CONTEXT, ...patch })).toBeUndefined();
  });

  it("rejects non-object input", () => {
    for (const value of [null, undefined, "{}", 1, []]) {
      expect(validateSubmittedLiquidation(value)).toBeUndefined();
    }
  });
});
