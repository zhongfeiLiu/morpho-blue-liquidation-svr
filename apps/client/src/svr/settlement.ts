import { SVR_BASE as B, SVR_DOMAIN } from "@morpho-blue-liquidation-bot/config/svrAtlas";
import {
  decodeFunctionData,
  hashTypedData,
  parseAbi,
  parseEventLogs,
  type Address,
  type Hex,
} from "viem";

import { morphoBlueAbi } from "../abis/morpho/morphoBlue.js";

import { solverTypes, type SolverOperation } from "./protocol.js";
import type { SvrClient } from "./strategy.js";

const userTuple =
  "(address from,address to,uint256 value,uint256 gas,uint256 maxFeePerGas,uint256 nonce,uint256 deadline,address dapp,address control,uint32 callConfig,uint32 dappGasLimit,uint32 solverGasLimit,uint24 bundlerSurchargeRate,address sessionKey,bytes data,bytes signature)";
const solverTuple =
  "(address from,address to,uint256 value,uint256 gas,uint256 maxFeePerGas,uint256 deadline,address solver,address control,bytes32 userOpHash,address bidToken,uint256 bidAmount,bytes data,bytes signature)";
const dappTuple =
  "(address from,address to,uint256 nonce,uint256 deadline,address control,address bundler,bytes32 userOpHash,bytes32 callChainHash,bytes signature)";
export const settlementMetacallAbi = parseAbi([
  `function metacall(${userTuple} userOp,${solverTuple}[] solverOps,${dappTuple} dAppOp,address gasRefundBeneficiary) payable returns(bool)`,
]);
export const settlementAtlasAbi = parseAbi([
  "event SolverTxResult(address indexed solverTo,address indexed solverFrom,address indexed dAppControl,address bidToken,uint256 bidAmount,bool executed,bool success,uint256 result)",
]);
export const settlementSolverAbi = parseAbi([
  "event LiquidationExecuted(bytes32 indexed marketId,address indexed borrower,uint256 seizedAssets,uint256 repaidAssets,uint256 nativeProfitBeforeBid)",
]);

export type SettlementClient = Pick<
  SvrClient,
  "getBlockNumber" | "getLogs" | "getTransaction" | "getTransactionReceipt" | "getBlock"
>;
export interface SettlementAttempt {
  /** Unsigned fields only. No key, signature or query-API authentication is needed. */
  op: SolverOperation;
  borrower: Address;
  fromBlock: bigint;
}
export interface SettlementOptions {
  timeoutMs?: number;
  pollIntervalMs?: number;
  requestTimeoutMs?: number;
  maxBlockRange?: number;
  confirmations?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}
export interface SvrSettlement {
  status: "liquidation-confirmed" | "solver-failed" | "unconfirmed";
  liquidationConfirmed: boolean;
  solverOpHash: Hex;
  transactionHash: Hex | null;
  blockHash: Hex | null;
  blockNumber: bigint | null;
  confirmations: number;
  repaidAssets: bigint | null;
  seizedAssets: bigint | null;
  nativeProfitBeforeBid: bigint | null;
  /** Bundled transaction gas is not attributable to this solver without fee reconciliation. */
  feesWei: null;
  netProfitWei: null;
  reason: string;
  rpcErrors: number;
}

const same = (a: string | null | undefined, b: string | null | undefined) =>
  typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();
export const settlementOperationHash = (op: SolverOperation) =>
  hashTypedData({
    domain: SVR_DOMAIN,
    types: solverTypes,
    primaryType: "SolverOperation",
    message: op,
  });

