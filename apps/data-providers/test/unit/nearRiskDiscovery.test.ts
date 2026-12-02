import type { Hex } from "viem";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ getLiquidatablePositions: vi.fn() }));
vi.mock("../../src/morphoApi/api/index", () => ({ apiSdk: mocks }));

import { selectNearRiskCandidates } from "../../src/dataProvider";
import { MorphoApiDataProvider } from "../../src/morphoApi";

const A: Hex = `0x${"aa".repeat(32)}`;
const B: Hex = `0x${"bb".repeat(32)}`;
const USER = `0x${"01".repeat(20)}` as const;
const client = { chain: { id: 8453 } } as never;

function item(marketId: Hex, user = USER) {
  return {
    market: { uniqueKey: marketId, oracle: USER },
    user: { address: user },
    healthFactor: 1.02,
    state: { borrowShares: "100" },
  };
}

describe("Morpho API partial near-risk discovery", () => {
  beforeEach(() => {
    mocks.getLiquidatablePositions.mockReset();
  });
  afterEach(() => vi.useRealTimers());

  it("returns the successful market without reporting a failed market as empty", async () => {
    mocks.getLiquidatablePositions.mockImplementation(async ({ marketIds }) => {
      if (marketIds[0] === B) throw new Error("API timed out");
      return { marketPositions: { items: [item(A)] } };
    });
    const result = await new MorphoApiDataProvider().fetchNearRiskCandidateSnapshot(
      client,
      [A, B],
      1.1,
      10,
    );
    expect(result).toMatchObject({ refreshedMarketIds: [A], failedMarketIds: [B] });
    expect(result.candidates).toEqual([
      { marketId: A, user: USER, apiHealthFactor: 1.02, apiBorrowShares: 100n },
    ]);
    // The legacy array-only caller cannot interpret partial status safely.
    await expect(
      new MorphoApiDataProvider().fetchNearRiskCandidates(client, [A, B], 1.1, 10),
    ).rejects.toThrow("failed for 1 markets");
  });

  it("distinguishes successful empty markets from failures", async () => {
    mocks.getLiquidatablePositions.mockResolvedValue({ marketPositions: { items: [] } });
    await expect(
      new MorphoApiDataProvider().fetchNearRiskCandidateSnapshot(client, [A, B], 1.1, 10),
    ).resolves.toEqual({
      candidates: [],
      refreshedMarketIds: [A, B],
      failedMarketIds: [],
    });
  });

  it("treats cross-market API rows as that request's failure, not a successful empty refresh", async () => {
    mocks.getLiquidatablePositions.mockResolvedValue({ marketPositions: { items: [item(B)] } });
    const result = await new MorphoApiDataProvider().fetchNearRiskCandidateSnapshot(
      client,
      [A, B],
      1.1,
      10,
    );
    expect(result).toMatchObject({ refreshedMarketIds: [B], failedMarketIds: [A] });
    expect(result.candidates.every((candidate) => candidate.marketId === B)).toBe(true);
  });

  it("does not report a missing market identity as a successful empty market", async () => {
    mocks.getLiquidatablePositions.mockResolvedValue({
      marketPositions: { items: [{ ...item(A), market: { uniqueKey: undefined, oracle: USER } }] },
    });
    await expect(
      new MorphoApiDataProvider().fetchNearRiskCandidateSnapshot(client, [A], 1.1, 10),
    ).rejects.toThrow("failed for all 1 markets");
  });

  it("throws when every market failed, rather than returning a false-empty success", async () => {
    mocks.getLiquidatablePositions.mockRejectedValue(new Error("API unavailable"));
    await expect(
      new MorphoApiDataProvider().fetchNearRiskCandidateSnapshot(client, [A, B], 1.1, 10),
    ).rejects.toThrow("failed for all 2 markets");
  });

  it("isolates a real AbortSignal deadline to just its market", async () => {
    vi.useFakeTimers();
    mocks.getLiquidatablePositions.mockImplementation(
      async ({ marketIds }, _headers, signal: AbortSignal) => {
        if (marketIds[0] === A) return { marketPositions: { items: [item(A)] } };
        return new Promise((_resolve, reject) => {
          signal.addEventListener(
            "abort",
            () => {
              reject(new Error("aborted"));
            },
            { once: true },
          );
        });
      },
    );
    const discovery = new MorphoApiDataProvider().fetchNearRiskCandidateSnapshot(
      client,
      [A, B],
      1.1,
      10,
    );
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await discovery).toMatchObject({ refreshedMarketIds: [A], failedMarketIds: [B] });
  });

  it("bounds pages even when every full API page contains null states", async () => {
    mocks.getLiquidatablePositions.mockImplementation(async ({ first }) => ({
      marketPositions: {
        items: Array.from({ length: first }, () => ({ ...item(A), state: null })),
      },
    }));
    await expect(
      new MorphoApiDataProvider().fetchNearRiskCandidateSnapshot(client, [A], 1.1, 250),
    ).resolves.toMatchObject({ candidates: [] });
    expect(mocks.getLiquidatablePositions).toHaveBeenCalledTimes(3);
  });

  it("deduplicates before applying capacity so duplicates do not crowd out borrowers", () => {
    const secondUser = `0x${"02".repeat(20)}` as const;
    const candidate = { marketId: A, user: USER, apiHealthFactor: 1.02, apiBorrowShares: 1n };
    expect(
      selectNearRiskCandidates([[candidate, candidate, { ...candidate, user: secondUser }]], 2),
    ).toHaveLength(2);
  });

  it("fills the whole candidate capacity from successful markets during a partial outage", async () => {
    const C: Hex = `0x${"cc".repeat(32)}`;
    mocks.getLiquidatablePositions.mockImplementation(async ({ marketIds, first }) => {
      if (marketIds[0] === C) throw new Error("offline");
      return {
        marketPositions: {
          items: Array.from({ length: first }, (_, index) => ({
            ...item(marketIds[0]),
            user: { address: `0x${(index + 1).toString(16).padStart(40, "0")}` },
          })),
        },
      };
    });
    const result = await new MorphoApiDataProvider().fetchNearRiskCandidateSnapshot(
      client,
      [A, B, C],
      1.1,
      10,
    );
    expect(result.candidates).toHaveLength(10);
    expect(result.failedMarketIds).toEqual([C]);
    expect(result.candidates.filter((candidate) => candidate.marketId === A)).toHaveLength(5);
    expect(result.candidates.filter((candidate) => candidate.marketId === B)).toHaveLength(5);
  });
});
