import { toEventSelector, type Address, type Hex } from "viem";

import { calculateReceiptFees } from "./receiptFees.js";

/**
 * Pure post-submission settlement for a Morpho Blue liquidation receipt.
 *
 * `undefined` means the receipt is not (yet) bindable to the submitted
 * transaction. A bound successful receipt is "liquidated" only when its logs
 * prove one matching Liquidate event, the exact loan-token repayment and the
 * realized executor->treasury transfers after it; otherwise it is "unverified"
 * with no gross profit. Simulation profit, liquidation incentives and block
 * balances are never used as actual gain. Malformed input never throws.
 */

export interface SubmittedLiquidation {
  chainId: number;
  hash: Hex;
  marketId: Hex;
  borrower: Address;
  executor: Address;
  treasury: Address;
  morpho: Address;
  loanToken: Address;
  sender: Address;
  submittedAt: string;
  detectedAt?: string;
}

export interface LiquidationSettlement {
  status: "liquidated" | "unverified" | "reverted";
  hash: Hex;
  blockHash: Hex;
  blockNumber: bigint;
  repaidAssets?: bigint;
  grossProfitAssets?: bigint;
  fees: ReturnType<typeof calculateReceiptFees>;
  reason?: string;
}

interface RawSubmitted {
  chainId?: unknown;
  hash?: unknown;
  marketId?: unknown;
  borrower?: unknown;
  executor?: unknown;
  treasury?: unknown;
  morpho?: unknown;
  loanToken?: unknown;
  sender?: unknown;
  submittedAt?: unknown;
  detectedAt?: unknown;
}

interface RawReceipt {
  transactionHash?: unknown;
  from?: unknown;
  to?: unknown;
  blockHash?: unknown;
  blockNumber?: unknown;
  status?: unknown;
  logs?: unknown;
}

interface RawLog {
  address?: unknown;
  topics?: unknown;
  data?: unknown;
  logIndex?: unknown;
  removed?: unknown;
  transactionHash?: unknown;
  blockHash?: unknown;
  blockNumber?: unknown;
}

interface ParsedLog {
  index: bigint;
  address: string;
  topics: string[];
  data: string;
}

interface LoanTransfer {
  index: bigint;
  from: string;
  to: string;
  amount: bigint;
}

// Morpho Blue Liquidate: indexed id, caller, borrower; data words repaidAssets,
// repaidShares, seizedAssets, badDebtAssets, badDebtShares.
const LIQUIDATE_TOPIC = toEventSelector(
  "Liquidate(bytes32,address,address,uint256,uint256,uint256,uint256,uint256)",
).toLowerCase();
const TRANSFER_TOPIC = toEventSelector("Transfer(address,address,uint256)").toLowerCase();
const HEX32 = /^0x[0-9a-fA-F]{64}$/;
const ADDRESS20 = /^0x[0-9a-fA-F]{40}$/;
const HEX_DATA = /^0x(?:[0-9a-fA-F]{2})*$/;
const QUANTITY = /^(?:0x[0-9a-fA-F]{1,64}|[0-9]{1,78})$/;
const ISO_DATE =
  /^([0-9]{4})-([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2}):([0-9]{2})(?:[.][0-9]{1,3})?(?:Z|[+-]([0-9]{2}):([0-9]{2}))$/;
const ADDRESS_TOPIC_PREFIX = `0x${"0".repeat(24)}`;
const WORD_CHARS = 64;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isHex32(value: unknown): value is Hex {
  return typeof value === "string" && HEX32.test(value);
}

function isAddress20(value: unknown): value is Address {
  return typeof value === "string" && ADDRESS20.test(value);
}

function quantity(value: unknown): bigint | undefined {
  if (typeof value === "bigint") return value >= 0n ? value : undefined;
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : undefined;
  }
  return typeof value === "string" && QUANTITY.test(value) ? BigInt(value) : undefined;
}

function inRange(text: string | undefined, min: number, max: number): boolean {
  const value = text === undefined ? Number.NaN : Number(text);
  return Number.isInteger(value) && value >= min && value <= max;
}

function isIsoDate(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const match = ISO_DATE.exec(value);
  if (match === null) return false;
  const year = Number(match[1]);
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][Number(match[2]) - 1];
  return (
    days !== undefined &&
    inRange(match[3], 1, days) &&
    inRange(match[4], 0, 23) &&
    inRange(match[5], 0, 59) &&
    inRange(match[6], 0, 59) &&
    (match[7] === undefined || (inRange(match[7], 0, 23) && inRange(match[8], 0, 59))) &&
    Number.isFinite(Date.parse(value))
  );
}

function isDegenerate(executor: string, treasury: string, morpho: string): boolean {
  const executorKey = executor.toLowerCase();
  const treasuryKey = treasury.toLowerCase();
  const morphoKey = morpho.toLowerCase();
  return executorKey === treasuryKey || morphoKey === executorKey || morphoKey === treasuryKey;
}

function parseStatus(value: unknown): "success" | "reverted" | undefined {
  if (value === "success" || value === "reverted") return value;
  const code = quantity(value);
  if (code === 1n) return "success";
  return code === 0n ? "reverted" : undefined;
}