/** Read-only, finite reconciliation. An absent event/failed RPC is never evidence of losing a bid. */
export async function pollSvrSettlement(
  client: SettlementClient,
  attempt: SettlementAttempt,
  options: SettlementOptions = {},
): Promise<SvrSettlement> {
  const integer = (value: number | undefined, fallback: number, min: number, max: number) => {
    const n = value ?? fallback;
    if (!Number.isSafeInteger(n) || n < min || n > max)
      throw new Error("invalid-settlement-options");
    return n;
  };
  const timeoutMs = integer(options.timeoutMs, 45000, 1, 120000);
  const pollIntervalMs = integer(options.pollIntervalMs, 2000, 1, 10000);
  const requestTimeoutMs = integer(options.requestTimeoutMs, 3000, 1, 10000);
  const range = BigInt(integer(options.maxBlockRange, 64, 1, 128));
  const requiredConfirmations = integer(options.confirmations, 2, 2, 64);
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const op = attempt.op;
  const solverOpHash = settlementOperationHash(op);
  if (
    attempt.fromBlock < 0n ||
    op.deadline < attempt.fromBlock ||
    !same(op.to, B.atlas) ||
    !same(op.control, B.control)
  )
    throw new Error("invalid-settlement-attempt");
  const base: SvrSettlement = {
    status: "unconfirmed",
    liquidationConfirmed: false,
    solverOpHash,
    transactionHash: null,
    blockHash: null,
    blockNumber: null,
    confirmations: 0,
    repaidAssets: null,
    seizedAssets: null,
    nativeProfitBeforeBid: null,
    feesWei: null,
    netProfitWei: null,
    reason: "no-matching-settlement-observed",
    rpcErrors: 0,
  };
  const endTime = now() + timeoutMs;
  const rangeEnd = attempt.fromBlock + range - 1n;
  const lastBlock = op.deadline < rangeEnd ? op.deadline : rangeEnd;
  let last = { ...base };

  // Bound individual RPC waits as well as the loop; even a hung provider cannot extend this forever.
  const read = async <T>(fn: () => Promise<T>): Promise<T> => {
    const remaining = Math.min(requestTimeoutMs, endTime - now());
    if (remaining <= 0) throw new Error("settlement-deadline");
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        Promise.resolve().then(fn),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(new Error("settlement-rpc-timeout"));
          }, remaining);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };
  const maxPolls = Math.ceil(timeoutMs / pollIntervalMs) + 1;
  for (let poll = 0; poll < maxPolls && now() < endTime; poll++) {
    try {
      const head = await read(() => client.getBlockNumber({ cacheTime: 0 }));
      const toBlock = head < lastBlock ? head : lastBlock;
      if (toBlock >= attempt.fromBlock) {
        const logs = await read(() =>
          client.getLogs({
            address: B.atlas,
            event: settlementAtlasAbi[0],
            args: { solverTo: op.solver, solverFrom: op.from, dAppControl: op.control },
            fromBlock: attempt.fromBlock,
            toBlock,
            strict: true,
          }),
        );
        if (logs.length > 128) return { ...last, reason: "settlement-log-limit" };
        const examined = new Set<Hex>();
        for (const log of logs) {
          if (
            log.removed ||
            !log.transactionHash ||
            !log.blockHash ||
            log.blockNumber === null ||
            log.blockNumber < attempt.fromBlock ||
            log.blockNumber > toBlock ||
            examined.has(log.transactionHash)
          )
            continue;
          examined.add(log.transactionHash);
          const receipt = await read(() =>
            client.getTransactionReceipt({ hash: log.transactionHash }),
          );
          if (
            !same(receipt.transactionHash, log.transactionHash) ||
            !same(receipt.blockHash, log.blockHash) ||
            receipt.blockNumber !== log.blockNumber ||
            !same(receipt.to, B.atlas)
          )
            continue;
          const transaction = await read(() =>
            client.getTransaction({ hash: receipt.transactionHash }),
          );
          if (
            !same(transaction.hash, receipt.transactionHash) ||
            !same(transaction.to, B.atlas) ||
            !same(transaction.blockHash, receipt.blockHash) ||
            transaction.blockNumber !== receipt.blockNumber
          )
            continue;
          let included: readonly SolverOperation[];
          try {
            const decoded = decodeFunctionData({
              abi: settlementMetacallAbi,
              data: transaction.input,
            });
            included = decoded.args[1];
          } catch {
            last.reason = "metacall-calldata-unverified";
            continue;
          }
          // SolverTxResult lacks an operation hash. Reject ambiguous repeated identities
          // rather than attributing a different operation's successful event to this one.
          const identities = included.filter(
            (x) =>
              same(x.solver, op.solver) &&
              same(x.from, op.from) &&
              same(x.control, op.control) &&
              same(x.bidToken, op.bidToken) &&
              x.bidAmount === op.bidAmount,
          );
          if (identities.length !== 1 || settlementOperationHash(identities[0]!) !== solverOpHash) {
            last.reason = "solver-operation-not-uniquely-matched";
            continue;
          }
          const block = await read(() => client.getBlock({ blockNumber: receipt.blockNumber }));
          if (!same(block.hash, receipt.blockHash)) {
            last.reason = "settlement-reorg-unconfirmed";
            continue;
          }
          const confirmations = head >= receipt.blockNumber ? head - receipt.blockNumber + 1n : 0n;
          last = {
            ...base,
            rpcErrors: last.rpcErrors,
            transactionHash: receipt.transactionHash,
            blockHash: receipt.blockHash,
            blockNumber: receipt.blockNumber,
            confirmations: Number(confirmations),
            reason: "awaiting-confirmations",
          };
          if (confirmations < BigInt(requiredConfirmations)) continue;
          if (receipt.status !== "success") {
            last.reason = "outer-receipt-not-successful";
            continue;
          }
          const receiptLogs = receipt.logs.filter(
            (x) =>
              !x.removed &&
              same(x.transactionHash, receipt.transactionHash) &&
              same(x.blockHash, receipt.blockHash) &&
              x.blockNumber === receipt.blockNumber &&
              x.logIndex !== null,
          );
          const results = parseEventLogs({
            abi: settlementAtlasAbi,
            logs: receiptLogs.filter((x) => same(x.address, B.atlas)),
            strict: true,
          }).filter(
            ({ args }) =>
              same(args.solverTo, op.solver) &&
              same(args.solverFrom, op.from) &&
              same(args.dAppControl, op.control) &&
              same(args.bidToken, op.bidToken) &&
              args.bidAmount === op.bidAmount,
          );
          if (results.length !== 1) {
            last.reason = "atlas-result-not-uniquely-matched";
            continue;
          }
          const result = results[0]!;
          if (!result.args.executed || !result.args.success || result.args.result !== 0n)
            return { ...last, status: "solver-failed", reason: "matching-atlas-solver-failed" };
          const solverEvents = parseEventLogs({
            abi: settlementSolverAbi,
            logs: receiptLogs.filter((x) => same(x.address, op.solver)),
            strict: true,
          }).filter(
            ({ args }) => same(args.marketId, B.marketId) && same(args.borrower, attempt.borrower),
          );
          const liquidations = parseEventLogs({
            abi: morphoBlueAbi,
            eventName: "Liquidate",
            logs: receiptLogs.filter((x) => same(x.address, B.morpho)),
            strict: true,
          }).filter(
            ({ args }) =>
              same(args.id, B.marketId) &&
              same(args.caller, op.solver) &&
              same(args.borrower, attempt.borrower),
          );
          if (solverEvents.length !== 1 || liquidations.length !== 1) {
            last.reason = "liquidation-events-not-uniquely-matched";
            continue;
          }
          const executed = solverEvents[0]!,
            liquidation = liquidations[0]!;
          if (
            executed.args.repaidAssets <= 0n ||
            executed.args.seizedAssets <= 0n ||
            executed.args.nativeProfitBeforeBid <= op.bidAmount ||
            executed.args.repaidAssets !== liquidation.args.repaidAssets ||
            executed.args.seizedAssets !== liquidation.args.seizedAssets ||
            liquidation.logIndex >= executed.logIndex ||
            executed.logIndex >= result.logIndex
          ) {
            last.reason = "liquidation-event-correlation-mismatch";
            continue;
          }
          return {
            ...last,
            status: "liquidation-confirmed",
            liquidationConfirmed: true,
            repaidAssets: executed.args.repaidAssets,
            seizedAssets: executed.args.seizedAssets,
            nativeProfitBeforeBid: executed.args.nativeProfitBeforeBid,
            reason: "exact-operation-and-three-onchain-events-confirmed",
          };
        }
      }
      if (head >= lastBlock + BigInt(requiredConfirmations - 1))
        return {
          ...last,
          reason:
            last.reason !== base.reason
              ? last.reason
              : lastBlock < op.deadline
                ? "settlement-range-limit-unconfirmed"
                : "deadline-passed-no-matching-settlement",
        };
    } catch {
      last.rpcErrors++;
      last.reason = "rpc-error-unconfirmed";
    }
    const remaining = endTime - now();
    if (remaining > 0) await sleep(Math.min(pollIntervalMs, remaining));
  }
  return last;
}
