import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  CandidateHttpError,
  loadInitialCandidates,
  type CandidateRefreshOptions,
} from "../../src/svr/candidateStartup.js";
import { SvrStrategy } from "../../src/svr/strategy.js";

import { cfg } from "./svrFixtures.js";

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
function fixture() {
  const controller = new AbortController();
  const options = {
    signal: controller.signal,
    stopRequested: vi.fn(() => false),
    onStop: vi.fn(),
    log: vi.fn(),
  };
  const refresh = vi.fn(async (_options: CandidateRefreshOptions) => {});
  return { controller, options, refresh, run: () => loadInitialCandidates(refresh, options) };
}
const timeout = () => new DOMException("read timed out", "TimeoutError");
describe("bounded first candidate initialization, no wallet or network", () => {
  it("uses a startup-only ten-second allowance without changing any runtime configuration", async () => {
    const f = fixture();
    await f.run();
    expect(f.refresh).toHaveBeenCalledOnce();
    expect(f.refresh).toHaveBeenCalledWith(
      expect.objectContaining({ timeoutMs: 10000, signal: expect.any(AbortSignal) }),
    );
    expect(f.options.log).toHaveBeenCalledWith(
      "startup-candidates-ready",
      expect.objectContaining({ attempt: 1, stage: "candidate-loading" }),
    );
    expect(vi.getTimerCount()).toBe(0);
  });
  it.each([
    timeout(),
    new CandidateHttpError(408),
    new CandidateHttpError(429),
    new CandidateHttpError(503),
    Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } }),
  ])("retries only recognized transient error %s then recovers", async (error) => {
    const f = fixture();
    f.refresh.mockRejectedValueOnce(error);
    const running = f.run();
    await vi.advanceTimersByTimeAsync(999);
    expect(f.refresh).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    await running;
    expect(f.refresh).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });
  it("caps three hanging reads plus 1/2-second backoffs at 33 seconds and cancels each old read", async () => {
    const f = fixture();
    const signals: AbortSignal[] = [];
    f.refresh.mockImplementation((options) => {
      signals.push(options.signal);
      return new Promise(() => {});
    });
    const running = f.run(),
      outcome = expect(running).rejects.toThrow("Initial candidate read deadline exceeded");
    await vi.advanceTimersByTimeAsync(32999);
    expect(f.refresh).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    await outcome;
    expect(signals).toHaveLength(3);
    expect(signals.every((x) => x.aborted)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60000);
    expect(f.refresh).toHaveBeenCalledTimes(3);
  });
  it.each([
    new CandidateHttpError(400),
    new CandidateHttpError(401),
    new CandidateHttpError(403),
    new CandidateHttpError(404),
    new SyntaxError("invalid JSON"),
    new Error("candidate-api-query"),
    new Error("candidate-api-data"),
    new Error("candidate-api-address"),
    new TypeError("programming bug"),
    new TypeError("fetch failed"),
  ])("fails immediately for non-transient error %s", async (error) => {
    const f = fixture();
    f.refresh.mockRejectedValue(error);
    await expect(f.run()).rejects.toBe(error);
    expect(f.refresh).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });
  it.each(["fetch", "backoff"])(
    "cancels user-interrupted %s without another attempt",
    async (phase) => {
      const f = fixture();
      if (phase === "fetch") f.refresh.mockImplementation(() => new Promise(() => {}));
      else f.refresh.mockRejectedValue(timeout());
      const running = f.run(),
        outcome = expect(running).rejects.toThrow("svr-stopped");
      await vi.advanceTimersByTimeAsync(0);
      f.controller.abort(new Error("svr-stopped"));
      await outcome;
      await vi.advanceTimersByTimeAsync(60000);
      expect(f.refresh).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    },
  );
  it.each(["fetch", "backoff"])(
    "polls STOP during %s, cancels and notifies the outer lifecycle once",
    async (phase) => {
      const f = fixture();
      if (phase === "fetch") f.refresh.mockImplementation(() => new Promise(() => {}));
      else f.refresh.mockRejectedValue(timeout());
      const running = f.run(),
        outcome = expect(running).rejects.toThrow("svr-stopped");
      await vi.advanceTimersByTimeAsync(0);
      f.options.stopRequested.mockReturnValue(true);
      await vi.advanceTimersByTimeAsync(100);
      await outcome;
      expect(f.options.onStop).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(60000);
      expect(f.refresh).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    },
  );
  it("does not even begin when already cancelled", async () => {
    const f = fixture();
    f.controller.abort(new Error("svr-stopped"));
    await expect(f.run()).rejects.toThrow("svr-stopped");
    expect(f.refresh).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("initialization with real strategy and abort-ignoring fake HTTP", () => {
  it.each(["headers", "body"] as const)(
    "releases refreshing at ten seconds during %s, retries and excludes the late old result",
    async (phase) => {
      let resolveHeaders!: (value: Response) => void;
      let resolveBody!: (value: unknown) => void;
      const pendingHeaders = new Promise<Response>((resolve) => {
        resolveHeaders = resolve;
      });
      const pendingBody = new Promise<unknown>((resolve) => {
        resolveBody = resolve;
      });
      const oldAddress = "0x1111111111111111111111111111111111111111";
      const newAddress = "0x2222222222222222222222222222222222222222";
      const data = (address: string) => ({
        data: {
          marketPositions: {
            pageInfo: { countTotal: 1 },
            items: [{ user: { address } }],
          },
        },
      });
      let firstSignal: AbortSignal | null | undefined;
      const fakeFetch = vi.fn((_input: unknown, _init?: RequestInit) =>
        Promise.resolve(new Response(JSON.stringify(data(newAddress)))),
      );
      fakeFetch.mockImplementationOnce((_input, init) => {
        firstSignal = init?.signal;
        return phase === "headers"
          ? pendingHeaders
          : Promise.resolve({ ok: true, json: () => pendingBody } as Response);
      });
      vi.stubGlobal("fetch", fakeFetch);
      const log = vi.fn();
      const config = cfg();
      const strategy = new SvrStrategy(
        config,
        {} as ConstructorParameters<typeof SvrStrategy>[1],
        log,
      );
      const f = fixture();
      const running = loadInitialCandidates(
        (options) => strategy.refreshCandidates(options),
        f.options,
      );
      await vi.advanceTimersByTimeAsync(9999);
      expect(fakeFetch).toHaveBeenCalledOnce();
      expect(strategy.candidates).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(firstSignal?.aborted).toBe(true);
      expect(f.options.log).toHaveBeenCalledWith(
        "startup-candidates-failed",
        expect.objectContaining({ attempt: 1, retrying: true }),
      );
      await vi.advanceTimersByTimeAsync(1000);
      await running;
      expect(fakeFetch).toHaveBeenCalledTimes(2);
      expect(strategy.candidates).toEqual([newAddress]);
      const publishedAt = strategy.candidateAt;
      if (phase === "headers") resolveHeaders(new Response(JSON.stringify(data(oldAddress))));
      else resolveBody(data(oldAddress));
      await vi.advanceTimersByTimeAsync(100);
      expect(strategy.candidates).toEqual([newAddress]);
      expect(strategy.candidateAt).toBe(publishedAt);
      expect(log).toHaveBeenCalledTimes(1);
      expect(log).toHaveBeenCalledWith("candidates", expect.objectContaining({ count: 1 }));
      expect(config.rpcTimeoutMs).toBe(3000);
      expect(vi.getTimerCount()).toBe(0);
    },
  );
  it.each(["startup-candidates-attempt", "startup-candidates-ready", "startup-candidates-failed"])(
    "cleans all timers if %s logging fails",
    async (event) => {
      const f = fixture();
      if (event === "startup-candidates-failed") f.refresh.mockRejectedValueOnce(timeout());
      f.options.log.mockImplementation((name) => {
        if (name === event) throw new Error("disk-full");
      });
      await expect(f.run()).rejects.toThrow("disk-full");
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(60000);
      expect(f.refresh).toHaveBeenCalledTimes(event === "startup-candidates-attempt" ? 0 : 1);
    },
  );
});