function topicAddress(topic: string | undefined): string | undefined {
  if (topic === undefined || !topic.startsWith(ADDRESS_TOPIC_PREFIX)) return undefined;
  return `0x${topic.slice(ADDRESS_TOPIC_PREFIX.length)}`;
}

function word(data: string, position: number): bigint {
  const start = 2 + position * WORD_CHARS;
  return BigInt(`0x${data.slice(start, start + WORD_CHARS)}`);
}

/** Validates every receipt log; any malformed or foreign log makes the flow unknown. */
function parseLogs(
  value: unknown,
  txHash: string,
  blockHash: string,
  blockNumber: bigint,
): ParsedLog[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const entries: readonly unknown[] = value;
  const parsed: ParsedLog[] = [];
  const seen = new Set<bigint>();
  for (const entry of entries) {
    if (!isRecord(entry)) return undefined;
    const {
      address,
      topics,
      data,
      logIndex,
      removed,
      transactionHash,
      blockHash: logBlockHash,
      blockNumber: logBlockNumber,
    } = entry as RawLog;
    const index = quantity(logIndex);
    if (
      index === undefined ||
      seen.has(index) ||
      (removed !== undefined && removed !== false) ||
      !isHex32(transactionHash) ||
      transactionHash.toLowerCase() !== txHash ||
      !isHex32(logBlockHash) ||
      logBlockHash.toLowerCase() !== blockHash ||
      (logBlockNumber !== undefined && quantity(logBlockNumber) !== blockNumber) ||
      !isAddress20(address) ||
      typeof data !== "string" ||
      !HEX_DATA.test(data) ||
      !Array.isArray(topics) ||
      topics.length > 4
    ) {
      return undefined;
    }
    const topicList: string[] = [];
    for (const topic of topics as readonly unknown[]) {
      if (!isHex32(topic)) return undefined;
      topicList.push(topic.toLowerCase());
    }
    seen.add(index);
    parsed.push({ index, address: address.toLowerCase(), topics: topicList, data: data.toLowerCase() });
  }
  return parsed.sort((left, right) => (left.index < right.index ? -1 : left.index > right.index ? 1 : 0));
}

export function validateSubmittedLiquidation(value: unknown): SubmittedLiquidation | undefined {
  try {
    if (!isRecord(value)) return undefined;
    const {
      chainId,
      hash,
      marketId,
      borrower,
      executor,
      treasury,
      morpho,
      loanToken,
      sender,
      submittedAt,
      detectedAt,
    } = value as RawSubmitted;
    if (
      typeof chainId !== "number" ||
      !Number.isSafeInteger(chainId) ||
      chainId <= 0 ||
      !isHex32(hash) ||
      !isHex32(marketId) ||
      !isAddress20(borrower) ||
      !isAddress20(executor) ||
      !isAddress20(treasury) ||
      !isAddress20(morpho) ||
      !isAddress20(loanToken) ||
      !isAddress20(sender) ||
      !isIsoDate(submittedAt) ||
      (detectedAt !== undefined && !isIsoDate(detectedAt)) ||
      isDegenerate(executor, treasury, morpho)
    ) {
      return undefined;
    }
    // Explicit copy: unknown fields (and anything secret in them) are dropped.
    const submitted: SubmittedLiquidation = {
      chainId,
      hash,
      marketId,
      borrower,
      executor,
      treasury,
      morpho,
      loanToken,
      sender,
      submittedAt,
    };
    if (typeof detectedAt === "string") submitted.detectedAt = detectedAt;
    return submitted;
  } catch {
    return undefined;
  }
}

