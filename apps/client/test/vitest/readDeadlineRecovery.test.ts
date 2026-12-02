import type { Address } from "viem";
import { afterEach, describe, expect, it, vi } from "vitest";

const actions = vi.hoisted(() => ({
  estimateFeesPerGas: vi.fn(),
  readContract: vi.fn(),
  getTransactionCount: vi.fn(),
}));
vi.mock("viem/actions", async (original) => ({
  ...(await original<typeof import("viem/actions")>()),
  ...actions,
}));
import { LiquidationBot } from "../../src/bot.js";
import { withReadDeadline } from "../../src/utils/readDeadline.js";
import { SubmissionNonceCoordinator } from "../../src/utils/submissionNonce.js";
const ASSET = "0x1111111111111111111111111111111111111111" as Address;
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  actions.estimateFeesPerGas.mockReset();
  actions.readContract.mockReset();
  actions.getTransactionCount.mockReset();
});
describe("read-only single-flight deadline recovery", () => {
  it("discards a timed-out nonce read rather than reconciling with its late value", async () => {
    vi.useFakeTimers();
    const old = deferred<number>();
    actions.getTransactionCount.mockReturnValueOnce(old.promise).mockResolvedValue(8);
    const submissionNonce = new SubmissionNonceCoordinator();
    const bot = Object.assign(
      Object.create(LiquidationBot.prototype) as { refreshSubmissionNonce(): Promise<number> },
      { client: { account: { address: ASSET } }, submissionNonce },
    );
    const timedOut = expect(bot.refreshSubmissionNonce()).rejects.toThrow(
      "submission nonce read exceeded",
    );
    await vi.advanceTimersByTimeAsync(5001);
    await timedOut;
    submissionNonce.markUncertain(5000);
    await vi.advanceTimersByTimeAsync(5001);
    old.resolve(5);
    await Promise.resolve();
    await Promise.resolve();
    expect(submissionNonce.current()).toBeUndefined();
    await expect(bot.refreshSubmissionNonce()).resolves.toBe(8);
    expect(submissionNonce.current()).toBe(8);
  });

  it("does not let a still-timely nonce read cross an uncertainty epoch", async () => {
    vi.useFakeTimers();
    const old = deferred<number>();
    actions.getTransactionCount.mockReturnValueOnce(old.promise).mockResolvedValue(7);
    const submissionNonce = new SubmissionNonceCoordinator();
    const bot = Object.assign(
      Object.create(LiquidationBot.prototype) as { refreshSubmissionNonce(): Promise<number> },
      { client: { account: { address: ASSET } }, submissionNonce },
    );
    const invalidated = expect(bot.refreshSubmissionNonce()).rejects.toThrow(/predates/);
    submissionNonce.markUncertain(1000);
    await vi.advanceTimersByTimeAsync(1001);
    old.resolve(5);
    await invalidated;
    expect(submissionNonce.current()).toBeUndefined();
    await expect(bot.refreshSubmissionNonce()).resolves.toBe(7);
  });

  it("does not even issue a nonce read during the uncertainty pause", async () => {
    const submissionNonce = new SubmissionNonceCoordinator();
    submissionNonce.markUncertain(5000);
    const bot = Object.assign(
      Object.create(LiquidationBot.prototype) as { refreshSubmissionNonce(): Promise<number> },
      { client: { account: { address: ASSET } }, submissionNonce },
    );
    await expect(bot.refreshSubmissionNonce()).rejects.toThrow(/uncertain/);
    expect(actions.getTransactionCount).not.toHaveBeenCalled();
  });

  it("bounds a hung fee quote and ignores its late stale value", async () => {
    vi.useFakeTimers();
    const pending = deferred<{ maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }>();
    actions.estimateFeesPerGas
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValue({ maxFeePerGas: 200n, maxPriorityFeePerGas: 2n });
    const bot = Object.assign(
      Object.create(LiquidationBot.prototype) as {
        refreshFeeQuote(): Promise<{ maxFeePerGas: bigint }>;
        feeQuote?: { maxFeePerGas: bigint };
        feeQuoteRefresh?: Promise<unknown>;
      },
      {
        client: {},
        priorityFeeMultiplier: 1,
        minPriorityFeePerGas: 0n,
        maxPriorityFeePerGas: 100n,
      },
    );
    const a = expect(bot.refreshFeeQuote()).rejects.toThrow("fee quote read exceeded");
    const b = expect(bot.refreshFeeQuote()).rejects.toThrow("fee quote read exceeded");
    await vi.advanceTimersByTimeAsync(5001);
    await Promise.all([a, b]);
    expect(actions.estimateFeesPerGas).toHaveBeenCalledOnce();
    expect(bot.feeQuoteRefresh).toBeUndefined();
    const fresh = await bot.refreshFeeQuote();
    pending.resolve({ maxFeePerGas: 9999n, maxPriorityFeePerGas: 99n });
    await Promise.resolve();
    await Promise.resolve();
    expect(bot.feeQuote).toBe(fresh);
    expect(bot.feeQuote?.maxFeePerGas).toBe(200n);
  });
  it("clears hung decimals single-flight without caching a late result", async () => {
    vi.useFakeTimers();
    const pending = deferred<number>();
    actions.readContract.mockReturnValueOnce(pending.promise).mockResolvedValue(6);
    const bot = Object.assign(
      Object.create(LiquidationBot.prototype) as { getDecimals(asset: Address): Promise<number> },
      {
        client: {},
        wNative: "0x2222222222222222222222222222222222222222",
        decimalsCache: new Map(),
        decimalsRefreshes: new Map(),
      },
    );
    const rejected = expect(bot.getDecimals(ASSET)).rejects.toThrow("token decimals read exceeded");
    await vi.advanceTimersByTimeAsync(5001);
    await rejected;
    expect(bot.decimalsRefreshes.size).toBe(0);
    await expect(bot.getDecimals(ASSET)).resolves.toBe(6);
    pending.resolve(18);
    await Promise.resolve();
    await Promise.resolve();
    await expect(bot.getDecimals(ASSET)).resolves.toBe(6);
  });
  it("permits a new read-only warmup after timeout and old completion cannot clear its latch", async () => {
    vi.useFakeTimers();
    const old = deferred<undefined>();
    const current = deferred<undefined>();
    const refreshFastPath = vi
      .fn()
      .mockReturnValueOnce(old.promise)
      .mockReturnValue(current.promise);
    const bot = Object.assign(
      Object.create(LiquidationBot.prototype) as Pick<LiquidationBot, "warmFastPath">,
      { refreshFastPath },
    );
    const expired = expect(bot.warmFastPath()).rejects.toThrow(
      "read-only fast-path warmup exceeded",
    );
    await vi.advanceTimersByTimeAsync(8001);
    await expired;
    const a = bot.warmFastPath();
    old.resolve(undefined);
    await Promise.resolve();
    await Promise.resolve();
    const b = bot.warmFastPath();
    expect(refreshFastPath).toHaveBeenCalledTimes(2);
    current.resolve(undefined);
    await Promise.all([a, b]);
    expect(vi.getTimerCount()).toBe(0);
  });
  it("cleans deadline timers for synchronous throws and consumes a late read rejection", async () => {
    vi.useFakeTimers();
    await expect(
      withReadDeadline(
        () => {
          throw new Error("sync failure");
        },
        100,
        "read",
      ),
    ).rejects.toThrow("sync failure");
    expect(vi.getTimerCount()).toBe(0);
    const late = deferred<undefined>();
    const rejected = expect(withReadDeadline(() => late.promise, 100, "read")).rejects.toThrow(
      "read exceeded",
    );
    await vi.advanceTimersByTimeAsync(101);
    await rejected;
    late.reject(new Error("late failure"));
    await Promise.resolve();
    await Promise.resolve();
    expect(vi.getTimerCount()).toBe(0);
  });
});
