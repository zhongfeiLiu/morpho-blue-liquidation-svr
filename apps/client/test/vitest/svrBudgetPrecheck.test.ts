import { zeroHash } from "viem";
import { describe, expect, it, vi } from "vitest";

import { auctionGasReserve } from "../../src/svr/economics.js";
import { SvrEngine, type EngineDeps } from "../../src/svr/engine.js";

import { cfg, frame, prepared } from "./svrFixtures.js";
function setup() {
  const c = cfg("live");
  c.executionProfile = "bounded-fast";
  c.maxConcurrentAuctions = 0;
  c.trial = {
    id: "budget-precheck",
    totalRiskWei: 16300000000000000n,
    maxAttempts: 0,
    allowGasLoss: true,
  };
  const d: EngineDeps = {
    prepare: vi.fn(async () => ({ ...prepared(), canonicalHash: zeroHash })),
    head: vi.fn(async () => ({
      number: 100n,
      hash: zeroHash,
      parentHash: zeroHash,
      timestamp: BigInt(Math.floor(Date.now() / 1000)),
    })),
    verify: vi.fn(async () => {}),
    bonded: vi.fn(async () => 10n ** 18n),
    authorized: vi.fn(async () => {}),
    reserve: vi.fn(),
    sign: vi.fn(async () => "0x1234" as const),
    submit: vi.fn(async () => null),
    ready: () => true,
    log: vi.fn(),
    remainingRisk: () => c.trial!.totalRiskWei,
  };
  return { c, d };
}
describe("SVR local budget gate before auction RPCs", () => {
  it("rejects the captured 15.007 gwei envelope without any RPC/signature/reservation", async () => {
    const { c, d } = setup();
    const raw = frame();
    raw.partial_user_operation.maxFeePerGas = `0x${15007000000n.toString(16)}`;
    raw.partial_user_operation.gas = "0x7a120";
    expect(auctionGasReserve(15007000000n, 500000n, c)).toBe(63039400000000000n);
    await new SvrEngine(c, d).handle(raw);
    for (const method of [d.prepare, d.head, d.bonded, d.authorized, d.reserve, d.sign!, d.submit])
      expect(method).not.toHaveBeenCalled();
    expect(d.log).toHaveBeenCalledWith("auction-skipped-or-unconfirmed", {
      id: raw.auction_id,
      reason: "gas-reserve-cap",
    });
    expect(c.trial!.totalRiskWei).toBe(16300000000000000n);
  });
  it("preserves the normal single-forecast signing flow and exact oracle fee when affordable", async () => {
    const { c, d } = setup();
    await new SvrEngine(c, d).handle(frame());
    expect(d.prepare).toHaveBeenCalledOnce();
    expect(d.submit).toHaveBeenCalledOnce();
    expect(d.sign).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.objectContaining({ maxFeePerGas: 1000000n }) }),
    );
  });
  it("stops early when remaining session risk cannot cover gas and a positive bid", async () => {
    const { c, d } = setup();
    d.remainingRisk = () => 1n;
    await new SvrEngine(c, d).handle(frame());
    expect(d.prepare).not.toHaveBeenCalled();
    expect(d.sign).not.toHaveBeenCalled();
  });
  it("does not accept a strategy understating the same signed fee envelope", async () => {
    const { c, d } = setup();
    d.prepare = vi.fn(async () => ({ ...prepared(), canonicalHash: zeroHash, gasReserve: 1n }));
    await new SvrEngine(c, d).handle(frame());
    expect(d.sign).not.toHaveBeenCalled();
  });
  it("rounds reserve upward and rejects invalid gas envelopes", () => {
    const { c } = setup();
    expect(
      auctionGasReserve(1n, 0n, {
        ...c,
        solverGas: 1n,
        gasOverhead: 0n,
        gasReserveMultiplierBps: 10001n,
        extraGasReserveWei: 0n,
      }),
    ).toBe(2n);
    expect(() => auctionGasReserve(0n, 500000n, c)).toThrow("invalid-gas-envelope");
  });
});
