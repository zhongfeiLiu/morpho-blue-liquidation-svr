import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { SvrConfig } from "@morpho-blue-liquidation-bot/config/svrAtlas";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  config: undefined as SvrConfig | undefined,
  refreshCandidates: vi.fn(),
  refreshSnapshot: vi.fn(),
  strategyStop: vi.fn(),
  strategyConstructor: vi.fn(),
  strategyLog: undefined as ((event: string, detail?: unknown) => void) | undefined,
  gatewayConstructor: vi.fn(),
  gatewayStart: vi.fn(),
  gatewayStop: vi.fn(),
  engineConstructor: vi.fn(),
  engineStop: vi.fn(),
  account: vi.fn(() => {
    throw new Error("wallet-forbidden-in-lifecycle-test");
  }),
  client: vi.fn(() => ({})),
  preflight: vi.fn(async () => ({ domainVerified: true })),
}));

vi.mock("@morpho-blue-liquidation-bot/config/svrAtlas", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@morpho-blue-liquidation-bot/config/svrAtlas")>()),
  svrConfig: () => {
    if (!mocks.config || mocks.config.mode !== "shadow") throw new Error("shadow-config-required");
    return mocks.config;
  },
}));
vi.mock("viem/accounts", () => ({ privateKeyToAccount: mocks.account }));
vi.mock("../../src/svr/strategy.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/svr/strategy.js")>()),
  createSvrClient: mocks.client,
  SvrStrategy: class {
    constructor(
      _config: unknown,
      _client: unknown,
      log: (event: string, detail?: unknown) => void,
      snapshotClient?: unknown,
    ) {
      mocks.strategyConstructor(_config, _client, snapshotClient);
      mocks.strategyLog = log;
    }
    refreshCandidates = mocks.refreshCandidates;
    refreshSnapshot = mocks.refreshSnapshot;
    stop = mocks.strategyStop;
    setWarmSessionDeadline = vi.fn();
  },
}));
vi.mock("../../src/svr/gateway.js", () => ({
  AtlasGateway: class {
    constructor() {
      mocks.gatewayConstructor();
    }
    start = mocks.gatewayStart;
    stop = mocks.gatewayStop;
  },
}));
vi.mock("../../src/svr/engine.js", () => ({
  SvrEngine: class {
    constructor() {
      mocks.engineConstructor();
    }
    stop = mocks.engineStop;
  },
}));
vi.mock("../../src/svr/safety.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/svr/safety.js")>()),
  preflight: mocks.preflight,
}));

import { main } from "../../src/svr/script.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

let directory: string;
let previousExitCode: typeof process.exitCode;
let initialTerm: Set<NodeJS.SignalsListener>;
let initialInt: Set<NodeJS.SignalsListener>;

beforeEach(async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-10-23T00:00:00.000Z"));
  vi.clearAllMocks();
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "svr-lifecycle-test-"));
  previousExitCode = process.exitCode;
  initialTerm = new Set(process.listeners("SIGTERM"));
  initialInt = new Set(process.listeners("SIGINT"));
  const original = await vi.importActual<
    typeof import("@morpho-blue-liquidation-bot/config/svrAtlas")
  >("@morpho-blue-liquidation-bot/config/svrAtlas");
  mocks.config = {
    ...original.svrConfig({ SVR_MODE: "observe", SVR_OUTPUT_DIR: directory }),
    mode: "shadow",
    stateDir: path.join(directory, "state"),
    killSwitchFile: path.join(directory, "KILL"),
  };
  mocks.client.mockReset().mockReturnValue({});
  mocks.refreshCandidates.mockReset().mockResolvedValue(undefined);
  mocks.refreshSnapshot.mockReset().mockResolvedValue(undefined);
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.stubGlobal(
    "fetch",
    vi.fn(() => {
      throw new Error("network-forbidden-in-lifecycle-test");
    }),
  );
});

afterEach(() => {
  for (const listener of process.listeners("SIGTERM")) {
    if (!initialTerm.has(listener)) process.removeListener("SIGTERM", listener);
  }
  for (const listener of process.listeners("SIGINT")) {
    if (!initialInt.has(listener)) process.removeListener("SIGINT", listener);
  }
  process.exitCode = previousExitCode;
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  fs.rmSync(directory, { recursive: true, force: true });
});

