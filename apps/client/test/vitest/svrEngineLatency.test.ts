import { zeroHash } from "viem";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SvrEngine, type EngineDeps } from "../../src/svr/engine.js";

import { cfg, frame, prepared } from "./svrFixtures.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function deps(): EngineDeps {
  return {
    prepare: vi.fn(async () => prepared()),
    head: vi.fn(async () => ({
      number: 100n,
      hash: zeroHash,
      parentHash: zeroHash,
      timestamp: BigInt(Math.floor(Date.now() / 1000)),
    })),
    verify: vi.fn(async () => {}),
    bonded: vi.fn(async () => 10n ** 18n),
    reserve: vi.fn(),
    authorized: vi.fn(async () => {}),
    // Dummy-only dependencies: no account, wallet or transport is instantiated.
    sign: vi.fn(async () => "0x1234" as const),
    submit: vi.fn(async () => ({ accepted: true })),
    ready: () => true,
    log: vi.fn(),
    onAttemptFinished: vi.fn(async () => {}),
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-10-21T02:18:00.000Z"));
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("SVR read-only preparation deadline", () => {
  it("aborts a hung prepare at the original age budget and ignores its late result", async () => {
    const d = deps();
    const pending = deferred<ReturnType<typeof prepared> | undefined>();
    let signal: AbortSignal | undefined;
    d.prepare = vi.fn((_auction, s) => {
      signal = s;
      return pending.promise;
    });
    const engine = new SvrEngine({ ...cfg("live"), maxConcurrentAuctions: 1 }, d);
    const handled = engine.handle(frame("slow"));
    await vi.advanceTimersByTimeAsync(1499);
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await handled;
    expect(signal?.aborted).toBe(true);
    expect(signal?.reason.message).toBe("auction-too-old");
    expect(d.log).toHaveBeenCalledWith(
      "preparation-result",
      expect.objectContaining({
        id: "slow",
        outcome: "deadline-exceeded",
        elapsedMs: 1500,
        withinBudget: false,
      }),
    );
    expect(d.reserve).not.toHaveBeenCalled();
    expect(d.sign).not.toHaveBeenCalled();
    expect(d.submit).not.toHaveBeenCalled();
    pending.resolve(prepared());
    await vi.advanceTimersByTimeAsync(0);
    expect(d.sign).not.toHaveBeenCalled();
    expect(d.submit).not.toHaveBeenCalled();
    expect(d.log).not.toHaveBeenCalledWith("forecast", expect.anything());
    expect(vi.getTimerCount()).toBe(0);
  });

  it("releases only the timed-out read-only slot so a new auction can be processed", async () => {
    const d = deps();
    const slow = deferred<ReturnType<typeof prepared> | undefined>();
    d.prepare = vi
      .fn()
      .mockImplementationOnce(() => slow.promise)
      .mockResolvedValue(prepared());
    const engine = new SvrEngine({ ...cfg("live"), maxConcurrentAuctions: 1 }, d);
    const first = engine.handle(frame("slow"));
    await vi.advanceTimersByTimeAsync(1500);
    await first;
    await engine.handle(frame("new"));
    expect(d.sign).toHaveBeenCalledOnce();
    expect(d.submit).toHaveBeenCalledOnce();
    expect(d.reserve).toHaveBeenCalledWith(
      "new",
      expect.any(BigInt),
      expect.any(BigInt),
      expect.any(BigInt),
    );
    slow.resolve(prepared());
    await vi.advanceTimersByTimeAsync(0);
    expect(d.sign).toHaveBeenCalledOnce();
    expect(d.submit).toHaveBeenCalledOnce();
  });

  it("consumes parsing/log time instead of granting prepare a fresh full budget", async () => {
    const d = deps();
    d.log = vi.fn((event) => {
      if (event === "auction") vi.setSystemTime(Date.now() + 400);
    });
    d.prepare = vi.fn(() => new Promise<ReturnType<typeof prepared> | undefined>(() => {}));
    const handled = new SvrEngine(cfg("live"), d).handle(frame("original-clock"));
    await vi.advanceTimersByTimeAsync(1099);
    expect(d.log).not.toHaveBeenCalledWith("auction-skipped-or-unconfirmed", expect.anything());
    await vi.advanceTimersByTimeAsync(1);
    await handled;
    expect(d.log).toHaveBeenCalledWith(
      "preparation-result",
      expect.objectContaining({
        elapsedMs: 1100,
        auctionAgeMs: 1500,
        outcome: "deadline-exceeded",
      }),
    );
    expect(d.sign).not.toHaveBeenCalled();
  });

  it("records a timely empty result as no-candidate rather than timeout", async () => {
    const d = deps();
    d.prepare = vi.fn(async () => undefined);
    await new SvrEngine(cfg("live"), d).handle(frame("empty"));
    expect(d.log).toHaveBeenCalledWith(
      "preparation-result",
      expect.objectContaining({ id: "empty", outcome: "no-candidate", withinBudget: true }),
    );
    expect(d.log).toHaveBeenCalledWith("no-profitable-candidate", { id: "empty" });
    expect(d.log).not.toHaveBeenCalledWith("auction-skipped-or-unconfirmed", expect.anything());
    expect(d.sign).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("preserves an observed empty result even when CPU work or clock advance breaches freshness", async () => {
    const d = deps();
    d.prepare = vi.fn(async () => {
      vi.setSystemTime(Date.now() + 2000);
      return undefined;
    });
    await new SvrEngine(cfg("live"), d).handle(frame("late-empty"));
    const calls = vi.mocked(d.log).mock.calls;
    const outcome = calls.findIndex(([event]) => event === "preparation-result");
    const empty = calls.findIndex(([event]) => event === "no-profitable-candidate");
    const stale = calls.findIndex(([event]) => event === "auction-skipped-or-unconfirmed");
    expect(outcome).toBeGreaterThanOrEqual(0);
    expect(empty).toBeGreaterThan(outcome);
    expect(stale).toBeGreaterThan(empty);
    expect(d.log).toHaveBeenCalledWith(
      "preparation-result",
      expect.objectContaining({ outcome: "no-candidate", withinBudget: false, elapsedMs: 2000 }),
    );
    expect(d.log).toHaveBeenCalledWith("auction-skipped-or-unconfirmed", {
      id: "late-empty",
      reason: "auction-too-old",
    });
    expect(d.sign).not.toHaveBeenCalled();
  });

  it("records a late candidate but retains the original post-prepare freshness guard", async () => {
    const d = deps();
    d.prepare = vi.fn(async () => {
      vi.setSystemTime(Date.now() + 2000);
      return prepared();
    });
    await new SvrEngine(cfg("live"), d).handle(frame("late-candidate"));
    expect(d.log).toHaveBeenCalledWith(
      "preparation-result",
      expect.objectContaining({ outcome: "candidate", withinBudget: false }),
    );
    expect(d.verify).not.toHaveBeenCalled();
    expect(d.reserve).not.toHaveBeenCalled();
    expect(d.sign).not.toHaveBeenCalled();
  });

  it("stop aborts all outstanding preparations and cannot revive on late resolve/reject", async () => {
    const d = deps();
    const first = deferred<ReturnType<typeof prepared> | undefined>();
    const second = deferred<ReturnType<typeof prepared> | undefined>();
    const signals: AbortSignal[] = [];
    d.prepare = vi.fn<EngineDeps["prepare"]>((_a, signal) => {
      if (!signal) throw new Error("missing-prepare-signal");
      signals.push(signal);
      return signals.length === 1 ? first.promise : second.promise;
    });
    const engine = new SvrEngine({ ...cfg("live"), maxConcurrentAuctions: 2 }, d);
    const one = engine.handle(frame("one"));
    const two = engine.handle(frame("two"));
    await vi.advanceTimersByTimeAsync(0);
    expect(signals).toHaveLength(2);
    engine.stop();
    await Promise.all([one, two]);
    expect(signals.every((s) => s.aborted)).toBe(true);
    expect(d.log).toHaveBeenCalledWith(
      "preparation-result",
      expect.objectContaining({ outcome: "stopped", reason: "svr-stopped" }),
    );
    first.resolve(prepared());
    second.reject(new Error("late-read-only-failure"));
    await vi.advanceTimersByTimeAsync(0);
    await engine.handle(frame("after-stop"));
    expect(d.prepare).toHaveBeenCalledTimes(2);
    expect(d.sign).not.toHaveBeenCalled();
    expect(d.submit).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cleans up timers on synchronous preparation failure", async () => {
    const d = deps();
    d.prepare = vi.fn(() => {
      throw new Error("candidate-cache-stale");
    });
    await new SvrEngine(cfg("live"), d).handle(frame("failed"));
    expect(d.log).toHaveBeenCalledWith(
      "preparation-result",
      expect.objectContaining({ outcome: "failed", reason: "candidate-cache-stale" }),
    );
    expect(d.sign).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not apply preparation timeout to a reserved signing or settlement attempt", async () => {
    const d = deps();
    const signing = deferred<`0x${string}`>();
    const settling = deferred<undefined>();
    d.sign = vi.fn(() => signing.promise);
    d.onAttemptFinished = vi.fn(() => settling.promise);
    const engine = new SvrEngine({ ...cfg("live"), maxConcurrentAuctions: 1 }, d);
    const first = engine.handle(frame("reserved"));
    await vi.advanceTimersByTimeAsync(0);
    expect(d.reserve).toHaveBeenCalledOnce();
    expect(d.sign).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(2000);
    await engine.handle(frame("during-sign"));
    expect(d.log).toHaveBeenCalledWith("capacity-skip", { id: "during-sign" });
    signing.resolve("0x1234");
    await vi.advanceTimersByTimeAsync(0);
    expect(d.onAttemptFinished).toHaveBeenCalledOnce();
    expect(d.submit).not.toHaveBeenCalled();
    await engine.handle(frame("during-settlement"));
    expect(d.log).toHaveBeenCalledWith("capacity-skip", { id: "during-settlement" });
    expect(d.reserve).toHaveBeenCalledOnce();
    settling.resolve(undefined);
    await first;
  });

  it("stop after reservation does not discard its reconciliation", async () => {
    const d = deps();
    const signing = deferred<`0x${string}`>();
    d.sign = vi.fn(() => signing.promise);
    const engine = new SvrEngine({ ...cfg("live"), maxConcurrentAuctions: 1 }, d);
    const handled = engine.handle(frame("reserved-stop"));
    await vi.advanceTimersByTimeAsync(0);
    expect(d.reserve).toHaveBeenCalledOnce();
    engine.stop();
    signing.resolve("0x1234");
    await handled;
    expect(d.submit).not.toHaveBeenCalled();
    expect(d.onAttemptFinished).toHaveBeenCalledOnce();
    expect(d.log).toHaveBeenCalledWith("auction-skipped-or-unconfirmed", {
      id: "reserved-stop",
      reason: "svr-stopped",
    });
  });
});

describe("SVR pipelined draft validation", () => {
  const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

  it("overlaps checks with forecast and keeps both real head checks without extending 1500ms", async () => {
    const d = deps();
    const baseHead = d.head;
    d.head = vi.fn(async () => {
      await delay(300);
      return baseHead();
    });
    d.verify = vi.fn(async () => {
      await delay(300);
    });
    d.bonded = vi.fn(async () => {
      await delay(300);
      return 10n ** 18n;
    });
    d.prepare = vi.fn(async (_a, _signal, validateDraft) => {
      await delay(600); // Two dependent quotes.
      await Promise.all([delay(300), validateDraft!(prepared())]);
      return prepared();
    });
    const handled = new SvrEngine(cfg("live"), d).handle(frame("pipeline"));
    await vi.advanceTimersByTimeAsync(1199);
    expect(d.submit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await handled;
    expect(d.verify).toHaveBeenCalledOnce();
    expect(d.head).toHaveBeenCalledTimes(2);
    expect(d.sign).toHaveBeenCalledOnce();
    expect(d.submit).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["data", "bid"] as const)("never reuses checks when final %s changes", async (field) => {
    const d = deps();
    d.prepare = vi.fn(async (_a, _signal, validateDraft) => {
      await validateDraft!(prepared());
      return { ...prepared(), [field]: field === "data" ? "0xabcd" : prepared().bid + 1n };
    });
    await new SvrEngine(cfg("live"), d).handle(frame("changed-" + field));
    expect(d.verify).toHaveBeenCalledTimes(2);
    expect(d.sign).toHaveBeenCalledOnce();
    expect(d.head).toHaveBeenCalledTimes(3);
    expect(d.verify).toHaveBeenLastCalledWith(
      expect.objectContaining(
        field === "data" ? { data: "0xabcd" } : { bidAmount: prepared().bid + 1n },
      ),
    );
  });

  it("uses strict combined verification when supplied and keeps final head/authorization checks", async () => {
    const d = deps();
    d.verifyAndBond = vi.fn(async () => 10n ** 18n);
    await new SvrEngine(cfg("live"), d).handle(frame("combined-reads"));
    expect(d.verifyAndBond).toHaveBeenCalledOnce();
    expect(d.verify).not.toHaveBeenCalled();
    expect(d.bonded).not.toHaveBeenCalled();
    expect(d.head).toHaveBeenCalledTimes(2);
    expect(d.authorized).toHaveBeenCalledTimes(2);
    expect(d.submit).toHaveBeenCalledOnce();
  });
  it.each(["failure", "insufficient", "invalid"])(
    "combined %s result never reaches signing or fallback",
    async (kind) => {
      const d = deps();
      d.verifyAndBond = vi.fn(async () => {
        if (kind === "failure") throw Error("hash mismatch");
        return kind === "invalid" ? (undefined as unknown as bigint) : 0n;
      });
      await new SvrEngine(cfg("live"), d).handle(frame("combined-" + kind));
      expect(d.verify).not.toHaveBeenCalled();
      expect(d.bonded).not.toHaveBeenCalled();
      expect(d.reserve).not.toHaveBeenCalled();
      expect(d.sign).not.toHaveBeenCalled();
    },
  );
  it("does not sign after failed pipeline verification", async () => {
    const d = deps();
    d.verify = vi.fn(async () => {
      throw Error("Solver EIP712 hash mismatch");
    });
    d.prepare = vi.fn(async (_a, _signal, validateDraft) => {
      await validateDraft!(prepared());
      return prepared();
    });
    await new SvrEngine(cfg("live"), d).handle(frame("invalid-draft"));
    expect(d.reserve).not.toHaveBeenCalled();
    expect(d.sign).not.toHaveBeenCalled();
  });

  it("keeps after-gas profit guards even when draft checks pass", async () => {
    const d = deps();
    d.prepare = vi.fn(async (_a, _signal, validateDraft) => {
      const p = { ...prepared(), expectedNative: prepared().bid + cfg().minNetProfitWei };
      await validateDraft!(p);
      return p;
    });
    await new SvrEngine(cfg("live"), d).handle(frame("not-after-gas-profitable"));
    expect(d.verify).toHaveBeenCalledOnce();
    expect(d.reserve).not.toHaveBeenCalled();
    expect(d.sign).not.toHaveBeenCalled();
  });

  it("cancels hung fallback checks at the original deadline and releases the unreserved slot", async () => {
    const d = deps();
    const pending = deferred<unknown>();
    d.verify = vi
      .fn()
      .mockImplementationOnce(() => pending.promise)
      .mockResolvedValue(undefined);
    const engine = new SvrEngine({ ...cfg("live"), maxConcurrentAuctions: 1 }, d);
    const first = engine.handle(frame("hung-validation"));
    await vi.advanceTimersByTimeAsync(1500);
    await first;
    expect(d.reserve).not.toHaveBeenCalled();
    await engine.handle(frame("next-auction"));
    expect(d.submit).toHaveBeenCalledOnce();
    pending.resolve(undefined);
    await vi.advanceTimersByTimeAsync(0);
    expect(d.sign).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stop also aborts unreserved fallback verification, not just preparation", async () => {
    const d = deps();
    d.bonded = vi.fn(() => new Promise<bigint>(() => {}));
    const engine = new SvrEngine(cfg("live"), d);
    const handling = engine.handle(frame("stop-validation"));
    await vi.advanceTimersByTimeAsync(0);
    engine.stop();
    await handling;
    expect(d.reserve).not.toHaveBeenCalled();
    expect(d.sign).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("SVR late failed-candidate read cleanup", () => {
  it("cancels a discarded candidate read after final preparation and never publishes it", async () => {
    const d = deps();
    const abandoned = deferred<unknown>();
    d.verify = vi
      .fn()
      .mockImplementationOnce(() => abandoned.promise)
      .mockResolvedValue(undefined);
    let discarded: Promise<unknown> | undefined;
    d.prepare = vi.fn(async (_a, _signal, validate) => {
      discarded = validate!({ ...prepared(), data: "0xabcd" }).catch((error: unknown) => error);
      await validate!(prepared());
      return prepared();
    });
    await new SvrEngine(cfg("live"), d).handle(frame("discarded-candidate"));
    const outcome = await discarded;
    expect(outcome).toBeInstanceOf(Error);
    expect((outcome as Error).message).toBe("preparation-complete");
    expect(d.verify).toHaveBeenCalledTimes(2);
    expect(d.sign).toHaveBeenCalledOnce();
    abandoned.resolve(undefined);
    await vi.advanceTimersByTimeAsync(0);
    expect(d.submit).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });
});
