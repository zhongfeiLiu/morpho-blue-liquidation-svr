import { getAddress, keccak256, stringToHex } from "viem";
import { describe, expect, it, vi } from "vitest";

import { PositionLiquidationCooldownMechanism } from "../../src/utils/cooldownMechanisms.js";

const marketId = keccak256(stringToHex("market"));
const account = getAddress("0x0000000000000000000000000000000000000001");

describe("PositionLiquidationCooldownMechanism", () => {
  it("does not consume cooldown when readiness is only checked", () => {
    const cooldown = new PositionLiquidationCooldownMechanism(30);
    expect(cooldown.isPositionReady(marketId, account)).toBe(true);
    expect(cooldown.isPositionReady(marketId, account)).toBe(true);
  });

  it("starts cooldown only after a transaction is submitted", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-28T00:00:00Z"));

    const cooldown = new PositionLiquidationCooldownMechanism(30);
    cooldown.markPositionSubmitted(marketId, account);
    expect(cooldown.isPositionReady(marketId, account)).toBe(false);

    cooldown.clearPosition(marketId, account);
    expect(cooldown.isPositionReady(marketId, account)).toBe(true);

    cooldown.markPositionSubmitted(marketId, account);
    vi.advanceTimersByTime(30_001);
    expect(cooldown.isPositionReady(marketId, account)).toBe(true);
    vi.useRealTimers();
  });
});
