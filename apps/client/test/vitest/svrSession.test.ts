import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { zeroHash } from "viem";
import { describe, expect, it, vi } from "vitest";

import { SvrEngine, type EngineDeps } from "../../src/svr/engine.js";
import { RiskJournal } from "../../src/svr/safety.js";

import { cfg, frame, prepared } from "./svrFixtures.js";

describe("continuous session with a fixed wallet-sized budget", () => {
  it("submits multiple attempts, then stops at the durable total cap, not after one", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "svr-session-"));
    try {
      const risk = prepared().bid + prepared().gasReserve;
      const c = {
        ...cfg("live"),
        maxConcurrentAuctions: 1,
        trial: {
          id: "wallet-session",
          totalRiskWei: 2n * risk,
          maxAttempts: 0,
          allowGasLoss: true,
        },
      };
      const journal = new RiskJournal(
        path.join(dir, "risk"),
        10n ** 18n,
        "Asia/Singapore",
        c.maxAuctionRiskWei,
        c.trial,
      );
      const d: EngineDeps = {
        prepare: vi.fn(async () => prepared()),
        head: vi.fn(async () => ({
          number: 100n,
          hash: zeroHash,
          parentHash: zeroHash,
          timestamp: BigInt(Math.floor(Date.now() / 1000)),
        })),
        verify: vi.fn(async () => {}),
        bonded: vi.fn(async () => 10n ** 18n),
        reserve: (...args) => {
          journal.reserve(...args);
        },
        authorized: vi.fn(async () => {}),
        sign: vi.fn(async () => "0x1234" as const),
        submit: vi.fn(async () => null),
        ready: () => true,
        log: vi.fn(),
        remainingRisk: () => journal.remainingTrialRisk(),
        onAttemptFinished: vi.fn(async () => {}),
      };
      const e = new SvrEngine(c, d);
      await e.handle(frame("a"));
      expect(journal.remainingTrialRisk()).toBe(risk);
      await e.handle(frame("b"));
      expect(journal.remainingTrialRisk()).toBe(0n);
      await e.handle(frame("c"));
      expect(d.submit).toHaveBeenCalledTimes(2);
      expect(d.onAttemptFinished).toHaveBeenCalledTimes(2);
      const restarted = new RiskJournal(
        path.join(dir, "risk"),
        10n ** 18n,
        "Asia/Singapore",
        c.maxAuctionRiskWei,
        c.trial,
      );
      expect(restarted.remainingTrialRisk()).toBe(0n);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  it("holds the execution slot until read-only reconciliation finishes", async () => {
    let release!: () => void;
    const d: EngineDeps = {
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
      onAttemptFinished: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            release = resolve;
          }),
      ),
    };
    const e = new SvrEngine(
      {
        ...cfg("live"),
        maxConcurrentAuctions: 1,
        trial: { id: "session", totalRiskWei: 10n ** 15n, maxAttempts: 0 },
      },
      d,
    );
    const first = e.handle(frame("a"));
    for (let i = 0; i < 20 && !release; i++) await Promise.resolve();
    expect(release).toBeDefined();
    await e.handle(frame("b"));
    expect(d.submit).toHaveBeenCalledOnce();
    release();
    await first;
    d.onAttemptFinished = vi.fn();
    await e.handle(frame("c"));
    expect(d.submit).toHaveBeenCalledTimes(2);
  });
});
