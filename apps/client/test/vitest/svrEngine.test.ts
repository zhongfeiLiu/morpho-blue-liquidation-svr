import { zeroHash } from "viem";
import { afterEach, describe, it, expect, vi } from "vitest";

import { SvrEngine, type EngineDeps } from "../../src/svr/engine.js";

import { cfg, frame, prepared } from "./svrFixtures.js";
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
    submit: vi.fn(async () => ({ accepted: true })),
    ready: () => true,
    log: vi.fn(),
  };
}
afterEach(() => vi.restoreAllMocks());
describe("SVR engine fail-closed submission", () => {
  it("rejects a same-height reorg before signing", async () => {
    const d = deps();
    d.head = vi.fn(async () => ({
      number: 100n,
      hash: ("0x" + "a".repeat(64)) as `0x${string}`,
      parentHash: zeroHash,
      timestamp: BigInt(Math.floor(Date.now() / 1000)),
    }));
    await new SvrEngine(cfg("live"), d).handle(frame());
    expect(d.sign).not.toHaveBeenCalled();
  });
  it("accepts the next block only when it extends the simulated snapshot", async () => {
    const d = deps();
    d.head = vi.fn(async () => ({
      number: 101n,
      hash: ("0x" + "a".repeat(64)) as `0x${string}`,
      parentHash: zeroHash,
      timestamp: BigInt(Math.floor(Date.now() / 1000)),
    }));
    await new SvrEngine(cfg("live"), d).handle(frame());
    expect(d.submit).toHaveBeenCalledOnce();
  });

  it("observe never discovers candidates, signs or submits", async () => {
    const d = deps();
    await new SvrEngine(cfg("observe"), d).handle(frame());
    expect(d.prepare).not.toHaveBeenCalled();
    expect(d.sign).not.toHaveBeenCalled();
    expect(d.submit).not.toHaveBeenCalled();
  });
  it("shadow forecasts but never reserves, verifies, signs or submits", async () => {
    const d = deps();
    await new SvrEngine(cfg(), d).handle(frame());
    expect(d.prepare).toHaveBeenCalledOnce();
    expect(d.reserve).not.toHaveBeenCalled();
    expect(d.sign).not.toHaveBeenCalled();
    expect(d.submit).not.toHaveBeenCalled();
  });
  it("verifies and durably reserves BEFORE EIP712 signing and gateway submit", async () => {
    const d = deps();
    await new SvrEngine(cfg("live"), d).handle(frame());
    expect(d.verify).toHaveBeenCalledOnce();
    expect(d.reserve).toHaveBeenCalledOnce();
    expect(d.sign).toHaveBeenCalledOnce();
    expect(d.submit).toHaveBeenCalledOnce();
    expect(vi.mocked(d.reserve).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(d.sign!).mock.invocationCallOrder[0]!,
    );
    expect(d.sign).toHaveBeenCalledWith(
      expect.objectContaining({
        primaryType: "SolverOperation",
        message: expect.objectContaining({ maxFeePerGas: 1000000n, value: 0n, deadline: 110n }),
      }),
    );
    expect(d.log).toHaveBeenCalledWith("submission-ack-not-settlement", expect.any(Object));
  });
  it("deduplicates auction ID only, not feed or userOpHash", async () => {
    const d = deps(),
      e = new SvrEngine(cfg("live"), d);
    await e.handle(frame("one"));
    await e.handle(frame("one"));
    await e.handle(frame("two"));
    expect(d.submit).toHaveBeenCalledTimes(2);
  });
  it.each(["verify", "authorized", "reserve", "sign"] as const)(
    "does not submit when %s fails",
    async (key) => {
      const d = deps();
      d[key] = vi.fn(() => {
        throw new Error("failed-check");
      });
      await new SvrEngine(cfg("live"), d).handle(frame());
      expect(d.submit).not.toHaveBeenCalled();
    },
  );
  it("rejects expired deadline before signing", async () => {
    const d = deps();
    d.head = vi.fn(async () => ({
      number: 110n,
      hash: zeroHash,
      parentHash: zeroHash,
      timestamp: BigInt(Math.floor(Date.now() / 1000)),
    }));
    await new SvrEngine(cfg("live"), d).handle(frame());
    expect(d.sign).not.toHaveBeenCalled();
  });
  it("rejects stale prepared block before signing", async () => {
    const d = deps();
    d.head = vi.fn(async () => ({
      number: 102n,
      hash: zeroHash,
      parentHash: zeroHash,
      timestamp: BigInt(Math.floor(Date.now() / 1000)),
    }));
    await new SvrEngine(cfg("live"), d).handle(frame());
    expect(d.sign).not.toHaveBeenCalled();
  });
  it("does not submit if block advances during signing", async () => {
    const d = deps();
    d.head = vi
      .fn()
      .mockResolvedValueOnce({
        number: 100n,
        hash: zeroHash,
        parentHash: zeroHash,
        timestamp: BigInt(Math.floor(Date.now() / 1000)),
      })
      .mockResolvedValueOnce({
        number: 110n,
        hash: zeroHash,
        parentHash: zeroHash,
        timestamp: BigInt(Math.floor(Date.now() / 1000)),
      });
    await new SvrEngine(cfg("live"), d).handle(frame());
    expect(d.sign).toHaveBeenCalledOnce();
    expect(d.submit).not.toHaveBeenCalled();
  });
  it("requires enough bonded gas", async () => {
    const d = deps();
    d.bonded = vi.fn(async () => 1n);
    await new SvrEngine(cfg("live"), d).handle(frame());
    expect(d.sign).not.toHaveBeenCalled();
  });
  it("rejects excessive bid even if strategy is faulty", async () => {
    const d = deps();
    d.prepare = vi.fn(async () => ({ ...prepared(), bid: 10n ** 18n }));
    await new SvrEngine(cfg("live"), d).handle(frame());
    expect(d.sign).not.toHaveBeenCalled();
  });
  it("checks combined per-auction risk before reservation or signing", async () => {
    const d = deps(),
      c = cfg("live");
    c.maxAuctionRiskWei = prepared().bid + prepared().gasReserve - 1n;
    await new SvrEngine(c, d).handle(frame());
    expect(d.reserve).not.toHaveBeenCalled();
    expect(d.verify).not.toHaveBeenCalled();
    expect(d.sign).not.toHaveBeenCalled();
    expect(d.submit).not.toHaveBeenCalled();
  });
  it("accepts the exact per-auction risk boundary", async () => {
    const d = deps(),
      c = cfg("live");
    c.maxAuctionRiskWei = prepared().bid + prepared().gasReserve;
    await new SvrEngine(c, d).handle(frame());
    expect(d.reserve).toHaveBeenCalledWith(
      "auction-1",
      c.maxAuctionRiskWei,
      prepared().gasReserve,
      10n ** 18n,
    );
    expect(d.submit).toHaveBeenCalledOnce();
  });
  it("missing per-auction cap fails closed even for a programmatic live config", async () => {
    const d = deps(),
      c = cfg("live");
    Reflect.deleteProperty(c, "maxAuctionRiskWei");
    await new SvrEngine(c, d).handle(frame());
    expect(d.sign).not.toHaveBeenCalled();
  });
  it.each([0n, 1n])("enforces the authorized 0.001 ETH boundary plus %s wei", async (extra) => {
    const d = deps(),
      c = cfg("live"),
      half = c.maxAuctionRiskWei / 2n;
    d.prepare = vi.fn(async () => ({
      ...prepared(),
      bid: half + extra,
      gasReserve: half,
      expectedNative: 2n * c.maxAuctionRiskWei,
    }));
    await new SvrEngine(c, d).handle(frame());
    if (extra === 0n) expect(d.submit).toHaveBeenCalledOnce();
    else {
      expect(d.reserve).not.toHaveBeenCalled();
      expect(d.sign).not.toHaveBeenCalled();
      expect(d.submit).not.toHaveBeenCalled();
    }
  });
  it("does not retry ambiguous submission ACK", async () => {
    const d = deps();
    d.submit = vi.fn(async () => {
      throw new Error("Gateway ACK timeout; do not blindly resubmit");
    });
    const e = new SvrEngine(cfg("live"), d);
    await e.handle(frame());
    await e.handle(frame());
    expect(d.submit).toHaveBeenCalledOnce();
    expect(d.reserve).toHaveBeenCalledOnce();
  });
  it("stops pending prepare without signing", async () => {
    const d = deps();
    let unblock: () => void = () => {};
    d.prepare = vi.fn(
      () =>
        new Promise<ReturnType<typeof prepared>>((resolve) => {
          unblock = () => {
            resolve(prepared());
          };
        }),
    );
    const e = new SvrEngine(cfg("live"), d),
      pending = e.handle(frame());
    e.stop();
    unblock();
    await pending;
    expect(d.sign).not.toHaveBeenCalled();
  });
  it("rejects overage after preparation", async () => {
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const d = deps();
    d.prepare = vi.fn(async () => {
      now += 2000;
      return prepared();
    });
    await new SvrEngine(cfg("live"), d).handle(frame());
    expect(d.sign).not.toHaveBeenCalled();
  });
  it("caps concurrency rather than accumulating a stale work queue", async () => {
    const d = deps();
    let unblock: () => void = () => {};
    d.prepare = vi.fn(
      () =>
        new Promise<ReturnType<typeof prepared>>((resolve) => {
          unblock = () => {
            resolve(prepared());
          };
        }),
    );
    const c = cfg();
    c.maxConcurrentAuctions = 1;
    const e = new SvrEngine(c, d),
      first = e.handle(frame("one"));
    await e.handle(frame("two"));
    expect(d.prepare).toHaveBeenCalledOnce();
    unblock();
    await first;
    expect(d.log).toHaveBeenCalledWith("capacity-skip", { id: "two" });
  });
});
