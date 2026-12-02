import {
  SVR_BASE as B,
  SVR_RUNTIME,
  type SvrConfig,
} from "@morpho-blue-liquidation-bot/config/svrAtlas";
import {
  createPublicClient,
  decodeFunctionResult,
  encodeFunctionData,
  getAddress,
  isAddress,
  parseAbi,
  http,
  type Address,
  type Hex,
  type MulticallReturnType,
} from "viem";
import { base } from "viem/chains";

import { morphoBlueAbi } from "../abis/morpho/morphoBlue.js";

import { CandidateHttpError, type CandidateRefreshOptions } from "./candidateStartup.js";
import { accruedBorrowAssets, bidBudget, liquidationSize } from "./economics.js";
import type { DraftValidator } from "./engine.js";
import { safeError } from "./logging.js";
import { solverAbi, type Auction } from "./protocol.js";
import { quotePair } from "./quotePair.js";
import { cancellableRead, createSvrReadFetch, withSvrReadSignal } from "./readContext.js";
import {
  classifySnapshotFailure,
  snapshotBackoff,
  SnapshotRefreshError,
  type SnapshotStage,
} from "./snapshotFailure.js";
export const feedAbi = parseAbi([
  "function BASE_FEED_1() view returns(address)",
  "function BASE_FEED_2() view returns(address)",
  "function QUOTE_FEED_1() view returns(address)",
  "function QUOTE_FEED_2() view returns(address)",
  "function aggregator() view returns(address)",
  "function price() view returns(uint256)",
  "function latestRoundData() view returns(uint80,int256,uint256,uint256,uint80)",
]);
const rateAbi = parseAbi([
  "function borrowRateView((address loanToken,address collateralToken,address oracle,address irm,uint256 lltv),(uint128 totalSupplyAssets,uint128 totalSupplyShares,uint128 totalBorrowAssets,uint128 totalBorrowShares,uint128 lastUpdate,uint128 fee)) view returns(uint256)",
]);
export const marketParams = {
  loanToken: B.usdc,
  collateralToken: B.collateral,
  oracle: B.oracle,
  irm: B.irm,
  lltv: B.lltv,
};
export const createSvrClient = (cfg: SvrConfig) =>
  createPublicClient({
    chain: base,
    // A before/after-signing freshness check must query the actual head, not
    // viem's default short-lived block-number cache.
    cacheTime: 0,
    transport: http(cfg.rpcUrl, {
      retryCount: 0,
      timeout: cfg.rpcTimeoutMs,
      fetchFn: createSvrReadFetch(cfg.rpcTimeoutMs),
    }),
  });
export type SvrClient = ReturnType<typeof createSvrClient>;
export interface Prepared {
  blockNumber: bigint;
  blockHash: Hex;
  blockTimestamp: bigint;
  borrower: Address;
  data: Hex;
  expectedNative: bigint;
  bid: bigint;
  gasReserve: bigint;
  minNet: bigint;
  forecastOnly: true;
  /** Explicit canonical pinned-block witness, not a head-distance assumption. */
  canonicalHash?: Hex;
}
interface StrategySnapshot {
  block: { number: bigint; hash: Hex; timestamp: bigint };
  candidates: Address[];
  candidateAt: number;
  market: readonly [bigint, bigint, bigint, bigint, bigint, bigint];
  rate: bigint;
  positions: readonly (readonly [bigint, bigint, bigint])[];
}
export class SvrStrategy {
  private snapshot?: StrategySnapshot;
  private warming?: Promise<void>;
  private warmController?: AbortController;
  private stopped = false;
  private nextWarmAt = 0;
  private warmFailures = 0;
  private warmSessionEndsAt?: number;
  private warmRetryBeyondSession = false;

