import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { svrConfig } from "@morpho-blue-liquidation-bot/config/svrAtlas";
import { zeroHash } from "viem";
import { afterEach, describe, expect, it, vi } from "vitest";

import { SvrEngine, type EngineDeps } from "../../src/svr/engine.js";
import { RiskJournal, configFingerprint } from "../../src/svr/safety.js";

import { cfg, frame, prepared } from "./svrFixtures.js";
const dirs: string[] = [];
function file() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "svr-trial-"));
  dirs.push(dir);
  return path.join(dir, "risk.jsonl");
}
afterEach(() => {
  dirs.splice(0).forEach((d) => {
    fs.rmSync(d, { recursive: true, force: true });
  });
  vi.restoreAllMocks();
});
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
    sign: vi.fn(async () => "0x1234" as const),
    submit: vi.fn(async () => null),
    ready: () => true,
    log: vi.fn(),
    onAttemptFinished: vi.fn(),
  };
}
describe("one-attempt SVR trial", () => {
  it("requires explicit trial identity and budget, including for gas-loss mode", () => {
    for (const env of [
      { SVR_TRIAL_ID: "trial" },
      { SVR_TRIAL_TOTAL_RISK_ETH: "0.001" },
      { SVR_TRIAL_ALLOW_GAS_LOSS: "true" },
    ])
      expect(() => svrConfig(env)).toThrow("explicit ID and total risk");
    expect(() => svrConfig({ SVR_TRIAL_ID: "trial", SVR_TRIAL_TOTAL_RISK_ETH: "0" })).toThrow(
      "positive",
    );
  });
  it("clamps per-auction cap without overriding explicit concurrency or authorizing live", () => {
    const c = svrConfig({
      SVR_TRIAL_ID: "trial",
      SVR_TRIAL_TOTAL_RISK_ETH: "0.0005",
      SVR_TRIAL_ALLOW_GAS_LOSS: "true",
    });
    expect(c.mode).toBe("observe");
    expect(c.maxConcurrentAuctions).toBe(2);
    expect(c.maxAuctionRiskWei).toBe(500000000000000n);
    expect(c.trial).toEqual({
      id: "trial",
      totalRiskWei: 500000000000000n,
      allowGasLoss: true,
      maxAttempts: 1,
    });
  });
  it("enables continuous attempts only with an explicit zero attempt limit", () => {
    const c = svrConfig({
      SVR_TRIAL_ID: "continuous",
      SVR_TRIAL_TOTAL_RISK_ETH: "0.021384936124071829",
      SVR_TRIAL_MAX_ATTEMPTS: "0",
    });
    expect(c.trial?.maxAttempts).toBe(0);
    expect(c.trial?.totalRiskWei).toBe(21384936124071829n);
    expect(c.maxConcurrentAuctions).toBe(2);
    expect(c.mode).toBe("observe");
  });
  it("binds trial identity, budget and gas-loss policy to acceptance", () => {
    const c = cfg();
    const base = configFingerprint(c);
    const trial = { id: "trial", totalRiskWei: 100n, allowGasLoss: false };
    expect(configFingerprint({ ...c, trial })).not.toBe(base);
    expect(configFingerprint({ ...c, trial })).not.toBe(
      configFingerprint({ ...c, trial: { ...trial, allowGasLoss: true } }),
    );
  });
  it("consumes one attempt durably across restarts and midnight", () => {
    const f = file(),
      trial = { id: "trial", totalRiskWei: 100n };
    new RiskJournal(f, 1000n, "Asia/Singapore", 100n, trial).reserve(
      "a",
      50n,
      10n,
      100n,
      Date.parse("2026-10-01T15:59:59Z"),
    );
    expect(() => {
      new RiskJournal(f, 1000n, "Asia/Singapore", 100n, trial).reserve(
        "b",
        1n,
        1n,
        100n,
        Date.parse("2026-10-02T16:00:01Z"),
      );
    }).toThrow("trial-attempt-already-reserved");
    expect(JSON.parse(fs.readFileSync(f, "utf8")).trialId).toBe("trial");
  });
  it("trial budget rejects excess before writing reservation", () => {
    const f = file();
    const journal = new RiskJournal(f, 1000n, "UTC", 100n, { id: "trial", totalRiskWei: 50n });
    expect(() => {
      journal.reserve("a", 51n, 1n, 100n);
    }).toThrow("trial-risk-budget");
    expect(fs.existsSync(f)).toBe(false);
    journal.reserve("b", 50n, 1n, 100n);
  });
  it("does not abort its own reserved attempt, but signs no second auction", async () => {
    const c = { ...cfg("live"), trial: { id: "trial", totalRiskWei: 10n ** 15n } },
      d = deps(),
      e = new SvrEngine(c, d);
    await e.handle(frame("a"));
    await e.handle(frame("b"));
    expect(d.submit).toHaveBeenCalledOnce();
    expect(d.sign).toHaveBeenCalledOnce();
    expect(d.onAttemptFinished).toHaveBeenCalledOnce();
    expect(d.onAttemptFinished).toHaveBeenCalledWith(
      expect.objectContaining({ auctionId: "a", fromBlock: 100n }),
    );
  });
  it.each(["sign", "submit"] as const)("does not retry after ambiguous %s failure", async (key) => {
    const c = { ...cfg("live"), trial: { id: "trial", totalRiskWei: 10n ** 15n } },
      d = deps();
    d[key] = vi.fn(async () => {
      throw new Error("unknown");
    });
    const e = new SvrEngine(c, d);
    await e.handle(frame("a"));
    await e.handle(frame("b"));
    expect(d.reserve).toHaveBeenCalledOnce();
    expect(d.onAttemptFinished).toHaveBeenCalledOnce();
  });
  it("does not consume the one attempt for a rejected candidate", async () => {
    const d = deps();
    d.prepare = vi.fn().mockResolvedValueOnce(undefined).mockResolvedValueOnce(prepared());
    const e = new SvrEngine(
      { ...cfg("live"), trial: { id: "trial", totalRiskWei: 10n ** 15n } },
      d,
    );
    await e.handle(frame("a"));
    await e.handle(frame("b"));
    expect(d.submit).toHaveBeenCalledOnce();
  });
  it("concurrent handlers cannot both reserve even with programmatic config concurrency=2", async () => {
    const d = deps(),
      e = new SvrEngine({ ...cfg("live"), trial: { id: "trial", totalRiskWei: 10n ** 15n } }, d);
    await Promise.all([e.handle(frame("a")), e.handle(frame("b"))]);
    expect(d.reserve).toHaveBeenCalledOnce();
    expect(d.submit).toHaveBeenCalledOnce();
  });
  it("explicit trial gas loss permits loss only after gas, never spending inventory for bid", async () => {
    const c = {
        ...cfg("live"),
        trial: { id: "trial", totalRiskWei: 10n ** 15n, allowGasLoss: true },
      },
      d = deps();
    d.prepare = vi.fn(async () => ({
      ...prepared(),
      expectedNative: prepared().bid + c.minNetProfitWei,
    }));
    await new SvrEngine(c, d).handle(frame());
    expect(d.submit).toHaveBeenCalledOnce();
    const bad = deps();
    bad.prepare = vi.fn(async () => ({ ...prepared(), expectedNative: prepared().bid - 1n }));
    await new SvrEngine(c, bad).handle(frame());
    expect(bad.sign).not.toHaveBeenCalled();
    const strict = deps();
    strict.prepare = d.prepare;
    await new SvrEngine({ ...c, trial: { ...c.trial, allowGasLoss: false } }, strict).handle(
      frame(),
    );
    expect(strict.sign).not.toHaveBeenCalled();
  });
});

