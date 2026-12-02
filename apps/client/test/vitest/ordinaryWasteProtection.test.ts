import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runtimeSafetyConfig } from "@morpho-blue-liquidation-bot/config";
import { afterEach, describe, expect, it, vi } from "vitest";

import { LiquidationBot } from "../../src/bot.js";
import { PositionLiquidationCooldownMechanism } from "../../src/utils/cooldownMechanisms.js";
import { PositionFailureBackoff } from "../../src/utils/positionFailureBackoff.js";
const market = `0x${"ab".repeat(32)}` as const;
const borrower = `0x${"cd".repeat(20)}` as const;
const hash = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as const;
const dirs: string[] = [];
function file() {
  const d = mkdtempSync(join(tmpdir(), "ordinary-guard-"));
  dirs.push(d);
  return join(d, "state.json");
}
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
describe("ordinary confirmed-failure backoff", () => {
  it("replaces 30-second repeat losses with 5m, 30m, then 24h delays", () => {
    let now = 1_000_000;
    const g = new PositionFailureBackoff(undefined, () => now);
    for (const [n, delay] of [
      [1, 300_000],
      [2, 1_800_000],
      [3, 86_400_000],
      [4, 86_400_000],
    ]) {
      expect(g.ready(market, borrower)).toBe(true);
      const r = g.failed(market, borrower, hash(n!));
      expect(r.failures).toBe(n);
      expect(r.blockedUntil).toBe(now + delay!);
      now += delay! - 1;
      expect(g.ready(market, borrower)).toBe(false);
      now++;
      expect(g.ready(market, borrower)).toBe(true);
    }
  });
  it("keeps quarantine and streak across restart, address casing, and duplicate callbacks", () => {
    const p = file();
    let now = 1_000_000;
    let g = new PositionFailureBackoff(p, () => now);
    g.failed(market, borrower, hash(1));
    g = new PositionFailureBackoff(p, () => now);
    expect(g.ready(market.toUpperCase(), borrower.toUpperCase())).toBe(false);
    expect(g.failed(market, borrower, hash(1)).failures).toBe(1);
    now += 300_000;
    expect(g.failed(market, borrower, hash(2)).failures).toBe(2);
    expect(JSON.parse(readFileSync(p, "utf8")).records[`${market}:${borrower}`].failures).toBe(2);
  });
  it("success clears only this position; normal cooldown expiry cannot clear failure quarantine", () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    const p = file();
    const c = new PositionLiquidationCooldownMechanism(30, p);
    c.markPositionSubmitted(market, borrower);
    c.markPositionFailed(market, borrower, hash(1));
    vi.advanceTimersByTime(31_000);
    expect(c.isPositionReady(market, borrower)).toBe(false);
    const other = `0x${"ee".repeat(20)}` as const;
    expect(c.isPositionReady(market, other)).toBe(true);
    c.clearPosition(market, borrower);
    expect(c.isPositionReady(market, borrower)).toBe(true);
    expect(new PositionFailureBackoff(p).ready(market, borrower)).toBe(true);
  });
  it("fails closed on corrupt/symlinked state, and disables submissions if persistence fails", () => {
    const p = file();
    writeFileSync(p, "not json");
    expect(() => new PositionFailureBackoff(p)).toThrow(/refusing/);
    const link = p + ".link";
    symlinkSync(p, link);
    expect(() => new PositionFailureBackoff(link)).toThrow(/refusing/);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const g = new PositionFailureBackoff(join(p + ".missing", "state.json"));
    expect(g.failed(market, borrower, hash(1)).storageHealthy).toBe(false);
    expect(g.ready(market, `0x${"ee".repeat(20)}`)).toBe(false);
  });
  it("would limit the observed 290 attempts every 31 seconds to three even without the dust gate", () => {
    let now = 1_000_000;
    const g = new PositionFailureBackoff(undefined, () => now);
    let attempts = 0;
    for (let i = 0; i < 290; i++) {
      if (g.ready(market, borrower)) {
        attempts++;
        g.failed(market, borrower, hash(i));
      }
      now += 31_000;
    }
    expect(attempts).toBe(3);
  });
});
describe("ordinary dust repayment gate", () => {
  function bot() {
    const b = Object.create(LiquidationBot.prototype);
    Object.assign(b, {
      safety: { maxRepayUsd: 2500, minRepayUsd: 1, minNetProfitUsd: 0 },
      pricers: [{}],
      getUsdPrice: vi.fn().mockResolvedValue(1),
      getDecimals: vi.fn().mockResolvedValue(6),
    });
    return b;
  }
  const p = {
    borrowShares: 1_000_000_000n,
    market: {
      params: { loanToken: `0x${"11".repeat(20)}` },
      getLiquidationRepaidShares: (amount: bigint) => amount,
      toBorrowAssets: (shares: bigint) => shares,
    },
  };
  it.each([30n, 4483n, 999_999n])(
    "rejects %s USDC base units before building any transaction",
    async (amount) => {
      expect(await bot().planLiquidation(p, amount)).toBeUndefined();
    },
  );
  it("permits a $1+ repayment; the 1% sizing padding cannot lift dust above the limit", async () => {
    expect(await bot().planLiquidation(p, 1_000_000n)).toMatchObject({
      expectedRepaidAssets: 1_000_000n,
    });
    expect(await bot().planLiquidation(p, 995_000n)).toBeUndefined();
  });
  it("runtime default is $1 and rejects zero/invalid configuration", () => {
    vi.stubEnv("MARKET_IDS_8453", market);
    vi.stubEnv("ALLOWED_ASSETS_8453", `0x${"11".repeat(20)},0x${"22".repeat(20)}`);
    vi.stubEnv("MIN_LIQUIDATION_REPAY_USD", "");
    expect(runtimeSafetyConfig(8453).minRepayUsd).toBe(1);
    for (const v of ["0", "-1", "NaN", "Infinity"]) {
      vi.stubEnv("MIN_LIQUIDATION_REPAY_USD", v);
      expect(() => runtimeSafetyConfig(8453)).toThrow(/MIN_LIQUIDATION_REPAY_USD/);
    }
  });
});
