import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { RiskJournal } from "../../src/svr/safety.js";

describe("read-only risk journal startup diagnosis", () => {
  it("does not create directories or permit reservations", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "svr-readonly-"));
    try {
      const state = path.join(dir, "missing"),
        file = path.join(state, "risk.jsonl");
      const journal = new RiskJournal(
        file,
        1000n,
        "Asia/Singapore",
        500n,
        { id: "same-session", totalRiskWei: 1000n, maxAttempts: 0 },
        true,
      );
      expect(journal.remainingTrialRisk()).toBe(1000n);
      expect(fs.existsSync(state)).toBe(false);
      expect(() => {
        journal.reserve("a", 100n, 10n, 500n);
      }).toThrow("read-only-risk-journal");
      expect(fs.existsSync(state)).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  it("detects consumed risk and invalid history without changing original bytes", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "svr-readonly-"));
    try {
      const file = path.join(dir, "risk.jsonl"),
        trial = { id: "same-session", totalRiskWei: 100n, maxAttempts: 0 };
      new RiskJournal(file, 1000n, "Asia/Singapore", 500n, trial).reserve("a", 100n, 10n, 500n);
      const before = fs.readFileSync(file);
      expect(
        new RiskJournal(file, 1000n, "Asia/Singapore", 500n, trial, true).remainingTrialRisk(),
      ).toBe(0n);
      expect(fs.readFileSync(file)).toEqual(before);
      fs.appendFileSync(file, "broken\n");
      const broken = fs.readFileSync(file);
      expect(() =>
        new RiskJournal(file, 1000n, "Asia/Singapore", 500n, trial, true).remainingTrialRisk(),
      ).toThrow();
      expect(fs.readFileSync(file)).toEqual(broken);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