function requestMockedStop() {
  // Invoke only this main()'s listener; never emit an OS/process-wide signal.
  const listener = process.listeners("SIGTERM").find((f) => !initialTerm.has(f));
  if (!listener) throw new Error("main-stop-handler-not-installed");
  listener("SIGTERM");
}

function expectNoTradingOrTransport() {
  expect(mocks.config?.mode).toBe("shadow");
  expect(mocks.account).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
}

describe("SVR startup stop lifecycle (shadow configuration and mocked transport only)", () => {
  it.each(["resolve", "reject"] as const)(
    "stopping during initial candidate await cannot restart timers when it later %ss",
    async (completion) => {
      const candidate = deferred<undefined>();
      mocks.refreshCandidates.mockImplementationOnce(() => candidate.promise);
      const running = main();
      await vi.advanceTimersByTimeAsync(0);
      expect(mocks.refreshCandidates).toHaveBeenCalledOnce();
      requestMockedStop();
      if (completion === "resolve") candidate.resolve(undefined);
      else candidate.reject(new Error("svr-stopped"));
      await running;
      expect(mocks.strategyStop).toHaveBeenCalledOnce();
      expect(mocks.refreshSnapshot).not.toHaveBeenCalled();
      expect(mocks.gatewayConstructor).not.toHaveBeenCalled();
      expect(mocks.gatewayStart).not.toHaveBeenCalled();
      expect(mocks.engineConstructor).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(120000);
      expect(mocks.refreshCandidates).toHaveBeenCalledOnce();
      expectNoTradingOrTransport();
    },
  );

  it.each(["resolve", "reject"] as const)(
    "stopping during initial snapshot await cannot recreate warm/run timers when it later %ss",
    async (completion) => {
      const snapshot = deferred<undefined>();
      mocks.refreshSnapshot.mockImplementationOnce(() => snapshot.promise);
      const running = main();
      await vi.advanceTimersByTimeAsync(0);
      expect(mocks.refreshSnapshot).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(1); // The pre-existing candidate interval.
      requestMockedStop();
      expect(vi.getTimerCount()).toBe(0);
      if (completion === "resolve") snapshot.resolve(undefined);
      else snapshot.reject(new Error("svr-stopped"));
      await running;
      expect(mocks.gatewayConstructor).not.toHaveBeenCalled();
      expect(mocks.engineConstructor).not.toHaveBeenCalled();
      expect(mocks.gatewayStart).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(120000);
      expect(mocks.refreshSnapshot).toHaveBeenCalledOnce();
      expect(mocks.refreshCandidates).toHaveBeenCalledOnce();
      expectNoTradingOrTransport();
    },
  );

  it("stops existing candidate/warm/run timers and never reopens the gateway after a late refresh", async () => {
    const lateWarm = deferred<undefined>();
    mocks.refreshSnapshot
      .mockResolvedValueOnce(undefined)
      .mockImplementation(() => lateWarm.promise);
    const running = main();
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.gatewayStart).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(3);
    await vi.advanceTimersByTimeAsync(1000);
    expect(mocks.refreshSnapshot).toHaveBeenCalledTimes(2);
    requestMockedStop();
    await running;
    expect(mocks.gatewayStop).toHaveBeenCalledOnce();
    expect(mocks.engineStop).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    lateWarm.resolve(undefined);
    await vi.advanceTimersByTimeAsync(120000);
    expect(mocks.gatewayStart).toHaveBeenCalledOnce();
    expect(mocks.refreshCandidates).toHaveBeenCalledOnce();
    expect(mocks.refreshSnapshot).toHaveBeenCalledTimes(2);
    expectNoTradingOrTransport();
  });
});

