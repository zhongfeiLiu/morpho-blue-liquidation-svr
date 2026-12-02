import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { svrConfig } from "@morpho-blue-liquidation-bot/config/svrAtlas";
import { zeroHash } from "viem";
import { afterEach, describe, expect, it, vi } from "vitest";

import { SvrEngine, type EngineDeps } from "../../src/svr/engine.js";
import { RiskJournal } from "../../src/svr/safety.js";

import { cfg, frame, prepared } from "./svrFixtures.js";
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  vi.useRealTimers();
});
function setup() {
  const c = cfg("live");
  c.executionProfile = "bounded-fast";
  c.maxConcurrentAuctions = 0;
  c.trial = {
    id: "fast-test",
    totalRiskWei: 10n ** 16n,
    allowGasLoss: true,
    maxAttempts: 0,
  };
  const d: EngineDeps = {
    prepare: vi.fn(async () => ({ ...prepared(), canonicalHash: zeroHash })),
    head: vi.fn(async () => ({
      number: 105n,
      hash: zeroHash,
      parentHash: zeroHash,
      timestamp: BigInt(Math.floor(Date.now() / 1000)),
    })),
    verify: vi.fn(async () => {}),
    verifyAndBond: vi.fn(async () => 10n ** 18n),
    bonded: vi.fn(async () => 10n ** 18n),
    authorized: vi.fn(async () => {}),
    reserve: vi.fn(),
    sign: vi.fn(async () => "0x1234" as const),
    submit: vi.fn(async () => ({ accepted: true })),
    ready: () => true,
    log: vi.fn(),
  };
  return { c, d };
}
describe("SVR bounded-fast engine", () => {
  it("preserves unlimited preparation in a bounded trial without silently enabling live", () => {
    const c = svrConfig({
      SVR_EXECUTION_PROFILE: "bounded-fast",
      SVR_MAX_CONCURRENT: "0",
      SVR_TRIAL_ID: "test",
      SVR_TRIAL_TOTAL_RISK_ETH: "0.0163",
      SVR_TRIAL_ALLOW_GAS_LOSS: "true",
      SVR_TRIAL_MAX_ATTEMPTS: "0",
    });
    expect(c.maxConcurrentAuctions).toBe(0);
    expect(c.mode).toBe("observe");
    expect(c.maxAuctionAgeMs).toBe(1800);
    expect(() => svrConfig({ SVR_EXECUTION_PROFILE: "bounded-fast" })).toThrow("gas loss accepted");
  });
  it("uses one head and bonded read, no remote re-hashing, reserves before signing", async () => {
    const { c, d } = setup();
    await new SvrEngine(c, d).handle(frame());
    expect(d.submit).toHaveBeenCalledOnce();
    expect(d.head).toHaveBeenCalledOnce();
    expect(d.bonded).toHaveBeenCalledOnce();
    expect(d.verify).not.toHaveBeenCalled();
    expect(d.verifyAndBond).not.toHaveBeenCalled();
    expect(vi.mocked(d.reserve).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(d.sign!).mock.invocationCallOrder[0]!,
    );
  });
  it("does not equate an HTTP round trip spanning several blocks to a reorg", async () => {
    const { c, d } = setup();
    await new SvrEngine(c, d).handle(frame());
    expect(d.sign).toHaveBeenCalledOnce();
    d.prepare = vi.fn(async () => prepared());
    await new SvrEngine(c, d).handle(frame("no-witness"));
    expect(d.sign).toHaveBeenCalledOnce();
  });
  it("accepts gas loss but not a missing immutable floor or an oversized bid", async () => {
    const { c, d } = setup();
    d.prepare = vi.fn(async () => ({
      ...prepared(),
      canonicalHash: zeroHash,
      gasReserve: 900000000000000n,
      expectedNative: 250000000000000n,
      minNet: -750000000000000n,
    }));
    await new SvrEngine(c, d).handle(frame());
    expect(d.submit).toHaveBeenCalledOnce();
    d.prepare = vi.fn(async () => ({
      ...prepared(),
      canonicalHash: zeroHash,
      expectedNative: 1n,
    }));
    await new SvrEngine(c, d).handle(frame("no-profit"));
    expect(d.submit).toHaveBeenCalledOnce();
  });
  it("parallel independent auctions submit even while the first is awaiting settlement", async () => {
    const { c, d } = setup();
    let finish!: () => void;
    d.onAttemptFinished = vi.fn(
      () =>
        new Promise<void>((r) => {
          finish = r;
        }),
    );
    const e = new SvrEngine(c, d),
      a = e.handle(frame("a"));
    await vi.waitFor(() => {
      expect(d.submit).toHaveBeenCalledOnce();
    });
    const finishA = finish;
    const b = e.handle(frame("b"));
    await vi.waitFor(() => {
      expect(d.submit).toHaveBeenCalledTimes(2);
    });
    await e.handle(frame("a"));
    expect(d.submit).toHaveBeenCalledTimes(2);
    finishA();
    finish();
    await Promise.all([a, b]);
  });
  it("atomic journal reservations stop concurrent overspend across restarts", async () => {
    const { c, d } = setup();
    const risk = prepared().bid + prepared().gasReserve;
    c.trial!.totalRiskWei = risk;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-risk-"));
    dirs.push(dir);
    const file = path.join(dir, "risk.jsonl"),
      j = new RiskJournal(file, c.dailyRiskWei, c.riskDayTimeZone, c.maxAuctionRiskWei, c.trial);
    d.reserve = (id, amount, gas, bond) => {
      j.reserve(id, amount, gas, bond);
    };
    const e = new SvrEngine(c, d);
    await Promise.all([e.handle(frame("a")), e.handle(frame("b"))]);
    expect(d.sign).toHaveBeenCalledOnce();
    expect(d.submit).toHaveBeenCalledOnce();
    const reopened = new RiskJournal(
      file,
      c.dailyRiskWei,
      c.riskDayTimeZone,
      c.maxAuctionRiskWei,
      c.trial,
    );
    expect(reopened.remainingTrialRisk()).toBe(0n);
  });
  it("does not submit when signing crosses the actual local submission deadline", async () => {
    vi.useFakeTimers();
    const { c, d } = setup();
    d.sign = vi.fn(async () => {
      vi.setSystemTime(Date.now() + 2000);
      return "0x1234" as const;
    });
    await new SvrEngine(c, d).handle(frame());
    expect(d.reserve).toHaveBeenCalledOnce();
    expect(d.submit).not.toHaveBeenCalled();
  });
  it("does not reserve on cancellation or failed bonded reads", async () => {
    const { c, d } = setup();
    d.bonded = vi.fn(async () => {
      throw new Error("rpc-down");
    });
    await new SvrEngine(c, d).handle(frame());
    expect(d.sign).not.toHaveBeenCalled();
    expect(d.reserve).not.toHaveBeenCalled();
  });
});
