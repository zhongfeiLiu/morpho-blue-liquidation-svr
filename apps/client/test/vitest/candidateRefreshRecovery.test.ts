import { runtimeFlashblocksConfig } from "@morpho-blue-liquidation-bot/config";
import type {
  NearRiskCandidate,
  NearRiskCandidateSnapshot,
} from "@morpho-blue-liquidation-bot/data-providers";
import { type Address, type Hex } from "viem";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ fetchMarket: vi.fn() }));
vi.mock("@morpho-org/blue-sdk-viem", async (original) => ({
  ...(await original<typeof import("@morpho-org/blue-sdk-viem")>()),
  fetchMarket: mocks.fetchMarket,
}));
import { PendingCandidateScanner } from "../../src/flashblocks";

const A: Hex = `0x${"aa".repeat(32)}`;
const B: Hex = `0x${"bb".repeat(32)}`;
const USER = `0x${"01".repeat(20)}` as const;
const NEXT = `0x${"02".repeat(20)}` as const;
const candidate = (marketId: Hex, user: Address = USER): NearRiskCandidate => ({
  marketId,
  user,
  apiHealthFactor: 1.02,
});
const full = (): NearRiskCandidateSnapshot => ({
  candidates: [candidate(A), candidate(B)],
  refreshedMarketIds: [A, B],
  failedMarketIds: [],
});

function make(fetchNearRiskCandidateSnapshot: ReturnType<typeof vi.fn>, maxCandidates = 10) {
  return new PendingCandidateScanner(
    "[recovery]",
    8453,
    {} as never,
    { fetchNearRiskCandidateSnapshot } as never,
    [A, B],
    {
      wsSubscription: "httpPolling",
      maxCandidates,
      candidateMaxHealthFactor: 1.1,
      candidateRefreshMs: 1000,
      candidateRefreshMaxBackoffMs: 4000,
    } as never,
  );
}
const internals = (scanner: PendingCandidateScanner) =>
  scanner as unknown as {
    apiCandidates: NearRiskCandidate[];
    snapshotCandidates(): NearRiskCandidate[];
  };