describe("continuous budget-bound SVR attempts", () => {
  it("continues across auctions until the durable session risk is exactly exhausted", async () => {
    const risk = prepared().bid + prepared().gasReserve;
    const c = {
      ...cfg("live"),
      maxConcurrentAuctions: 1,
      trial: { id: "continuous", totalRiskWei: risk * 2n, maxAttempts: 0 },
    };
    const journal = new RiskJournal(
      file(),
      c.dailyRiskWei,
      c.riskDayTimeZone,
      c.maxAuctionRiskWei,
      c.trial,
    );
    const d = deps();
    d.reserve = vi.fn((id, amount, gas, bonded) => {
      journal.reserve(id, amount, gas, bonded);
    });
    d.remainingRisk = () => journal.remainingTrialRisk();
    const e = new SvrEngine(c, d);
    await e.handle(frame("a"));
    expect(journal.remainingTrialRisk()).toBe(risk);
    await e.handle(frame("b"));
    expect(journal.remainingTrialRisk()).toBe(0n);
    await e.handle(frame("c"));
    expect(d.reserve).toHaveBeenCalledTimes(2);
    expect(d.submit).toHaveBeenCalledTimes(2);
    expect(d.onAttemptFinished).toHaveBeenCalledTimes(2);
  });
  it("keeps the attempt active during reconciliation, then permits the next auction", async () => {
    const c = {
      ...cfg("live"),
      maxConcurrentAuctions: 1,
      trial: { id: "continuous", totalRiskWei: 10n ** 15n, maxAttempts: 0 },
    };
    const d = deps();
    let finish = () => {};
    let entered = () => {};
    const reconciling = new Promise<void>((resolve) => {
      entered = resolve;
    });
    d.onAttemptFinished = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            finish = resolve;
            entered();
          }),
      )
      .mockResolvedValue(undefined);
    const e = new SvrEngine(c, d);
    const pending = e.handle(frame("a"));
    await reconciling;
    await e.handle(frame("b"));
    expect(d.submit).toHaveBeenCalledOnce();
    expect(d.log).toHaveBeenCalledWith("capacity-skip", { id: "b" });
    finish();
    await pending;
    await e.handle(frame("c"));
    expect(d.submit).toHaveBeenCalledTimes(2);
  });
  it("does not retry an uncertain auction, but may attempt a distinct auction within budget", async () => {
    const c = {
      ...cfg("live"),
      maxConcurrentAuctions: 1,
      trial: { id: "continuous", totalRiskWei: 10n ** 15n, maxAttempts: 0 },
    };
    const d = deps();
    d.submit = vi.fn().mockRejectedValueOnce(new Error("ACK unknown")).mockResolvedValue(null);
    const e = new SvrEngine(c, d);
    await e.handle(frame("a"));
    await e.handle(frame("a"));
    await e.handle(frame("b"));
    expect(d.reserve).toHaveBeenCalledTimes(2);
    expect(d.sign).toHaveBeenCalledTimes(2);
    expect(d.submit).toHaveBeenCalledTimes(2);
  });
});

