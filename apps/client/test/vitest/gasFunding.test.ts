import { afterEach, describe, expect, it, vi } from "vitest";

import { getHealthServer, resetHealthProbe, setHealthProbe } from "../../src/health.js";
import { GasFundingGuard } from "../../src/utils/gasFunding.js";

afterEach(() => {
  vi.useRealTimers();
  resetHealthProbe();
});

describe("gas funding gate", () => {
  it("requires a successful read, distinguishes the initial positive-balance probe", async () => {
    const gate = new GasFundingGuard(async () => 1n);
    expect(gate.snapshot()).toMatchObject({
      ready: false,
      state: "unknown",
      feeRequirementKnown: false,
    });
    expect(await gate.check()).toMatchObject({
      ready: false,
      state: "unknown",
      balanceWei: "1",
      feeRequirementKnown: false,
    });
    expect(await gate.check(2n)).toMatchObject({
      ready: false,
      state: "insufficient",
      requiredWei: "2",
      feeRequirementKnown: true,
    });
  });

  it("reproduces the real insufficient-funds amounts and only recovers on a funded read", async () => {
    const read = vi.fn().mockResolvedValue(4696429794498n);
    const gate = new GasFundingGuard(read);
    expect(await gate.check(16470423000000n)).toMatchObject({
      ready: false,
      state: "insufficient",
    });
    // Background checks retain the latest transaction's fee requirement.
    expect(await gate.check()).toMatchObject({ ready: false, requiredWei: "16470423000000" });
    read.mockResolvedValue(16470423000000n);
    expect(await gate.check()).toMatchObject({ ready: true, state: "sufficient" });
  });

  it("fails closed on errors, invalid responses and zero balances; does not expose RPC errors", async () => {
    const read = vi
      .fn()
      .mockRejectedValueOnce(new Error("secret-provider-url"))
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(-1n)
      .mockResolvedValueOnce(0n);
    const gate = new GasFundingGuard(read);
    for (let i = 0; i < 3; i++) {
      const result = await gate.check(10n);
      expect(result).toMatchObject({ ready: false, state: "unknown" });
      expect(JSON.stringify(result)).not.toContain("secret-provider-url");
    }
    expect(await gate.check()).toMatchObject({ ready: false, state: "insufficient" });
  });

  it("does not blank a valid fast-path balance while a background refresh is pending", async () => {
    let resolve!: (balance: bigint) => void;
    const read = vi
      .fn()
      .mockResolvedValueOnce(100n)
      .mockImplementationOnce(
        () =>
          new Promise<bigint>((r) => {
            resolve = r;
          }),
      );
    const gate = new GasFundingGuard(read);
    await gate.check(50n);
    const refresh = gate.check(undefined, true);
    expect(gate.snapshot()).toMatchObject({ ready: true, balanceWei: "100" });
    expect(gate.cachedCheck(60n)).toMatchObject({ ready: true, requiredWei: "60" });
    resolve(100n);
    await refresh;
    expect(gate.snapshot()).toMatchObject({ ready: true, requiredWei: "60" });
  });

  it("still invalidates cached readiness when the background balance refresh fails", async () => {
    let reject!: (reason: Error) => void;
    const read = vi
      .fn()
      .mockResolvedValueOnce(100n)
      .mockImplementationOnce(
        () =>
          new Promise<bigint>((_, r) => {
            reject = r;
          }),
      );
    const gate = new GasFundingGuard(read);
    await gate.check(50n);
    const refresh = gate.check(undefined, true);
    expect(gate.snapshot().ready).toBe(true);
    reject(new Error("balance unavailable"));
    await refresh;
    expect(gate.snapshot()).toMatchObject({ ready: false, state: "unknown" });
    expect(gate.cachedCheck(50n).ready).toBe(false);
  });

  it("never preserves readiness across an explicit new transaction balance check", async () => {
    let resolve!: (balance: bigint) => void;
    const read = vi
      .fn()
      .mockResolvedValueOnce(100n)
      .mockImplementationOnce(
        () =>
          new Promise<bigint>((r) => {
            resolve = r;
          }),
      );
    const gate = new GasFundingGuard(read);
    await gate.check(50n);
    const refresh = gate.check(150n, true);
    expect(gate.snapshot().ready).toBe(false);
    resolve(100n);
    await refresh;
    expect(gate.snapshot()).toMatchObject({ ready: false, state: "insufficient" });
  });

  it("expires observations and rejects backwards clocks", async () => {
    let now = 1000;
    const gate = new GasFundingGuard(
      async () => 100n,
      () => now,
      100,
      10,
    );
    await gate.check(50n);
    now = 1011;
    expect(gate.snapshot()).toMatchObject({ ready: false, state: "stale" });
    now = 999;
    expect(gate.snapshot()).toMatchObject({ ready: false, state: "stale" });
  });

  it("cannot turn a timeout into ready via a late balance result", async () => {
    vi.useFakeTimers();
    let resolve!: (value: bigint) => void;
    const gate = new GasFundingGuard(
      () =>
        new Promise<bigint>((r) => {
          resolve = r;
        }),
      Date.now,
      10,
    );
    const result = gate.check(10n);
    await vi.advanceTimersByTimeAsync(11);
    expect(await result).toMatchObject({ ready: false, state: "unknown" });
    resolve(100n);
    await Promise.resolve();
    expect(gate.snapshot().ready).toBe(false);
  });

  it("a late warmup cannot overwrite a newer insufficient per-transaction result", async () => {
    let resolve!: (value: bigint) => void;
    const read = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<bigint>((r) => {
            resolve = r;
          }),
      )
      .mockResolvedValue(5n);
    const gate = new GasFundingGuard(read);
    const warmup = gate.check();
    await gate.check(10n);
    resolve(100n);
    await warmup;
    expect(gate.snapshot()).toMatchObject({
      ready: false,
      state: "insufficient",
      requiredWei: "10",
    });
  });

  it("supersedes an older transaction check when a later background read sees insufficient funds", async () => {
    let resolve!: (value: bigint) => void;
    const read = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<bigint>((r) => {
            resolve = r;
          }),
      )
      .mockResolvedValue(5n);
    const gate = new GasFundingGuard(read);
    const attempt = gate.check(10n);
    expect((await gate.check()).ready).toBe(false);
    resolve(100n);
    expect(await attempt).toMatchObject({ ready: false, state: "superseded" });
    expect(gate.snapshot()).toMatchObject({ ready: false, balanceWei: "5" });
  });

  it("withdrawn funds and increasing fee requirements invalidate earlier success", async () => {
    const read = vi
      .fn()
      .mockResolvedValueOnce(100n)
      .mockResolvedValueOnce(100n)
      .mockResolvedValueOnce(0n);
    const gate = new GasFundingGuard(read);
    expect((await gate.check(50n)).ready).toBe(true);
    expect((await gate.check(200n)).ready).toBe(false);
    expect((await gate.check(50n)).ready).toBe(false);
  });

  it("health/ready is 503 for insufficient funding, while liveness stays 200", async () => {
    const gate = new GasFundingGuard(async () => 5n);
    await gate.check(10n);
    setHealthProbe(() => ({
      ready: gate.snapshot().ready,
      mode: "flashblocks",
      details: { gasFunding: gate.snapshot() },
    }));
    const server = getHealthServer(0, "127.0.0.1");
    const response = await server.inject({ method: "GET", url: "/health/ready" });
    expect(response.statusCode).toBe(503);
    expect(response.json().gasFunding.state).toBe("insufficient");
    expect((await server.inject({ method: "GET", url: "/health/live" })).statusCode).toBe(200);
    await server.stop();
  });
});

describe("cached funding observation", () => {
  it("updates health and future refresh requirements without a per-attempt RPC", async () => {
    const read = vi.fn(async () => 100n);
    const gate = new GasFundingGuard(read);
    await gate.check();
    read.mockClear();
    expect(gate.cachedCheck(50n)).toMatchObject({
      ready: true,
      requiredWei: "50",
    });
    expect(gate.snapshot()).toMatchObject({
      ready: true,
      feeRequirementKnown: true,
    });
    expect(read).not.toHaveBeenCalled();
    expect(gate.cachedCheck(101n)).toMatchObject({
      ready: false,
      state: "insufficient",
    });
    expect(await gate.check()).toMatchObject({
      ready: false,
      requiredWei: "101",
    });
  });
  it("does not extend observation time when reusing it, or ignore a shorter custom TTL", async () => {
    let now = 1000;
    const gate = new GasFundingGuard(
      async () => 100n,
      () => now,
      100,
      10,
    );
    await gate.check(1n);
    now = 1005;
    expect(gate.cachedCheck(5n).checkedAt).toBe(1000);
    now = 1011;
    expect(gate.cachedCheck(5n).ready).toBe(false);
  });
});
