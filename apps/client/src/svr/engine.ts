import fs from "node:fs";

import {
  SVR_DOMAIN,
  SVR_RUNTIME,
  type SvrConfig,
} from "@morpho-blue-liquidation-bot/config/svrAtlas";
import { hashTypedData, zeroAddress, type Hex } from "viem";

import { auctionGasReserve } from "./economics.js";
import { safeError } from "./logging.js";
import {
  parseAuction,
  solverTypes,
  wireOperation,
  type Auction,
  type SolverOperation,
} from "./protocol.js";
import { cancellableRead, withSvrReadSignal } from "./readContext.js";
import type { Prepared } from "./strategy.js";

export interface CanonicalHead {
  number: bigint;
  timestamp: bigint;
  hash: Hex;
  parentHash: Hex;
}
export type DraftValidator = (draft: Pick<Prepared, "data" | "bid">) => Promise<CanonicalHead>;
interface LiveChecks {
  payload: Hex;
  balance: bigint;
  head: Awaited<ReturnType<EngineDeps["head"]>>;
}
export interface ReservedAttempt {
  auctionId: string;
  operation: SolverOperation;
  borrower: Prepared["borrower"];
  fromBlock: bigint;
}
export interface EngineDeps {
  prepare: (
    a: Auction,
    signal?: AbortSignal,
    validateDraft?: DraftValidator,
  ) => Promise<Prepared | undefined>;
  head: () => Promise<{
    number: bigint;
    timestamp: bigint;
    hash: Hex;
    parentHash: Hex;
  }>;
  verify: (op: SolverOperation) => Promise<unknown>;
  bonded: () => Promise<bigint>;
  verifyAndBond?: (op: SolverOperation) => Promise<bigint>;
  reserve: (auctionId: string, risk: bigint, gasReserve: bigint, bonded: bigint) => void;
  authorized: () => Promise<void>;
  sign?: (parameters: {
    domain: typeof SVR_DOMAIN;
    types: typeof solverTypes;
    primaryType: "SolverOperation";
    message: SolverOperation;
  }) => Promise<Hex>;
  submit: (params: unknown[]) => Promise<unknown>;
  ready: () => boolean;
  log: (event: string, detail?: unknown) => void;
  onAttemptFinished?: (attempt: ReservedAttempt) => void | Promise<void>;
  remainingRisk?: () => bigint | undefined;
}
export class SvrEngine {
  private seen = new Map<string, number>();
  private active = 0;
  private stopped = false;
  private draining = false;
  private reservedCount = 0;
  private preparations = new Set<AbortController>();
  constructor(
    private cfg: SvrConfig,
    private deps: EngineDeps,
  ) {}
  stop() {
    this.stopped = true;
    // Only read-only preparations are cancellable. Reserved/signed attempts must
    // retain their slot and durable risk until the existing reconciliation ends.
    for (const controller of this.preparations) controller.abort(new Error("svr-stopped"));
  }
  private assertFresh(a: Auction) {
    if (this.stopped || fs.existsSync(this.cfg.killSwitchFile)) throw new Error("svr-stopped");
    if (Math.abs(Date.now() - a.receivedAt) > this.cfg.maxAuctionAgeMs)
      throw new Error("auction-too-old");
  }
  private snapshotMatches(head: Awaited<ReturnType<EngineDeps["head"]>>, p: Prepared) {
    if (this.cfg.executionProfile === "bounded-fast") {
      // The strategy queried the pinned block hash alongside execute(). A newer
      // head is not itself a reorg; do not impose an incorrect one-block RTT limit.
      if (head.number === p.blockNumber && head.hash !== p.blockHash) return false;
      if (head.number === p.blockNumber + 1n && head.parentHash !== p.blockHash) return false;
      return (
        p.canonicalHash === p.blockHash &&
        head.number >= p.blockNumber &&
        Math.abs(Date.now() - Number(p.blockTimestamp) * 1000) <= this.cfg.maxBlockAgeMs
      );
    }
    return (
      (head.number === p.blockNumber && head.hash === p.blockHash) ||
      (head.number === p.blockNumber + 1n && head.parentHash === p.blockHash)
    );
  }
  private async prepareWithinBudget(
    a: Auction,
    validateDraft?: (
      draft: Pick<Prepared, "data" | "bid">,
      signal: AbortSignal,
    ) => Promise<CanonicalHead>,
  ): Promise<Prepared | undefined> {
    const startedAt = Date.now();
    const remainingMs = a.receivedAt + this.cfg.maxAuctionAgeMs - startedAt;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    const result = (outcome: string, reason?: string) => {
      const completedAt = Date.now();
      this.deps.log("preparation-result", {
        id: a.id,
        outcome,
        elapsedMs: completedAt - startedAt,
        auctionAgeMs: completedAt - a.receivedAt,
        withinBudget:
          outcome !== "deadline-exceeded" &&
          Math.abs(completedAt - a.receivedAt) <= this.cfg.maxAuctionAgeMs,
        ...(reason === undefined ? {} : { reason }),
      });
    };
    this.preparations.add(controller);
    try {
      const interrupted = new Promise<never>((_resolve, reject) => {
        onAbort = () => {
          const reason: unknown = controller.signal.reason;
          reject(reason instanceof Error ? reason : new Error("preparation-aborted"));
        };
        controller.signal.addEventListener("abort", onAbort, { once: true });
        if (remainingMs <= 0) {
          controller.abort(new Error("auction-too-old"));
        } else {
          timer = setTimeout(() => {
            controller.abort(new Error("auction-too-old"));
          }, remainingMs);
        }
      });
      // The interruption listener is installed before invoking prepare, including
      // for synchronous throws or a stop() requested by the dependency itself.
      const preparing = Promise.resolve().then(() => {
        controller.signal.throwIfAborted();
        return this.deps.prepare(
          a,
          controller.signal,
          validateDraft ? (draft) => validateDraft(draft, controller.signal) : undefined,
        );
      });
      const prepared = await Promise.race([preparing, interrupted]);
      controller.signal.throwIfAborted();
      result(prepared ? "candidate" : "no-candidate");
      return prepared;
    } catch (error) {
      const reason = safeError(controller.signal.aborted ? controller.signal.reason : error);
      result(
        controller.signal.aborted
          ? reason === "svr-stopped"
            ? "stopped"
            : "deadline-exceeded"
          : "failed",
        reason,
      );
      throw controller.signal.aborted ? controller.signal.reason : error;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (onAbort) controller.signal.removeEventListener("abort", onAbort);
      this.preparations.delete(controller);
      // A failed earlier candidate may still have reads in flight. No result may
      // escape this completed preparation scope or overwrite later validation.
      if (!controller.signal.aborted) controller.abort(new Error("preparation-complete"));
    }
  }
  private operation(a: Auction, p: Pick<Prepared, "data" | "bid">): SolverOperation {
    return {
      from: this.cfg.signer!,
      to: a.to,
      value: 0n,
      gas: this.cfg.solverGas,
      maxFeePerGas: a.maxFeePerGas,
      deadline: a.deadline,
      solver: this.cfg.solver!,
      control: a.control,
      userOpHash: a.userOpHash,
      bidToken: zeroAddress,
      bidAmount: p.bid,
      data: p.data,
    };
  }
  private payload(op: SolverOperation) {
    return hashTypedData({
      domain: SVR_DOMAIN,
      types: solverTypes,
      primaryType: "SolverOperation",
      message: op,
    });
  }
  private async readLiveChecks(op: SolverOperation, signal: AbortSignal): Promise<LiveChecks> {
    const startedAt = Date.now();
    // Capture identity before any await; do not label checks using mutated input later.
    const payload = this.payload(op);
    try {
      const [balance, head] = await withSvrReadSignal(signal, () =>
        cancellableRead(
          () =>
            Promise.all([
              this.deps.verifyAndBond
                ? this.deps.verifyAndBond(op)
                : Promise.all([this.deps.verify(op), this.deps.bonded()]).then(
                    ([, value]) => value,
                  ),
              this.deps.head(),
              this.deps.authorized(),
            ]),
          signal,
        ),
      );
      signal.throwIfAborted();
      if (typeof balance !== "bigint" || balance < 0n) throw new Error("invalid-bonded-balance");
      return { payload, balance, head };
    } finally {
      this.deps.log("live-validation-read", {
        elapsedMs: Date.now() - startedAt,
        aborted: signal.aborted,
      });
    }
  }
  private async validationWithinBudget(a: Auction, op: SolverOperation) {
    const remainingMs = a.receivedAt + this.cfg.maxAuctionAgeMs - Date.now();
    const controller = new AbortController();
    this.preparations.add(controller);
    const timer = setTimeout(
      () => {
        controller.abort(new Error("auction-too-old"));
      },
      Math.max(0, remainingMs),
    );
    try {
      this.assertFresh(a);
      if (remainingMs <= 0) controller.abort(new Error("auction-too-old"));
      return await this.readLiveChecks(op, controller.signal);
    } finally {
      clearTimeout(timer);
      this.preparations.delete(controller);
    }
  }
  async handle(raw: unknown) {
    let a: Auction | undefined;
    try {
      a = parseAuction(raw);
    } catch {
      this.deps.log("invalid-auction");
      return;
    }
    if (!a) return;
    if (this.stopped || this.draining || this.seen.has(a.id)) return;
    // Key by auction ID, NOT userOpHash/feed/block: independent parallel auctions must remain eligible.
    this.seen.set(a.id, Date.now());
    for (const [key, t] of this.seen)
      if (Date.now() - t > SVR_RUNTIME.auctionCacheMs) this.seen.delete(key);
    if (this.seen.size > SVR_RUNTIME.maxSeenAuctions) {
      this.stop();
      this.deps.log("auction-cache-limit");
      return;
    }
    this.deps.log("auction", {
      id: a.id,
      deadline: a.deadline,
      feed: a.aggregator,
      medianPrice: a.medianPrice,
      userOpHash: a.userOpHash,
    });
    if (this.cfg.mode === "observe") {
      this.deps.log("observe-only", { id: a.id });
      return;
    }
    if (this.cfg.maxConcurrentAuctions > 0 && this.active >= this.cfg.maxConcurrentAuctions) {
      this.deps.log("capacity-skip", { id: a.id });
      return;
    }
    this.active++;
    let reserved: ReservedAttempt | undefined;
    let fastController: AbortController | undefined;
    let fastTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      this.assertFresh(a);
      // An unaffordable oracle envelope is known from the notification alone.
      // Do not spend the auction deadline on forecasts/head/bond reads that cannot lead to a bid.
      const requiredGasReserve = auctionGasReserve(a.maxFeePerGas, a.gas, this.cfg);
      const remainingRisk = this.deps.remainingRisk?.();
      this.deps.log("auction-gas-budget", {
        id: a.id,
        oracleMaxFeePerGas: a.maxFeePerGas,
        userGas: a.gas,
        requiredGasReserve,
        maxGasReserve: this.cfg.maxGasReserveWei,
        maxAuctionRisk: this.cfg.maxAuctionRiskWei,
        remainingRisk,
      });
      if (requiredGasReserve > this.cfg.maxGasReserveWei) throw new Error("gas-reserve-cap");
      if (requiredGasReserve >= this.cfg.maxAuctionRiskWei)
        throw new Error("per-auction-risk-no-bid-space");
      if (remainingRisk !== undefined && requiredGasReserve >= remainingRisk)
        throw new Error("remaining-risk-no-bid-space");
      const fast = this.cfg.executionProfile === "bounded-fast";
      if (fast && !this.cfg.trial?.allowGasLoss)
        throw new Error("fast-profile-requires-bounded-gas-loss");
      // Bond, head and local admission are independent of the eventual calldata/bid.
      // Start them alongside the single execute forecast, not in a second RPC round.
      let context: Promise<{ balance: bigint; head: CanonicalHead }> | undefined;
      if (fast && this.cfg.mode === "live") {
        fastController = new AbortController();
        const signal = fastController.signal;
        this.preparations.add(fastController);
        fastTimer = setTimeout(
          () => {
            fastController!.abort(new Error("auction-too-old"));
          },
          Math.max(0, a.receivedAt + this.cfg.maxAuctionAgeMs - Date.now()),
        );
        context = withSvrReadSignal(signal, () =>
          cancellableRead(async () => {
            const [balance, head] = await Promise.all([
              this.deps.bonded(),
              this.deps.head(),
              this.deps.authorized(),
            ]);
            if (typeof balance !== "bigint" || balance < 0n)
              throw new Error("invalid-bonded-balance");
            return { balance, head };
          }, signal),
        );
        // An earlier no-candidate/forecast failure still owns and cancels this read.
        void context.catch(() => {});
      }
      let validated: LiveChecks | undefined;
      let validationSequence = 0;
      const p = await this.prepareWithinBudget(
        a,
        this.cfg.mode === "live" && !fast
          ? async (draft, signal) => {
              if (!this.deps.sign || !this.deps.ready()) throw new Error("live-unavailable");
              const sequence = ++validationSequence;
              const checks = await this.readLiveChecks(this.operation(a, draft), signal);
              signal.throwIfAborted();
              if (sequence === validationSequence) validated = checks;
              return checks.head;
            }
          : undefined,
      );
      if (!p) {
        // Preserve the actual preparation result even if freshness then fails.
        this.deps.log("no-profitable-candidate", { id: a.id });
      }
      this.assertFresh(a);
      if (!p) return;
      this.deps.log("forecast", { id: a.id, ...p });
      if (this.cfg.mode === "shadow") return;
      if (!this.deps.sign || !this.deps.ready()) throw new Error("live-unavailable");
      if (
        p.bid <= 0n ||
        p.bid > this.cfg.maxBidWei ||
        p.gasReserve < requiredGasReserve ||
        p.gasReserve > this.cfg.maxGasReserveWei ||
        typeof this.cfg.maxAuctionRiskWei !== "bigint" ||
        this.cfg.maxAuctionRiskWei <= 0n ||
        p.bid + p.gasReserve > this.cfg.maxAuctionRiskWei ||
        p.expectedNative <
          p.bid + (this.cfg.trial?.allowGasLoss ? 0n : p.gasReserve) + this.cfg.minNetProfitWei
      )
        throw new Error("live-profit-or-risk-guard");
      const op = this.operation(a, p);
      // Reuse only checks for the exact full operation produced during THIS preparation.
      // A changed candidate, bid, calldata or auction can never inherit earlier verification.
      // EIP-712 domain/contract identity are checked at startup; hashing is local.
      // Fast mode removes only the redundant getSolverPayload RPC, not signature binding.
      const checks = context
        ? { ...(await context), payload: this.payload(op) }
        : validated?.payload === this.payload(op)
          ? validated
          : await this.validationWithinBudget(a, op);
      const { balance, head } = checks;
      this.assertFresh(a);
      if (balance < p.gasReserve) throw new Error("insufficient-bonded-gas");
      if (
        head.number >= a.deadline ||
        !this.snapshotMatches(head, p) ||
        Math.abs(Date.now() - Number(head.timestamp) * 1000) > this.cfg.maxBlockAgeMs
      )
        throw new Error("stale-snapshot-or-expired-block");
      // Recheck after awaits: a second in-flight handler must not sign after the first reservation.
      if (this.draining) throw new Error("trial-already-draining");
      this.deps.reserve(a.id, p.bid + p.gasReserve, p.gasReserve, balance);
      reserved = { auctionId: a.id, operation: op, borrower: p.borrower, fromBlock: p.blockNumber };
      this.reservedCount++;
      if (this.cfg.trial) {
        const limit = this.cfg.trial.maxAttempts ?? 1;
        const remaining = this.deps.remainingRisk?.();
        this.draining = (limit > 0 && this.reservedCount >= limit) || remaining === 0n;
      }
      this.deps.log("attempt-reserved", { ...reserved, trialId: this.cfg.trial?.id });
      // Unknown responses never trigger automatic retry; draining does not abort THIS attempt.
      const signature = await this.deps.sign({
        domain: SVR_DOMAIN,
        types: solverTypes,
        primaryType: "SolverOperation",
        message: op,
      });
      this.deps.log("operation-signed", { id: a.id });
      // Reuse the head observed in THIS auction. Time/deadline and admission are
      // still checked after signing; accepting state races is charged to the risk budget.
      const [finalHead] = await Promise.all([
        fast ? Promise.resolve(head) : this.deps.head(),
        this.deps.authorized(),
      ]);
      this.assertFresh(a);
      if (
        finalHead.number >= a.deadline ||
        !this.snapshotMatches(finalHead, p) ||
        Math.abs(Date.now() - Number(finalHead.timestamp) * 1000) > this.cfg.maxBlockAgeMs
      )
        throw new Error("head-changed-during-signing");
      if (!this.deps.ready()) throw new Error("gateway-disconnected-before-submit");
      this.deps.log("submission-attempted", { id: a.id });
      const ack = await this.deps.submit([
        { auction_id: a.id, auction_solution: wireOperation(op, signature) },
      ]);
      this.deps.log("submission-ack-not-settlement", {
        id: a.id,
        userOpHash: a.userOpHash,
        ackReceived: ack !== undefined,
      });
    } catch (e) {
      this.deps.log("auction-skipped-or-unconfirmed", { id: a.id, reason: safeError(e) });
    } finally {
      if (fastTimer !== undefined) clearTimeout(fastTimer);
      if (fastController) {
        fastController.abort(new Error("attempt-preparation-finished"));
        this.preparations.delete(fastController);
      }
      try {
        if (reserved) await this.deps.onAttemptFinished?.(reserved);
      } catch (e) {
        this.deps.log("settlement-unconfirmed", { id: a.id, reason: safeError(e) });
      } finally {
        this.active--;
      }
    }
  }
}