  candidates: Address[] = [];
  candidateAt = 0;
  private refreshing = false;
  private candidateController?: AbortController;
  constructor(
    public cfg: SvrConfig,
    public client: SvrClient,
    private log: (event: string, detail?: unknown) => void,
    private readonly snapshotClient: SvrClient = client,
  ) {}
  async refreshCandidates(options?: CandidateRefreshOptions) {
    if (this.stopped || this.refreshing) return;
    const timeoutMs = options?.timeoutMs ?? this.cfg.rpcTimeoutMs;
    if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 10000)
      throw new Error("candidate-timeout-invalid");
    options?.signal.throwIfAborted();
    this.refreshing = true;
    const controller = new AbortController();
    this.candidateController = controller;
    const scope = options
      ? AbortSignal.any([controller.signal, options.signal])
      : controller.signal;
    try {
      const users: Address[] = [];
      let total = 0;
      for (let skip = 0; skip < this.cfg.maxCandidates; skip += SVR_RUNTIME.pageSize) {
        const first = Math.min(SVR_RUNTIME.pageSize, this.cfg.maxCandidates - skip);
        const signal = AbortSignal.any([scope, AbortSignal.timeout(timeoutMs)]);
        const response = await cancellableRead(
          () =>
            fetch(this.cfg.apiUrl, {
              method: "POST",
              headers: { "content-type": "application/json" },
              signal,
              body: JSON.stringify({
                query: `query($skip:Int!,$first:Int!){marketPositions(skip:$skip,first:$first,where:{chainId_in:[${B.chainId}],marketUniqueKey_in:["${B.marketId}"],healthFactor_lte:${SVR_RUNTIME.candidateHealthFactor}},orderBy:HealthFactor,orderDirection:Asc){pageInfo{countTotal} items{user{address}}}}`,
                variables: { skip, first },
              }),
            }),
          signal,
        );
        if (!response.ok) throw new CandidateHttpError(response.status);
        const j = (await cancellableRead(() => response.json(), signal)) as {
          errors?: unknown;
          data?: {
            marketPositions: {
              pageInfo: { countTotal: number };
              items: { user: { address: string } }[];
            };
          };
        };
        if (!j || j.errors || !j.data) throw new Error("candidate-api-query");
        const page = j.data.marketPositions;
        if (
          !page?.pageInfo ||
          !Number.isSafeInteger(page.pageInfo.countTotal) ||
          page.pageInfo.countTotal < 0 ||
          !Array.isArray(page.items)
        )
          throw new Error("candidate-api-data");
        total = page.pageInfo.countTotal;
        for (const x of page.items) {
          if (!x?.user || typeof x.user.address !== "string" || !isAddress(x.user.address))
            throw new Error("candidate-api-address");
          users.push(getAddress(x.user.address));
        }
        if (page.items.length < first) break;
      }
      scope.throwIfAborted();
      if (this.stopped) return;
      this.candidates = [...new Set(users)];
      this.candidateAt = Date.now();
      this.log("candidates", {
        count: this.candidates.length,
        total,
        truncated: total > this.candidates.length,
      });
    } finally {
      this.refreshing = false;
      if (this.candidateController === controller) this.candidateController = undefined;
    }
  }
  stop() {
    this.stopped = true;
    this.warmController?.abort(new Error("svr-stopped"));
    this.candidateController?.abort(new Error("svr-stopped"));
    this.snapshot = undefined;
  }

  private checkSnapshot(snapshot: StrategySnapshot) {
    // Borrower addresses do not expire. Fast mode always reloads their on-chain
    // positions; old discovery may miss NEW borrowers, but is not a reason to
    // reject already-known borrowers with freshly verified state.
    if (
      this.cfg.executionProfile !== "bounded-fast" &&
      Date.now() - snapshot.candidateAt > this.cfg.maxCandidateAgeMs
    )
      throw new Error("candidate-cache-stale");
    if (Math.abs(Date.now() - Number(snapshot.block.timestamp) * 1000) > this.cfg.maxBlockAgeMs)
      throw new Error("chain-head-stale");
  }

  setWarmSessionDeadline(deadline: number) {
    if (!Number.isFinite(deadline)) throw new Error("snapshot-session-deadline-invalid");
    this.warmSessionEndsAt = deadline;
    // Startup may discover a long Retry-After before the actual run window begins.
    // Keep that gate at the finalized session end rather than retrying a few ms early.
    if (this.warmRetryBeyondSession) this.nextWarmAt = deadline;
  }

  /** Refresh outside the auction window. Nothing here can sign or reserve risk. */
  async refreshSnapshot() {
    if (
      this.stopped ||
      this.warming ||
      Date.now() < this.nextWarmAt ||
      (this.warmSessionEndsAt !== undefined && Date.now() >= this.warmSessionEndsAt)
    )
      return;
    const controller = new AbortController();
    this.warmController = controller;
    const timer = setTimeout(() => {
      controller.abort(new Error("snapshot-read-deadline"));
    }, this.cfg.rpcTimeoutMs);
    const started = Date.now();
    let stage: SnapshotStage = "head";
    const task = withSvrReadSignal(controller.signal, async () => {
      const candidates = [...this.candidates],
        candidateAt = this.candidateAt;
      if (
        this.cfg.executionProfile !== "bounded-fast" &&
        Date.now() - candidateAt > this.cfg.maxCandidateAgeMs
      )
        throw new Error("candidate-cache-stale");
      const block = await cancellableRead(
        () => this.snapshotClient.getBlock({ blockTag: "latest" }),
        controller.signal,
      );
      const previous = this.snapshot;
      if (
        previous &&
        previous.block.hash === block.hash &&
        previous.block.number === block.number &&
        previous.candidates.length === candidates.length &&
        previous.candidates.every((v, i) => v === candidates[i])
      ) {
        controller.signal.throwIfAborted();
        this.checkSnapshot({ ...previous, candidateAt });
        this.snapshot = { ...previous, candidateAt };
        return;
      }
      const snapshot = await this.readSnapshot(
        candidates,
        candidateAt,
        controller.signal,
        block,
        (value) => {
          stage = value;
        },
        this.snapshotClient,
      );
      controller.signal.throwIfAborted();
      if (this.stopped) return;
      stage = "snapshot-validate";
      this.checkSnapshot(snapshot);
      // Only this single-flight warmer publishes; per-auction reads never update shared state.
      this.snapshot = snapshot;
      this.log("snapshot-ready", {
        blockNumber: snapshot.block.number,
        count: candidates.length,
        elapsedMs: Date.now() - started,
        candidateDiscoveryAgeMs: Date.now() - candidateAt,
      });
    });
    this.warming = task;
    try {
      await task;
      this.warmFailures = 0;
      this.warmRetryBeyondSession = false;
      // Faster merged reads must not increase the polling load above one start per Base block.
      this.nextWarmAt = Math.max(
        Date.now(),
        started + (this.cfg.executionProfile === "bounded-fast" ? 500 : 2000),
      );
    } catch (error) {
      const now = Date.now();
      const failure = classifySnapshotFailure(error, now);
      const transient = ["rate-limited", "timeout", "network"].includes(failure.kind);
      this.warmFailures = transient ? Math.min(this.warmFailures + 1, 5) : 0;
      const backoff = snapshotBackoff(
        failure,
        this.warmFailures,
        now,
        this.warmSessionEndsAt ?? now + this.cfg.durationMs,
      );
      this.nextWarmAt = backoff.nextWarmAt;
      this.warmRetryBeyondSession = backoff.retryAfterBeyondSession;
      throw new SnapshotRefreshError(
        {
          ...failure,
          stage,
          elapsedMs: now - started,
          backoffMs: backoff.backoffMs,
          ...(backoff.backoffMs ? { nextRetryAt: new Date(backoff.nextWarmAt).toISOString() } : {}),
          retryAfterBeyondSession: backoff.retryAfterBeyondSession,
        },
        error,
      );
    } finally {
      // A rejected aggregate must not leave sibling/chunk requests alive into the next round.
      controller.abort(new Error("snapshot-read-finished"));
      clearTimeout(timer);
      if (this.warming === task) this.warming = undefined;
      if (this.warmController === controller) this.warmController = undefined;
    }
  }

  private async readSnapshot(
    candidates: Address[],
    candidateAt: number,
    signal?: AbortSignal,
    knownBlock?: { number: bigint | null; hash: Hex | null; timestamp: bigint },
    onStage?: (stage: SnapshotStage) => void,
    client: SvrClient = this.client,
  ): Promise<StrategySnapshot> {
    const cfg = this.cfg;
    const block =
      knownBlock ?? (await cancellableRead(() => client.getBlock({ blockTag: "latest" }), signal));
    if (
      !block.number ||
      !block.hash ||
      Math.abs(Date.now() - Number(block.timestamp) * 1000) > cfg.maxBlockAgeMs
    )
      throw new Error("chain-head-stale");
    if (cfg.executionProfile !== "bounded-fast" && Date.now() - candidateAt > cfg.maxCandidateAgeMs)
      throw new Error("candidate-cache-stale");
    const blockNumber = block.number;
    // One strict aggregate shares one pinned state read and avoids parallel rate-limit bursts.
    const contracts = [
      {
        address: B.morpho,
        abi: morphoBlueAbi,
        functionName: "idToMarketParams",
        args: [B.marketId],
      },
      { address: B.morpho, abi: morphoBlueAbi, functionName: "market", args: [B.marketId] },
      { address: B.oracle, abi: feedAbi, functionName: "BASE_FEED_1" },
      { address: B.oracle, abi: feedAbi, functionName: "BASE_FEED_2" },
      { address: B.oracle, abi: feedAbi, functionName: "QUOTE_FEED_1" },
      { address: B.oracle, abi: feedAbi, functionName: "QUOTE_FEED_2" },
      { address: B.feed, abi: feedAbi, functionName: "latestRoundData" },
      { address: B.oracle, abi: feedAbi, functionName: "price" },
      { address: B.feed, abi: feedAbi, functionName: "aggregator" },
    ] as const;
    const positionContracts = candidates.map(
      (user) =>
        ({
          address: B.morpho,
          abi: morphoBlueAbi,
          functionName: "position",
          args: [B.marketId, user],
        }) as const,
    );
    // Keep the runtime request homogeneous to avoid viem's variadic-tuple inference
    // dropping the fixed prefix; split using ABI-derived tuple types after length validation.
    const combined = [...contracts, ...positionContracts];
    onStage?.("snapshot-state");
    const result = await cancellableRead(
      () =>
        client.multicall({
          contracts: combined,
          blockNumber,
          allowFailure: false,
          batchSize: 32768,
        }),
      signal,
    );
    onStage?.("snapshot-validate");
    if (result.length !== contracts.length + candidates.length)
      throw new Error("snapshot-result-length");
    const [mp, m, base1, base2, quote1, quote2, round, price, aggregator, ...positions] =
      result as [
        ...MulticallReturnType<typeof contracts, false>,
        ...MulticallReturnType<typeof positionContracts, false>,
      ];
    const slots = [base1, base2, quote1, quote2];
    if (
      [mp[0], mp[1], mp[2], mp[3]].map((x) => x.toLowerCase()).join() !==
        [B.usdc, B.collateral, B.oracle, B.irm].map((x) => x.toLowerCase()).join() ||
      mp[4] !== B.lltv ||
      getAddress(aggregator) !== B.aggregator ||
      getAddress(slots[0]!) !== B.feed ||
      slots.slice(1).some((x) => BigInt(x) !== 0n)
    )
      throw new Error("oracle-market-mapping-changed");
    // Each profile pins its single-feed oracle scale (decimals differ per market). Check the live ratio, don't assume labels.
    const scale = B.oracleScale;
    if (round[1] <= 0n || price !== round[1] * scale)
      throw new Error("unsupported-oracle-price-scale");
    const state = {
      totalSupplyAssets: m[0],
      totalSupplyShares: m[1],
      totalBorrowAssets: m[2],
      totalBorrowShares: m[3],
      lastUpdate: m[4],
      fee: m[5],
    };
    onStage?.("borrow-rate");
    const rate = await cancellableRead(
      () =>
        client.readContract({
          address: B.irm,
          abi: rateAbi,
          functionName: "borrowRateView",
          args: [marketParams, state],
          blockNumber,
        }),
      signal,
    );
    signal?.throwIfAborted();
    return {
      block: { number: blockNumber, hash: block.hash, timestamp: block.timestamp },
      candidates,
      candidateAt,
      market: m,
      rate,
      positions,
    };
  }

  /** Conservative one-market forecast. A hint is NOT an authenticated on-chain price update. */
  async prepare(
    a: Auction,
    remainingRisk?: bigint,
    signal?: AbortSignal,
    validateDraft?: DraftValidator,
  ): Promise<Prepared | undefined> {
    return withSvrReadSignal(signal, () =>
      this.prepareReadOnly(a, remainingRisk, signal, validateDraft),
    );
  }
  private async prepareReadOnly(
    a: Auction,
    remainingRisk?: bigint,
    signal?: AbortSignal,
    validateDraft?: DraftValidator,
  ): Promise<Prepared | undefined> {
    const assertActive = () => {
      signal?.throwIfAborted();
      if (this.stopped) throw new Error("svr-stopped");
      if (Math.abs(Date.now() - a.receivedAt) > this.cfg.maxAuctionAgeMs)
        throw new Error("auction-too-old");
    };
    const read = async <T>(stage: string, work: () => Promise<T>): Promise<T> => {
      assertActive();
      const start = Date.now();
      try {
        const value = await cancellableRead(work, signal);
        assertActive();
        return value;
      } finally {
        this.log("preparation-stage", { id: a.id, stage, elapsedMs: Date.now() - start });
      }
    };
    assertActive();
    if (
      this.cfg.executionProfile !== "bounded-fast" &&
      Date.now() - this.candidateAt > this.cfg.maxCandidateAgeMs
    )
      throw new Error("candidate-cache-stale");
    const cfg = this.cfg,
      client = this.client;
    let snapshot = this.snapshot;
    if (snapshot) {
      try {
        this.checkSnapshot(snapshot);
      } catch {
        snapshot = undefined;
      }
    }
    if (!snapshot && cfg.executionProfile === "bounded-fast") {
      // Join an already-running background refresh; never start a separate cold
      // snapshot per notification or let one auction abort the shared warmer.
      if (this.warming) await read("shared-snapshot", () => this.warming!);
      snapshot = this.snapshot;
      if (!snapshot) throw new Error("snapshot-not-ready");
      this.checkSnapshot(snapshot);
    }
    if (!snapshot) {
      const candidates = [...this.candidates];
      if (!candidates.length) return;
      snapshot = await read("cold-snapshot", () =>
        this.readSnapshot(candidates, this.candidateAt, signal),
      );
    }
    this.checkSnapshot(snapshot);
    this.log("snapshot-used", {
      id: a.id,
      warmed: snapshot === this.snapshot,
      blockNumber: snapshot.block.number,
      count: snapshot.candidates.length,
    });
    const { block, candidates, rate, positions, market: m } = snapshot;
    const blockNumber = block.number;
    if (block.number >= a.deadline) throw new Error("auction-expired");
    if (a.aggregator !== B.aggregator) throw new Error("oracle-market-mapping-changed");
    const projectedPrice = a.medianPrice * B.oracleScale;
    const accrued = {
      totalBorrowAssets: accruedBorrowAssets(m[2], rate, block.timestamp - m[4]),
      totalBorrowShares: m[3],
    };
    const sized = positions
      .map((p, i) => ({
        user: candidates[i]!,
        size: liquidationSize(
          { borrowShares: p[1], collateral: p[2] },
          accrued,
          projectedPrice,
          B.lltv,
          cfg.maxRepayAssets,
        ),
      }))
      .filter((x) => x.size)
      .sort((a, b) => (a.size!.maxRepaidAssets > b.size!.maxRepaidAssets ? -1 : 1));
    for (const item of sized.slice(0, SVR_RUNTIME.quoteCandidates)) {
      const size = item.size!;
      try {
        if (size.seizedAssets > cfg.maxSeizedAssets) throw new Error("seized-assets-cap");
        if (cfg.executionProfile === "bounded-fast") {
          if (!cfg.trial?.allowGasLoss) throw new Error("fast-profile-requires-bounded-gas-loss");
          // Fixed paths are already verified against the deployed solver at startup.
          // Execute once with repayment and immutable profit bounds: its return is
          // the actual forecast output, so a separate Quoter call is redundant.
          const data = encodeFunctionData({
            abi: solverAbi,
            functionName: "execute",
            args: [
              {
                marketParams,
                borrower: item.user,
                seizedAssets: size.seizedAssets,
                maxRepaidAssets: size.maxRepaidAssets,
                collateralToLoanPath: cfg.collateralToLoanPath!,
                loanToWethPath: cfg.loanToWethPath!,
                minLoanOut: 1n,
                minNativeOut: cfg.minNetProfitWei,
                deadlineBlock: a.deadline,
              },
            ],
          });
          const code =
            `0x7f${projectedPrice.toString(16).padStart(64, "0")}60005260206000f3` as Hex;
          const [call, canonical] = await read("execute-only-forecast", () =>
            Promise.all([
              client.call({
                account: cfg.solver!,
                to: cfg.solver!,
                data,
                gas: cfg.solverGas,
                blockNumber,
                stateOverride: [{ address: B.oracle, code }],
              }),
              client.getBlock({ blockNumber }),
            ]),
          );
          if (canonical.number !== blockNumber || canonical.hash !== block.hash)
            throw new Error("snapshot-reorg");
          if (!call.data) throw new Error("forecast-no-return-data");
          const native = decodeFunctionResult({
            abi: solverAbi,
            functionName: "execute",
            data: call.data,
          });
          const conservativeNative = (native * (10000n - cfg.slippageBps)) / 10000n;
          const budget = bidBudget(conservativeNative, a.maxFeePerGas, a.gas, {
            ...cfg,
            maxAuctionRiskWei:
              remainingRisk !== undefined && remainingRisk < cfg.maxAuctionRiskWei
                ? remainingRisk
                : cfg.maxAuctionRiskWei,
          });
          // The contract enforces _activeBid + MIN_PROFIT_WEI during Atlas execution.
          // Never silently lower the deployed immutable floor or subsidize debt from inventory.
          return {
            blockNumber,
            blockHash: block.hash,
            blockTimestamp: block.timestamp,
            canonicalHash: canonical.hash,
            borrower: item.user,
            data,
            expectedNative: native,
            ...budget,
            forecastOnly: true,
          };
        }
        const [loanOut, nativeOut] = await read("quote-pair", () =>
          quotePair(client, {
            collateralToLoan: cfg.collateralToLoanPath!,
            loanToNative: cfg.loanToWethPath!,
            seizedAssets: size.seizedAssets,
            maxRepaidAssets: size.maxRepaidAssets,
            slippageBps: cfg.slippageBps,
            blockNumber,
          }),
        );
        const minLoanOut = (loanOut * (10000n - cfg.slippageBps)) / 10000n;
        if (minLoanOut <= size.maxRepaidAssets) {
          this.log("candidate-skipped", {
            auctionId: a.id,
            borrower: item.user,
            reason: "quote-below-repay",
            minLoanOut,
            maxRepaidAssets: size.maxRepaidAssets,
          });
          continue;
        }
        const minNativeOut = (nativeOut * (10000n - cfg.slippageBps)) / 10000n;
        this.log("candidate-economics", {
          auctionId: a.id,
          borrower: item.user,
          minNativeOut,
          minNetProfitWei: cfg.minNetProfitWei,
          allowGasLoss: cfg.trial?.allowGasLoss === true,
        });
        const budget = bidBudget(minNativeOut, a.maxFeePerGas, a.gas, {
          ...cfg,
          maxAuctionRiskWei:
            remainingRisk !== undefined && remainingRisk < cfg.maxAuctionRiskWei
              ? remainingRisk
              : cfg.maxAuctionRiskWei,
        });
        const data = encodeFunctionData({
          abi: solverAbi,
          functionName: "execute",
          args: [
            {
              marketParams,
              borrower: item.user,
              seizedAssets: size.seizedAssets,
              maxRepaidAssets: size.maxRepaidAssets,
              collateralToLoanPath: cfg.collateralToLoanPath!,
              loanToWethPath: cfg.loanToWethPath!,
              minLoanOut,
              minNativeOut,
              deadlineBlock: a.deadline,
            },
          ],
        });
        // FORECAST ONLY: explicit oracle return-code override. Never presented as a full Atlas simulation.
        const code = `0x7f${projectedPrice.toString(16).padStart(64, "0")}60005260206000f3` as Hex;
        const [call, canonical] = await read("forecast-and-canonical-block", () =>
          Promise.all([
            client.call({
              account: cfg.solver!,
              to: cfg.solver!,
              data,
              gas: cfg.solverGas,
              blockNumber,
              stateOverride: [{ address: B.oracle, code }],
            }),
            // Reuse the exact draft's latest-head read as a canonical witness.
            // This must prove the pinned hash or its immediate canonical child;
            // a void/mismatching result is never accepted. Shadow keeps its own read.
            validateDraft
              ? validateDraft({ data, bid: budget.bid })
              : client.getBlock({ blockNumber }),
          ]),
        );
        const canonicalMatch =
          canonical &&
          ((canonical.number === blockNumber && canonical.hash === block.hash) ||
            (validateDraft &&
              canonical.number === blockNumber + 1n &&
              canonical.parentHash === block.hash));
        if (!canonicalMatch) throw new Error("snapshot-reorg");
        if (!call.data) throw new Error("forecast-no-return-data");
        const native = decodeFunctionResult({
          abi: solverAbi,
          functionName: "execute",
          data: call.data,
        });
        if (
          native < minNativeOut ||
          native <
            budget.bid + (cfg.trial?.allowGasLoss ? 0n : budget.gasReserve) + cfg.minNetProfitWei
        )
          throw new Error("forecast-profit-floor");
        return {
          blockNumber,
          blockHash: block.hash,
          blockTimestamp: block.timestamp,
          borrower: item.user,
          data,
          expectedNative: native,
          ...budget,
          forecastOnly: true,
        };
      } catch (error) {
        assertActive();
        this.log("candidate-skipped", {
          auctionId: a.id,
          borrower: item.user,
          reason: safeError(error),
        });
      }
    }
    return;
  }
}