describe("per-market candidate refresh recovery", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    mocks.fetchMarket.mockImplementation(async (id) => ({ id, params: {} }));
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it("replaces successful markets and preserves failed-market addresses and freshness", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(full())
      .mockResolvedValueOnce({
        candidates: [candidate(A, NEXT)],
        refreshedMarketIds: [A],
        failedMarketIds: [B],
      });
    const scanner = make(fetch);
    await scanner.refresh();
    vi.setSystemTime(102_000);
    await scanner.refresh();
    expect(internals(scanner).apiCandidates).toEqual([candidate(A, NEXT), candidate(B)]);
    expect(scanner.getCandidateCacheAgeMs()).toBe(2000);
  });

  it("clears a genuinely empty successful market without clearing a failed market", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(full())
      .mockResolvedValueOnce({
        candidates: [],
        refreshedMarketIds: [A],
        failedMarketIds: [B],
      });
    const scanner = make(fetch);
    await scanner.refresh();
    await scanner.refresh();
    expect(internals(scanner).apiCandidates).toEqual([candidate(B)]);
  });

  it("keeps failed-market coverage when new results exceed the global capacity", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(full())
      .mockResolvedValueOnce({
        candidates: [candidate(A), candidate(A, NEXT)],
        refreshedMarketIds: [A],
        failedMarketIds: [B],
      });
    const scanner = make(fetch, 2);
    await scanner.refresh();
    await scanner.refresh();
    expect(internals(scanner).apiCandidates).toHaveLength(2);
    expect(internals(scanner).apiCandidates).toContainEqual(candidate(B));
  });

  it("preserves every failed-market cached borrower even if its old share exceeded an equal quota", async () => {
    const third = `0x${"03".repeat(20)}` as const;
    const retained = [candidate(B), candidate(B, NEXT), candidate(B, third)];
    const fetch = vi
      .fn()
      .mockResolvedValueOnce({
        candidates: [candidate(A), ...retained],
        refreshedMarketIds: [A, B],
        failedMarketIds: [],
      })
      .mockResolvedValueOnce({
        candidates: [candidate(A), candidate(A, NEXT), candidate(A, third)],
        refreshedMarketIds: [A],
        failedMarketIds: [B],
      });
    const scanner = make(fetch, 4);
    await scanner.refresh();
    await scanner.refresh();
    expect(
      internals(scanner).apiCandidates.filter((candidate) => candidate.marketId === B),
    ).toEqual(retained);
    expect(internals(scanner).apiCandidates).toHaveLength(4);
  });

  it("does not change any addresses or timestamps on an all-market failure", async () => {
    const fetch = vi.fn().mockResolvedValueOnce(full()).mockRejectedValueOnce(new Error("offline"));
    const scanner = make(fetch);
    await scanner.refresh();
    vi.setSystemTime(103_000);
    await expect(scanner.refresh()).rejects.toThrow("offline");
    expect(internals(scanner).apiCandidates).toEqual(full().candidates);
    expect(scanner.getCandidateCacheAgeMs()).toBe(3000);
  });

  it("cannot look fully fresh when the first discovery left a market unknown", async () => {
    const fetch = vi.fn().mockResolvedValue({
      candidates: [candidate(A)],
      refreshedMarketIds: [A],
      failedMarketIds: [B],
    });
    const scanner = make(fetch);
    await scanner.start();
    expect(scanner.getCandidateCacheAgeMs()).toBeUndefined();
    scanner.stop();
  });

  it("fails cold startup after three all-market failures without any fresh cache or timer", async () => {
    const fetch = vi.fn().mockRejectedValue(new Error("offline"));
    const scanner = make(fetch);
    const starting = scanner.start().then(
      () => undefined,
      (error: unknown) => error,
    );
    await vi.advanceTimersByTimeAsync(3000);
    expect(await starting).toBeInstanceOf(Error);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(scanner.getCandidateCacheAgeMs()).toBeUndefined();
    expect(internals(scanner).apiCandidates).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rejects malformed or ambiguous refresh status before mutating cache", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(full())
      .mockResolvedValueOnce({ candidates: [], refreshedMarketIds: [A], failedMarketIds: [A, B] });
    const scanner = make(fetch);
    await scanner.refresh();
    await expect(scanner.refresh()).rejects.toThrow("invalid market refresh status");
    expect(internals(scanner).apiCandidates).toEqual(full().candidates);
  });

  it("backs off 2x/4x, caps retries, then resets after a full recovery", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(full())
      .mockRejectedValueOnce(new Error("offline"))
      .mockRejectedValueOnce(new Error("offline"))
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(full())
      .mockResolvedValue(full());
    const scanner = make(fetch);
    await scanner.start();
    await vi.advanceTimersByTimeAsync(1000);
    expect(fetch).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1999);
    expect(fetch).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetch).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(3999);
    expect(fetch).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetch).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(3999);
    expect(fetch).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetch).toHaveBeenCalledTimes(5);
    await vi.advanceTimersByTimeAsync(1000);
    expect(fetch).toHaveBeenCalledTimes(6);
    scanner.stop();
  });

  it("does not suspend cached candidate scans or overlap refreshes while discovery is slow", async () => {
    let resolve!: (value: NearRiskCandidateSnapshot) => void;
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(full())
      .mockImplementationOnce(
        () =>
          new Promise((done) => {
            resolve = done;
          }),
      );
    const scanner = make(fetch);
    await scanner.start();
    await vi.advanceTimersByTimeAsync(1000);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(internals(scanner).snapshotCandidates()).toEqual(full().candidates);
    scanner.stop();
    resolve(full());
    await vi.advanceTimersByTimeAsync(5000);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stopping and restarting creates exactly one new refresh loop", async () => {
    const fetch = vi.fn().mockResolvedValue(full());
    const scanner = make(fetch);
    await scanner.start();
    scanner.stop();
    await scanner.start();
    await vi.advanceTimersByTimeAsync(1000);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(1);
    scanner.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a healthy startup resets a previous session's retry backoff", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(full())
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue(full());
    const scanner = make(fetch);
    await scanner.start();
    await vi.advanceTimersByTimeAsync(1000);
    scanner.stop();
    await scanner.start();
    await vi.advanceTimersByTimeAsync(1000);
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(vi.getTimerCount()).toBe(1);
    scanner.stop();
  });

  it("validates configurable backoff and never sets a maximum below the refresh interval", () => {
    vi.stubEnv("FLASHBLOCKS_ENABLED", "false");
    vi.stubEnv("FLASHBLOCKS_CANDIDATE_REFRESH_MS", "300000");
    vi.stubEnv("FLASHBLOCKS_CANDIDATE_REFRESH_MAX_BACKOFF_MS", "");
    expect(runtimeFlashblocksConfig(8453).candidateRefreshMaxBackoffMs).toBe(300000);
    vi.stubEnv("FLASHBLOCKS_CANDIDATE_REFRESH_MAX_BACKOFF_MS", "299999");
    expect(() => runtimeFlashblocksConfig(8453)).toThrow(
      "FLASHBLOCKS_CANDIDATE_REFRESH_MAX_BACKOFF_MS",
    );
  });
});
