import {
  SVR_RISK_DEFAULTS,
  SVR_SESSION_LIMITS,
  svrConfig,
} from "@morpho-blue-liquidation-bot/config/svrAtlas";
import { parseEther } from "viem";
import { describe, expect, it } from "vitest";

describe("explicit SVR risk-day and per-auction configuration", () => {
  it("defaults to observe, Singapore days and a 0.001 ETH per-auction cap", () => {
    const c = svrConfig({});
    expect(c.mode).toBe("observe");
    expect(c.riskDayTimeZone).toBe("Asia/Singapore");
    expect(c.maxAuctionRiskWei).toBe(SVR_RISK_DEFAULTS.maxAuctionRiskWei);
    expect(c.maxAuctionRiskWei).toBe(parseEther("0.001"));
  });
  it("parses explicit authorized caps independently of bid and gas defaults", () => {
    const c = svrConfig({
      SVR_DAILY_RISK_TIME_ZONE: "UTC",
      SVR_MAX_AUCTION_RISK_ETH: "0.001",
      SVR_DAILY_RISK_ETH: "0.002",
      SVR_MAX_BID_ETH: "0.0005",
      SVR_MAX_GAS_RESERVE_ETH: "0.0005",
    });
    expect(c.riskDayTimeZone).toBe("UTC");
    expect(c.dailyRiskWei).toBe(parseEther("0.002"));
    expect(c.maxBidWei + c.maxGasReserveWei).toBe(c.maxAuctionRiskWei);
  });
  it("rejects invalid time zones rather than inheriting the machine clock zone", () => {
    expect(() => svrConfig({ SVR_DAILY_RISK_TIME_ZONE: "invalid/timezone" })).toThrow(
      "SVR_DAILY_RISK_TIME_ZONE",
    );
  });
  it.each(["0", "-0.001"])("rejects nonpositive auction risk %s", (value) => {
    expect(() => svrConfig({ SVR_MAX_AUCTION_RISK_ETH: value })).toThrow();
  });
  it("rejects a zero daily risk budget", () => {
    expect(() => svrConfig({ SVR_DAILY_RISK_ETH: "0" })).toThrow("risk limits");
  });
});

describe("finite seven-day session configuration", () => {
  it("accepts exactly seven days without enabling live or increasing a budget", () => {
    const env = {
      SVR_TRIAL_ID: "same-budget",
      SVR_TRIAL_TOTAL_RISK_ETH: "0.021370211956276681",
      SVR_TRIAL_MAX_ATTEMPTS: "0",
      SVR_TRIAL_ALLOW_GAS_LOSS: "true",
    };
    const before = svrConfig(env);
    const seven = svrConfig({ ...env, SVR_DURATION_MS: "604800000" });
    expect(seven).toEqual({ ...before, durationMs: 604800000 });
    expect(seven.mode).toBe("observe");
    expect(SVR_SESSION_LIMITS.maxDurationMs).toBe(604800000);
    expect(SVR_SESSION_LIMITS.maxAdmissionTtlMs).toBe(608400000);
  });
  it.each(["604800001", "Infinity", "NaN", "999", "604800000.5"])(
    "rejects unsupported duration %s",
    (value) => {
      expect(() => svrConfig({ SVR_DURATION_MS: value })).toThrow("SVR_DURATION_MS");
    },
  );
});

describe("optional public snapshot RPC configuration", () => {
  it("defaults to the existing one-client behavior", () => {
    expect(svrConfig({}).snapshotRpcUrl).toBeUndefined();
  });
  it.each(["https://secondary.invalid", "http://127.0.0.1:8545"])(
    "accepts the same RPC protocols: %s",
    (snapshotRpcUrl) => {
      const baseline = svrConfig({});
      expect(svrConfig({ SVR_SNAPSHOT_RPC_URL: snapshotRpcUrl })).toEqual({
        ...baseline,
        snapshotRpcUrl,
      });
    },
  );
  it.each(["ws://secondary.invalid", "file:///tmp/read", "not-a-url", ""])(
    "rejects invalid snapshot endpoint %s",
    (value) => {
      expect(() => svrConfig({ SVR_SNAPSHOT_RPC_URL: value })).toThrow();
    },
  );
});