describe("real strategy candidate stop guards with fake HTTP only", () => {
  it.each(["headers", "body"] as const)(
    "does not publish a candidate response arriving after stop during %s",
    async (phase) => {
      const { SvrStrategy } = await vi.importActual<typeof import("../../src/svr/strategy.js")>(
        "../../src/svr/strategy.js",
      );
      const pendingHeaders = deferred<Response>();
      const pendingBody = deferred<unknown>();
      const oldAddress = "0x1111111111111111111111111111111111111111";
      const newAddress = "0x2222222222222222222222222222222222222222";
      const oldTime = Date.now() - 1000;
      const log = vi.fn();
      let passedSignal: AbortSignal | null | undefined;
      const fakeFetch = vi.fn((_input: unknown, init?: RequestInit) => {
        passedSignal = init?.signal;
        return phase === "headers"
          ? pendingHeaders.promise
          : Promise.resolve({ ok: true, json: () => pendingBody.promise } as Response);
      });
      vi.stubGlobal("fetch", fakeFetch);
      const strategy = new SvrStrategy(
        mocks.config!,
        {} as ConstructorParameters<typeof SvrStrategy>[1],
        log,
      );
      strategy.candidates = [oldAddress];
      strategy.candidateAt = oldTime;
      const refreshing = strategy.refreshCandidates();
      const outcome = expect(refreshing).rejects.toThrow("svr-stopped");
      await Promise.resolve();
      expect(fakeFetch).toHaveBeenCalledOnce();
      strategy.stop();
      expect(passedSignal?.aborted).toBe(true);
      const data = {
        data: {
          marketPositions: {
            pageInfo: { countTotal: 1 },
            items: [{ user: { address: newAddress } }],
          },
        },
      };
      if (phase === "headers") pendingHeaders.resolve(new Response(JSON.stringify(data)));
      else pendingBody.resolve(data);
      await outcome;
      expect(strategy.candidates).toEqual([oldAddress]);
      expect(strategy.candidateAt).toBe(oldTime);
      expect(log).not.toHaveBeenCalledWith("candidates", expect.anything());
      await strategy.refreshCandidates();
      await strategy.refreshSnapshot();
      expect(fakeFetch).toHaveBeenCalledOnce();
      expect(mocks.account).not.toHaveBeenCalled();
    },
  );
});

describe("SVR explicit finite-run stop reason", () => {
  it("runs a mocked seven-day window once and stops at its exact deadline", async () => {
    mocks.config!.durationMs = 604800000;
    // Disable refresh intervals only; exercise the real run timer without 600k polling ticks.
    const intervals = vi
      .spyOn(globalThis, "setInterval")
      .mockImplementation(() => 0 as unknown as ReturnType<typeof setInterval>);
    const running = main();
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.gatewayStart).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(604799999);
    expect(mocks.gatewayStop).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await running;
    expect(mocks.gatewayStop).toHaveBeenCalledOnce();
    expect(mocks.engineStop).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    expectNoTradingOrTransport();
    intervals.mockRestore();
  });
  it("reports duration expiry instead of silently appearing as a permanent service", async () => {
    mocks.config!.durationMs = 2000;
    const running = main();
    await vi.advanceTimersByTimeAsync(2000);
    await running;
    const records = fs
      .readdirSync(directory)
      .filter((x) => x.endsWith(".jsonl"))
      .flatMap((x) =>
        fs
          .readFileSync(path.join(directory, x), "utf8")
          .trim()
          .split("\n")
          .map((x) => JSON.parse(x)),
      );
    expect(records.find((x) => x.event === "run-window").detail).toMatchObject({
      durationMs: 2000,
      autoRestart: false,
    });
    expect(records.find((x) => x.event === "summary").detail).toMatchObject({
      stopReason: "duration-expired",
      configuredDurationMs: 2000,
    });
    expect(mocks.gatewayStart).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    expectNoTradingOrTransport();
  });
});

