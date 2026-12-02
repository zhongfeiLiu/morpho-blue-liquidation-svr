import { MarketPositionOrderBy, OrderDirection } from "@morpho-org/blue-api-sdk";
import { AccrualPosition, Market, MarketId } from "@morpho-org/blue-sdk";
import "@morpho-org/blue-sdk-viem/lib/augment";
import { fetchMarket, metaMorphoAbi } from "@morpho-org/blue-sdk-viem";
import { Time } from "@morpho-org/morpho-ts";
import type { Account, Address, Chain, Client, Hex, Transport } from "viem";
import { readContract } from "viem/actions";

import {
  selectNearRiskCandidates,
  type DataProvider,
  type LiquidatablePositionsResult,
  type NearRiskCandidate,
  type NearRiskCandidateSnapshot,
} from "../dataProvider";

import { apiSdk } from "./api/index";

const MORPHO_API_REQUEST_TIMEOUT_MS = 10_000;

async function withMorphoApiTimeout<T>(request: (signal: AbortSignal) => Promise<T>) {
  const controller = new AbortController();
  const timeout = setTimeout(() => {
    controller.abort();
  }, MORPHO_API_REQUEST_TIMEOUT_MS);
  timeout.unref();
  try {
    return await request(controller.signal);
  } finally {
    clearTimeout(timeout);
  }
}

export class MorphoApiDataProvider implements DataProvider {
  async fetchMarkets(client: Client<Transport, Chain, Account>, vaults: Address[]): Promise<Hex[]> {
    try {
      const vaultMarkets = await Promise.all(
        vaults.map(async (vault) => this.fetchVaultMarkets(client, vault)),
      );

      return [...new Set(vaultMarkets.flat())];
    } catch (error) {
      console.error(`[Chain ${client.chain.id}] Error fetching markets for vaults:`, error);
      return [];
    }
  }

  async fetchLiquidatablePositions(
    client: Client<Transport, Chain, Account>,
    marketIds: Hex[],
  ): Promise<LiquidatablePositionsResult> {
    try {
      const PAGE_SIZE = 100;
      const MARKET_BATCH_SIZE = 100;
      const allPositions: NonNullable<
        Awaited<ReturnType<typeof apiSdk.getLiquidatablePositions>>["marketPositions"]["items"]
      > = [];

      // Batch market IDs into chunks of 100 (API limit)
      for (let i = 0; i < marketIds.length; i += MARKET_BATCH_SIZE) {
        const marketIdsBatch = marketIds.slice(i, i + MARKET_BATCH_SIZE);

        let skip = 0;
        while (true) {
          const positionsQuery = await apiSdk.getLiquidatablePositions({
            chainId: client.chain.id,
            marketIds: marketIdsBatch,
            maxHealthFactor: 1,
            skip,
            first: PAGE_SIZE,
          });

          const items = positionsQuery.marketPositions.items;
          if (!items || items.length === 0) break;

          allPositions.push(...items);

          if (items.length < PAGE_SIZE) break;
          skip += PAGE_SIZE;
        }
      }

      const positions = allPositions.filter(
        (position) =>
          position.market.uniqueKey !== undefined &&
          position.market.oracle !== null &&
          position.state !== null,
      );

      if (positions.length === 0)
        return { liquidatablePositions: [], preLiquidatablePositions: [] };

      const marketResults = await Promise.allSettled(
        [...marketIds].map(async (marketId) => {
          const market = await fetchMarket(marketId as MarketId, client, {
            chainId: client.chain.id,
            // Disable `deployless` so that viem multicall aggregates fetches
            deployless: false,
          });

          const now = BigInt(Time.timestamp());
          const timestamp = now > market.lastUpdate ? now : market.lastUpdate;
          return [marketId, market.accrueInterest(timestamp)] as const;
        }),
      );

      const marketsMap = new Map(
        marketResults
          .filter(
            (r): r is PromiseFulfilledResult<readonly [Hex, Market]> => r.status === "fulfilled",
          )
          .map((r) => r.value),
      );

      for (const r of marketResults) {
        if (r.status === "rejected") {
          console.error(`[Chain ${client.chain.id}] Error fetching market:`, r.reason);
        }
      }

      const accruedPositions = positions
        .map((position) => {
          const market = marketsMap.get(position.market.uniqueKey);
          if (!market) return;

          const accrualPosition = new AccrualPosition(
            {
              user: position.user.address,
              // NOTE: These come as strings when mocking GraphQL response in tests, so we cast manually
              supplyShares: BigInt(position.state?.supplyShares ?? "0"),
              borrowShares: BigInt(position.state?.borrowShares ?? "0"),
              collateral: BigInt(position.state?.collateral ?? "0"),
            },
            market,
          );

          return accrualPosition;
        })
        .filter((position) => position !== undefined);

      return {
        liquidatablePositions: accruedPositions.filter(
          (position) => position.seizableCollateral !== undefined,
        ),
        preLiquidatablePositions: [],
      };
    } catch (error) {
      console.error(`[Chain ${client.chain.id}] Error fetching liquidatable positions:`, error);
      return { liquidatablePositions: [], preLiquidatablePositions: [] };
    }
  }