function settle(context: unknown, value: unknown): LiquidationSettlement | undefined {
  if (!isRecord(context) || !isRecord(value)) return undefined;
  const { hash, sender, executor, marketId, borrower, treasury, morpho, loanToken } =
    context as RawSubmitted;
  const {
    transactionHash,
    from: txFrom,
    to: txTo,
    blockHash,
    blockNumber: rawBlockNumber,
    status: rawStatus,
    logs: rawLogs,
  } = value as RawReceipt;
  const blockNumber = quantity(rawBlockNumber);
  const status = parseStatus(rawStatus);
  if (
    !isHex32(hash) ||
    !isAddress20(sender) ||
    !isAddress20(executor) ||
    !isHex32(transactionHash) ||
    transactionHash.toLowerCase() !== hash.toLowerCase() ||
    !isAddress20(txFrom) ||
    txFrom.toLowerCase() !== sender.toLowerCase() ||
    !isAddress20(txTo) ||
    txTo.toLowerCase() !== executor.toLowerCase() ||
    !isHex32(blockHash) ||
    blockNumber === undefined ||
    blockNumber <= 0n ||
    status === undefined
  ) {
    return undefined;
  }

  const fees = calculateReceiptFees(value);
  const base = { hash, blockHash, blockNumber, fees };
  if (status === "reverted") {
    // No state change and no event required; fee completeness is reported by `fees`.
    return { status, ...base, grossProfitAssets: 0n, reason: "transaction reverted" };
  }

  const unverified = (reason: string, repaidAssets?: bigint): LiquidationSettlement => {
    const result: LiquidationSettlement = { status: "unverified", ...base, reason };
    if (repaidAssets !== undefined) result.repaidAssets = repaidAssets;
    return result;
  };

  if (
    !isHex32(marketId) ||
    !isAddress20(borrower) ||
    !isAddress20(treasury) ||
    !isAddress20(morpho) ||
    !isAddress20(loanToken)
  ) {
    return unverified("submitted context is malformed");
  }
  if (isDegenerate(executor, treasury, morpho)) {
    return unverified("executor, treasury and Morpho must be distinct");
  }
  const executorKey = executor.toLowerCase();
  const treasuryKey = treasury.toLowerCase();
  const morphoKey = morpho.toLowerCase();
  const loanKey = loanToken.toLowerCase();

  const logs = parseLogs(rawLogs, hash.toLowerCase(), blockHash.toLowerCase(), blockNumber);
  if (logs === undefined) return unverified("receipt logs missing or malformed");

  const [liquidation, ...otherLiquidations] = logs.filter(
    (log) => log.address === morphoKey && log.topics[0] === LIQUIDATE_TOPIC,
  );
  if (liquidation === undefined) return unverified("no Liquidate event from Morpho");
  if (otherLiquidations.length > 0) return unverified("multiple Liquidate events from Morpho");
  if (liquidation.topics.length !== 4 || liquidation.data.length !== 2 + 5 * WORD_CHARS) {
    return unverified("malformed Liquidate event");
  }
  if (
    liquidation.topics[1] !== marketId.toLowerCase() ||
    topicAddress(liquidation.topics[2]) !== executorKey ||
    topicAddress(liquidation.topics[3]) !== borrower.toLowerCase()
  ) {
    return unverified("Liquidate event does not match submission");
  }
  const repaidAssets = word(liquidation.data, 0);
  if (repaidAssets === 0n) return unverified("Liquidate event repaid zero assets");

  const transfers: LoanTransfer[] = [];
  for (const log of logs) {
    if (log.address !== loanKey || log.topics[0] !== TRANSFER_TOPIC) continue;
    const from = topicAddress(log.topics[1]);
    const to = topicAddress(log.topics[2]);
    if (
      log.topics.length !== 3 ||
      log.data.length !== 2 + WORD_CHARS ||
      from === undefined ||
      to === undefined
    ) {
      return unverified("malformed loan-token Transfer log", repaidAssets);
    }
    transfers.push({ index: log.index, from, to, amount: BigInt(log.data) });
  }

  const [repayment, ...otherRepayments] = transfers.filter(
    (transfer) => transfer.from === executorKey && transfer.to === morphoKey,
  );
  if (repayment === undefined || otherRepayments.length > 0) {
    return unverified("expected exactly one loan-token repayment to Morpho", repaidAssets);
  }
  if (repayment.index < liquidation.index) {
    return unverified("loan-token repayment precedes Liquidate event", repaidAssets);
  }
  if (repayment.amount !== repaidAssets) {
    return unverified("loan-token repayment differs from repaidAssets", repaidAssets);
  }

  // Realized gross: executor->treasury transfers after the repayment. Anything else
  // touching the executor or treasury after the repayment is unexplained.
  const inGroup = (address: string): boolean => address === executorKey || address === treasuryKey;
  let realized = 0n;
  let realizedTransfers = 0;
  for (const transfer of transfers) {
    if (transfer.index <= repayment.index) continue;
    if (!inGroup(transfer.from) && !inGroup(transfer.to)) continue;
    if (transfer.from !== executorKey || transfer.to !== treasuryKey) {
      return unverified("unexpected loan-token flow after repayment", repaidAssets);
    }
    realized += transfer.amount;
    realizedTransfers += 1;
  }
  if (realizedTransfers === 0) {
    return unverified("no executor-to-treasury transfer after repayment", repaidAssets);
  }

  // Independent check: external loan-token net inflow into {executor, treasury}.
  // Internal moves (such as the callback's skim of the old executor balance) cancel.
  let netInflow = 0n;
  for (const transfer of transfers) {
    const fromGroup = inGroup(transfer.from);
    const toGroup = inGroup(transfer.to);
    if (toGroup && transfer.from === morphoKey) {
      return unverified("unexpected loan-token transfer from Morpho", repaidAssets);
    }
    if (toGroup && !fromGroup) netInflow += transfer.amount;
    if (fromGroup && !toGroup) netInflow -= transfer.amount;
  }
  if (realized < 0n || netInflow !== realized) {
    return unverified("net loan-token inflow does not match treasury transfers", repaidAssets);
  }

  return { status: "liquidated", ...base, repaidAssets, grossProfitAssets: realized };
}

export function settleLiquidation(
  context: SubmittedLiquidation,
  receipt: unknown,
): LiquidationSettlement | undefined {
  try {
    return settle(context, receipt);
  } catch {
    return undefined;
  }
}