describe("SVR shutdown cannot depend on telemetry", () => {
  it("still cancels and resolves when stopping log writes fail", async () => {
    const original = fs.appendFileSync;
    vi.spyOn(fs, "appendFileSync").mockImplementation((file, data, options) => {
      if (String(data).includes('"event":"stopping"')) throw Error("disk-full");
      original(file, data, options);
    });
    const running = main();
    await vi.advanceTimersByTimeAsync(0);
    requestMockedStop();
    await running;
    expect(mocks.engineStop).toHaveBeenCalledOnce();
    expect(mocks.strategyStop).toHaveBeenCalledOnce();
    expect(mocks.gatewayStop).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("seven-day snapshot diagnostic sampling", () => {
  it("samples only warm diagnostics while keeping trade and candidate evidence complete", async () => {
    const running = main();
    await vi.advanceTimersByTimeAsync(0);
    const log = mocks.strategyLog!;
    for (let i = 0; i < 60; i++) {
      log("snapshot-ready", { blockNumber: i });
      log("snapshot-refresh-failed", { reason: "dummy-rpc-timeout" });
      log("candidates", { count: 1 });
      log("operation-signed", { id: `dummy-not-a-real-signature-${i}` });
    }
    // Advance the diagnostic clock without running the session timer.
    vi.setSystemTime(Date.now() + 60000);
    log("snapshot-ready", { blockNumber: 60 });
    log("snapshot-refresh-failed", { reason: "dummy-rpc-timeout" });
    requestMockedStop();
    await running;
    const records = fs.readdirSync(directory).flatMap((file) =>
      fs
        .readFileSync(path.join(directory, file), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line)),
    );
    for (const event of ["snapshot-ready", "snapshot-refresh-failed"]) {
      const selected = records.filter((r) => r.event === event);
      expect(selected).toHaveLength(2);
      expect(selected[0].detail.suppressedSincePrevious).toBe(0);
      expect(selected[1].detail.suppressedSincePrevious).toBe(59);
      expect(records.find((r) => r.event === "summary").detail.counts[event]).toBe(61);
    }
    expect(records.filter((r) => r.event === "candidates")).toHaveLength(60);
    expect(records.filter((r) => r.event === "operation-signed")).toHaveLength(60);
    expectNoTradingOrTransport();
  });
});

describe("bounded initial candidate retries at the script boundary", () => {
  it("does not construct the gateway until retry success and starts the full run clock afterwards", async () => {
    mocks.config!.durationMs = 2000;
    mocks.refreshCandidates.mockRejectedValueOnce(
      new DOMException("API timed out", "TimeoutError"),
    );
    const running = main();
    await vi.advanceTimersByTimeAsync(999);
    expect(mocks.refreshCandidates).toHaveBeenCalledOnce();
    expect(mocks.gatewayConstructor).not.toHaveBeenCalled();
    expect(mocks.engineConstructor).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(mocks.refreshCandidates).toHaveBeenCalledTimes(2);
    expect(mocks.refreshSnapshot).toHaveBeenCalledOnce();
    expect(mocks.gatewayStart).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1999);
    expect(mocks.gatewayStop).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await running;
    expect(mocks.gatewayStop).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    expectNoTradingOrTransport();
  });
  it.each(["signal", "file"] as const)(
    "%s STOP during retry backoff prevents a later retry or gateway construction",
    async (source) => {
      mocks.refreshCandidates.mockRejectedValueOnce(
        new DOMException("API timed out", "TimeoutError"),
      );
      const running = main();
      await vi.advanceTimersByTimeAsync(0);
      if (source === "signal") requestMockedStop();
      else fs.writeFileSync(mocks.config!.killSwitchFile, "test-only STOP");
      await vi.advanceTimersByTimeAsync(100);
      await running;
      await vi.advanceTimersByTimeAsync(60000);
      expect(mocks.refreshCandidates).toHaveBeenCalledOnce();
      expect(mocks.refreshSnapshot).not.toHaveBeenCalled();
      expect(mocks.gatewayConstructor).not.toHaveBeenCalled();
      expect(mocks.engineConstructor).not.toHaveBeenCalled();
      expect(mocks.gatewayStart).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
      expectNoTradingOrTransport();
    },
  );
  it("state STOP cancels a hanging initial refresh without waiting for its deadline", async () => {
    mocks.refreshCandidates.mockImplementationOnce(() => new Promise(() => {}));
    const running = main();
    await vi.advanceTimersByTimeAsync(0);
    fs.mkdirSync(mocks.config!.stateDir);
    fs.writeFileSync(path.join(mocks.config!.stateDir, "STOP"), "test-only STOP");
    await vi.advanceTimersByTimeAsync(100);
    await running;
    expect(mocks.refreshCandidates.mock.calls[0]![0].signal.aborted).toBe(true);
    expect(mocks.strategyStop).toHaveBeenCalledOnce();
    expect(mocks.gatewayConstructor).not.toHaveBeenCalled();
    expect(mocks.engineConstructor).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    expectNoTradingOrTransport();
  });
  it("STOP appearing during initial snapshot prevents gateway creation", async () => {
    const snapshot = deferred<undefined>();
    mocks.refreshSnapshot.mockImplementationOnce(() => snapshot.promise);
    const running = main();
    await vi.advanceTimersByTimeAsync(0);
    fs.writeFileSync(mocks.config!.killSwitchFile, "test-only STOP");
    snapshot.resolve(undefined);
    await running;
    expect(mocks.gatewayConstructor).not.toHaveBeenCalled();
    expect(mocks.engineConstructor).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    expectNoTradingOrTransport();
  });
  it.each(["candidate-api-query", "candidate-api-data", "candidate-timeout-invalid"])(
    "fails immediately without retry or gateway for %s",
    async (reason) => {
      mocks.refreshCandidates.mockRejectedValueOnce(new Error(reason));
      await main();
      await vi.advanceTimersByTimeAsync(60000);
      expect(process.exitCode).toBe(1);
      expect(mocks.refreshCandidates).toHaveBeenCalledOnce();
      expect(mocks.gatewayConstructor).not.toHaveBeenCalled();
      expect(mocks.engineConstructor).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
      expectNoTradingOrTransport();
    },
  );
});

describe("optional snapshot-only RPC startup", () => {
  it("defaults to one client without adding any secondary chain request", async () => {
    const primary = {};
    mocks.client.mockReturnValueOnce(primary);
    const running = main();
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.client).toHaveBeenCalledOnce();
    expect(mocks.strategyConstructor).toHaveBeenCalledWith(mocks.config, primary, primary);
    requestMockedStop();
    await running;
    expectNoTradingOrTransport();
  });
  it("checks secondary chain identity before constructing the strategy or gateway", async () => {
    mocks.config!.snapshotRpcUrl = "https://secondary.invalid";
    const primary = {},
      secondary = { getChainId: vi.fn(async () => 8453) };
    mocks.client.mockReturnValueOnce(primary).mockReturnValueOnce(secondary);
    const running = main();
    await vi.advanceTimersByTimeAsync(0);
    expect(secondary.getChainId).toHaveBeenCalledOnce();
    expect(mocks.client).toHaveBeenNthCalledWith(2, {
      ...mocks.config,
      rpcUrl: "https://secondary.invalid",
    });
    expect(mocks.strategyConstructor).toHaveBeenCalledWith(mocks.config, primary, secondary);
    expect(mocks.gatewayStart).toHaveBeenCalledOnce();
    requestMockedStop();
    await running;
    expectNoTradingOrTransport();
  });
  it.each([1, 84532])(
    "rejects secondary chain %s before candidate loading, gateway or key use",
    async (chainId) => {
      mocks.config!.snapshotRpcUrl = "https://secondary.invalid";
      mocks.client
        .mockReturnValueOnce({})
        .mockReturnValueOnce({ getChainId: vi.fn(async () => chainId) });
      await main();
      expect(process.exitCode).toBe(1);
      expect(mocks.strategyConstructor).not.toHaveBeenCalled();
      expect(mocks.refreshCandidates).not.toHaveBeenCalled();
      expect(mocks.gatewayConstructor).not.toHaveBeenCalled();
      expectNoTradingOrTransport();
    },
  );
  it("STOP cancels a hanging secondary startup check without gateway creation", async () => {
    mocks.config!.snapshotRpcUrl = "https://secondary.invalid";
    const secondary = { getChainId: vi.fn(() => new Promise<number>(() => {})) };
    mocks.client.mockReturnValueOnce({}).mockReturnValueOnce(secondary);
    const running = main();
    await vi.advanceTimersByTimeAsync(0);
    expect(secondary.getChainId).toHaveBeenCalledOnce();
    requestMockedStop();
    await running;
    expect(mocks.strategyConstructor).not.toHaveBeenCalled();
    expect(mocks.gatewayConstructor).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    expectNoTradingOrTransport();
  });
});