  async fetchNearRiskCandidates(
    client: Client<Transport, Chain, Account>,
    marketIds: Hex[],
    maxHealthFactor: number,
    maxCandidates: number,
  ): Promise<NearRiskCandidate[]> {
    // Legacy callers cannot merge partial results safely without market status.
    const snapshot = await this.fetchNearRiskCandidateSnapshot(
      client,
      marketIds,
      maxHealthFactor,
      maxCandidates,
    );
    if (snapshot.failedMarketIds.length > 0) {
      throw new Error(`candidate discovery failed for ${snapshot.failedMarketIds.length} markets`);
    }
    return snapshot.candidates;
  }

  async fetchNearRiskCandidateSnapshot(
    client: Client<Transport, Chain, Account>,
    marketIds: Hex[],
    maxHealthFactor: number,
    maxCandidates: number,
  ): Promise<NearRiskCandidateSnapshot> {
    if (!Number.isFinite(maxHealthFactor) || maxHealthFactor < 1) {
      throw new Error("maxHealthFactor must be finite and at least 1");
    }
    if (!Number.isInteger(maxCandidates) || maxCandidates <= 0) {
      throw new Error("maxCandidates must be a positive integer");
    }

    const PAGE_SIZE = 100;
    const results = await Promise.allSettled(
      marketIds.map(async (marketId) => {
        const candidates: NearRiskCandidate[] = [];
        let skip = 0;

        // Bound pages by rows examined, not valid rows retained. Null/malformed
        // API items otherwise permit an arbitrarily long discovery cycle.
        while (candidates.length < maxCandidates && skip < maxCandidates) {
          const first = Math.min(PAGE_SIZE, maxCandidates - skip);
          const response = await withMorphoApiTimeout((signal) =>
            apiSdk.getLiquidatablePositions(
              {
                chainId: client.chain.id,
                marketIds: [marketId],
                maxHealthFactor,
                skip,
                first,
                orderBy: MarketPositionOrderBy.HealthFactor,
                orderDirection: OrderDirection.Asc,
              },
              undefined,
              signal,
            ),
          );
          const items = response.marketPositions.items ?? [];
          if (items.length === 0) break;

          for (const item of items) {
            if (
              !item.market.uniqueKey ||
              item.market.uniqueKey.toLowerCase() !== marketId.toLowerCase()
            ) {
              throw new Error("candidate discovery returned missing or mismatched market identity");
            }
            if (!item.state || item.market.oracle === null) continue;
            candidates.push({
              marketId: item.market.uniqueKey,
              user: item.user.address,
              apiHealthFactor:
                item.healthFactor === null || !Number.isFinite(item.healthFactor)
                  ? undefined
                  : item.healthFactor,
              apiBorrowShares: BigInt(item.state.borrowShares),
            });
          }

          if (items.length < first) break;
          skip += first;
        }
        return candidates;
      }),
    );

    const refreshedMarketIds = marketIds.filter(
      (_, index) => results[index]?.status === "fulfilled",
    );
    const failedMarketIds = marketIds.filter((_, index) => results[index]?.status === "rejected");
    if (marketIds.length > 0 && refreshedMarketIds.length === 0) {
      throw new Error(`candidate discovery failed for all ${marketIds.length} markets`, {
        cause: new AggregateError(
          results.flatMap((result) => (result.status === "rejected" ? [result.reason] : [])),
        ),
      });
    }
    return {
      candidates: selectNearRiskCandidates(
        results.flatMap((result) => (result.status === "fulfilled" ? [result.value] : [])),
        maxCandidates,
      ),
      refreshedMarketIds,
      failedMarketIds,
    };
  }

  private async fetchVaultMarkets(
    client: Client<Transport, Chain, Account>,
    vaultAddress: Address,
  ): Promise<Hex[]> {
    try {
      const withdrawQueueLength = await readContract(client, {
        address: vaultAddress,
        abi: metaMorphoAbi,
        functionName: "withdrawQueueLength",
      });

      const indices = Array.from({ length: Number(withdrawQueueLength) }, (_, i) => BigInt(i));

      return await Promise.all(
        indices.map(async (index) => {
          const marketId = await readContract(client, {
            address: vaultAddress,
            abi: metaMorphoAbi,
            functionName: "withdrawQueue",
            args: [index],
          });
          return marketId;
        }),
      );
    } catch (error) {
      console.error(
        `[Chain ${client.chain.id}] Error fetching vault markets for ${vaultAddress}:`,
        error,
      );
      return [];
    }
  }
}