describe("durable cumulative SVR session risk ledger", () => {
  const beforeMidnight = Date.parse("2026-10-20T15:59:59Z");
  const afterMidnight = Date.parse("2026-10-20T16:00:01Z");
  it("allows multiple attempts with maxAttempts=0 but never resets session budget", () => {
    const f = file();
    const trial = { id: "continuous", totalRiskWei: 100n, maxAttempts: 0 };
    const first = new RiskJournal(f, 1000n, "Asia/Singapore", 100n, trial);
    expect(first.remainingTrialRisk(beforeMidnight)).toBe(100n);
    first.reserve("a", 40n, 10n, 1000n, beforeMidnight);
    expect(first.remainingTrialRisk(beforeMidnight)).toBe(60n);
    const restarted = new RiskJournal(f, 1000n, "Asia/Singapore", 100n, trial);
    expect(restarted.remainingTrialRisk(afterMidnight)).toBe(60n);
    restarted.reserve("b", 50n, 10n, 1000n, afterMidnight);
    expect(restarted.remainingTrialRisk(afterMidnight)).toBe(10n);
    restarted.reserve("c", 10n, 1n, 1000n, afterMidnight);
    expect(restarted.remainingTrialRisk(afterMidnight)).toBe(0n);
    expect(() => {
      restarted.reserve("d", 1n, 1n, 1000n, afterMidnight);
    }).toThrow("trial-risk-budget-exhausted");
    expect(fs.readFileSync(f, "utf8").trim().split("\n")).toHaveLength(3);
  });
  it("rejects cumulative excess without modifying the journal", () => {
    const f = file();
    const trial = { id: "continuous", totalRiskWei: 100n, maxAttempts: 0 };
    const j = new RiskJournal(f, 1000n, "UTC", 100n, trial);
    j.reserve("a", 60n, 1n, 1000n);
    const before = fs.readFileSync(f, "utf8");
    expect(() => {
      j.reserve("b", 41n, 1n, 1000n);
    }).toThrow("trial-risk-budget-exhausted");
    expect(j.remainingTrialRisk()).toBe(40n);
    expect(fs.readFileSync(f, "utf8")).toBe(before);
  });
  it("enforces a positive attempt count even while risk budget remains", () => {
    const f = file();
    const trial = { id: "two-attempts", totalRiskWei: 100n, maxAttempts: 2 };
    const j = new RiskJournal(f, 1000n, "UTC", 100n, trial);
    j.reserve("a", 10n, 1n, 1000n, beforeMidnight);
    expect(j.remainingTrialRisk(beforeMidnight)).toBe(90n);
    j.reserve("b", 10n, 1n, 1000n, afterMidnight);
    const restarted = new RiskJournal(f, 1000n, "UTC", 100n, trial);
    expect(restarted.remainingTrialRisk(afterMidnight)).toBe(0n);
    expect(() => {
      restarted.reserve("c", 1n, 1n, 1000n, afterMidnight);
    }).toThrow("trial-attempt-already-reserved");
  });
  it("defaults to a single durable attempt when maxAttempts is absent", () => {
    const j = new RiskJournal(file(), 1000n, "UTC", 100n, {
      id: "legacy-trial",
      totalRiskWei: 100n,
    });
    expect(j.remainingTrialRisk()).toBe(100n);
    j.reserve("a", 1n, 1n, 1000n);
    expect(j.remainingTrialRisk()).toBe(0n);
  });
  it("counts only matching session rows for the total budget, not for daily/bond guards", () => {
    const f = file();
    const older = new RiskJournal(f, 1000n, "UTC", 100n, {
      id: "older",
      totalRiskWei: 100n,
      maxAttempts: 0,
    });
    older.reserve("a", 60n, 10n, 1000n);
    const current = new RiskJournal(f, 100n, "UTC", 100n, {
      id: "current",
      totalRiskWei: 100n,
      maxAttempts: 0,
    });
    expect(current.remainingTrialRisk()).toBe(100n);
    expect(() => {
      current.reserve("b", 41n, 1n, 1000n);
    }).toThrow("daily-risk-budget");
    expect(() => {
      current.reserve("c", 20n, 10n, 19n);
    }).toThrow("bonded-gas");
    current.reserve("d", 40n, 10n, 20n);
    expect(current.remainingTrialRisk()).toBe(60n);
  });
  it("does not recycle a duplicate auction just because repeated attempts are enabled", () => {
    const j = new RiskJournal(file(), 1000n, "UTC", 100n, {
      id: "continuous",
      totalRiskWei: 100n,
      maxAttempts: 0,
    });
    j.reserve("a", 20n, 1n, 1000n);
    expect(() => {
      j.reserve("a", 20n, 1n, 1000n);
    }).toThrow("auction-already-reserved");
    expect(j.remainingTrialRisk()).toBe(80n);
  });
  it("fails closed on every malformed row, including a different session", () => {
    const f = file();
    const j = new RiskJournal(f, 1000n, "UTC", 100n, {
      id: "continuous",
      totalRiskWei: 100n,
      maxAttempts: 0,
    });
    j.reserve("a", 20n, 1n, 1000n);
    fs.appendFileSync(f, '{"trialId":"unrelated","amount":"1"}\n');
    expect(() => j.remainingTrialRisk()).toThrow();
    expect(() => {
      j.reserve("b", 20n, 1n, 1000n);
    }).toThrow();
  });
  it("validates recorded times and clamps remaining risk if the configured total shrinks", () => {
    const f = file();
    const j = new RiskJournal(f, 1000n, "UTC", 100n, {
      id: "continuous",
      totalRiskWei: 100n,
      maxAttempts: 0,
    });
    j.reserve("a", 60n, 1n, 1000n, afterMidnight);
    expect(() => j.remainingTrialRisk(beforeMidnight)).toThrow("invalid-risk-journal-time");
    const lower = new RiskJournal(f, 1000n, "UTC", 100n, {
      id: "continuous",
      totalRiskWei: 50n,
      maxAttempts: 0,
    });
    expect(lower.remainingTrialRisk(afterMidnight)).toBe(0n);
    expect(() => {
      lower.reserve("b", 1n, 1n, 1000n, afterMidnight);
    }).toThrow("trial-risk-budget");
  });
  it("returns undefined without a session but still validates the persisted ledger", () => {
    const f = file();
    const j = new RiskJournal(f, 1000n);
    expect(j.remainingTrialRisk()).toBeUndefined();
    fs.writeFileSync(f, "broken\n");
    expect(() => j.remainingTrialRisk()).toThrow();
  });
  it.each([-1, 1.5, NaN, Infinity])("rejects invalid attempt limit %s", (maxAttempts) => {
    expect(
      () =>
        new RiskJournal(file(), 1000n, "UTC", 100n, {
          id: "continuous",
          totalRiskWei: 100n,
          maxAttempts,
        }),
    ).toThrow("invalid-trial-policy");
  });
});
