import type { AccrualPosition, PreLiquidationPosition } from "@morpho-org/blue-sdk";
import type { Account, Address, Chain, Client, Hex, Transport } from "viem";

export interface LiquidatablePositionsResult {
  liquidatablePositions: AccrualPosition[];
  preLiquidatablePositions: PreLiquidationPosition[];
}

export interface NearRiskCandidate {
  marketId: Hex;
  user: Address;
  /**
   * Informational API snapshot only. The race path never uses this value to
   * decide whether a position can be liquidated.
   */
  apiHealthFactor?: number;
  /**
   * Informational size signal used only to keep valuable near-risk accounts in
   * the bounded scan set. Every repay amount is reconstructed on-chain.
   */
  apiBorrowShares?: bigint;
}

/** A failed market is not an empty market: consumers must retain its old addresses. */
export interface NearRiskCandidateSnapshot {
  candidates: NearRiskCandidate[];
  refreshedMarketIds: Hex[];
  failedMarketIds: Hex[];
}

/** Preserve market coverage, then prioritize health and large borrow-share positions. */
export function selectNearRiskCandidates(
  byMarket: readonly (readonly NearRiskCandidate[])[],
  maxCandidates: number,
): NearRiskCandidate[] {
  const healthFactorAscending = (a: NearRiskCandidate, b: NearRiskCandidate) =>
    (a.apiHealthFactor ?? Number.POSITIVE_INFINITY) -
    (b.apiHealthFactor ?? Number.POSITIVE_INFINITY);
  const borrowSharesDescending = (a: NearRiskCandidate, b: NearRiskCandidate) => {
    const aShares = a.apiBorrowShares ?? 0n;
    const bShares = b.apiBorrowShares ?? 0n;
    if (aShares === bShares) return healthFactorAscending(a, b);
    return aShares > bShares ? -1 : 1;
  };
  const perMarketQuota = byMarket.length === 0 ? 0 : Math.floor(maxCandidates / byMarket.length);
  const selected: NearRiskCandidate[] = [];
  const remainder: NearRiskCandidate[] = [];
  for (const marketCandidates of byMarket) {
    const unique = new Map<string, NearRiskCandidate>();
    for (const candidate of marketCandidates) {
      unique.set(`${candidate.marketId.toLowerCase()}:${candidate.user.toLowerCase()}`, candidate);
    }
    const candidates = [...unique.values()].sort(healthFactorAscending);
    const healthQuota = Math.ceil((perMarketQuota * 2) / 3);
    const healthSelected = candidates.slice(0, healthQuota);
    const sizeSelected = candidates
      .slice(healthQuota)
      .sort(borrowSharesDescending)
      .slice(0, Math.max(0, perMarketQuota - healthSelected.length));
    const chosen = new Set([...healthSelected, ...sizeSelected]);
    selected.push(...chosen);
    remainder.push(...candidates.filter((candidate) => !chosen.has(candidate)));
  }
  remainder.sort(healthFactorAscending);
  selected.push(...remainder.slice(0, Math.max(0, maxCandidates - selected.length)));
  return selected.slice(0, maxCandidates);
}

/**
 * Data providers are used to fetch market and position data.
 * All data providers must implement this interface.
 */
export interface DataProvider {
  /**
   * Optional async initialization (e.g. spinning up an indexer, waiting for backfill).
   * Called once before the provider is used.
   */
  init?(): Promise<void>;

  /**
   * Fetch the market IDs for the given vaults.
   */
  fetchMarkets(client: Client<Transport, Chain, Account>, vaults: Address[]): Promise<Hex[]>;

  /**
   * Fetch liquidatable and pre-liquidatable positions for the given market IDs.
   */
  fetchLiquidatablePositions(
    client: Client<Transport, Chain, Account>,
    marketIds: Hex[],
  ): Promise<LiquidatablePositionsResult>;

  /**
   * Optional slow-path discovery for positions near liquidation. Flashblocks
   * runners re-read every returned candidate from on-chain `"pending"` state.
   */
  fetchNearRiskCandidates?(
    client: Client<Transport, Chain, Account>,
    marketIds: Hex[],
    maxHealthFactor: number,
    maxCandidates: number,
  ): Promise<NearRiskCandidate[]>;

  /** Partial discovery with explicit market status; all-market failure must throw. */
  fetchNearRiskCandidateSnapshot?(
    client: Client<Transport, Chain, Account>,
    marketIds: Hex[],
    maxHealthFactor: number,
    maxCandidates: number,
  ): Promise<NearRiskCandidateSnapshot>;
}
