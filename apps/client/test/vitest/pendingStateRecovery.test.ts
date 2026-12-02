import { createServer } from "node:http";

import { createPublicClient } from "viem";
import { base } from "viem/chains";
import { afterEach, describe, expect, it, vi } from "vitest";

import { PendingCandidateScanner, resolveAccrualTimestamp } from "../../src/flashblocks.js";
import {
  PendingStateRecovery,
  readValidatedPendingState,
  UnusablePendingStateError,
} from "../../src/utils/pendingStateRecovery.js";
import { ProviderQuotaCircuit, quotaAwareHttp } from "../../src/utils/providerQuotaCircuit.js";

const actions = vi.hoisted(() => ({ multicall: vi.fn() }));
vi.mock("viem/actions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("viem/actions")>()),
  multicall: actions.multicall,
}));

afterEach(() => {
  vi.restoreAllMocks();
  actions.multicall.mockReset();
});

const validate = (value: { timestamp: bigint }) =>
  resolveAccrualTimestamp(value.timestamp, value.timestamp, 10_000n);

describe("pending response recovery", () => {
  it("replaces the entire stale result with a validated fallback result", async () => {
    const recovery = new PendingStateRecovery();
    recovery.configureFallback(true);
    const fresh = { timestamp: 9_990n, source: "fallback" };
    const read = vi
      .fn()
      .mockResolvedValueOnce({ timestamp: 8_000n, source: "primary" })
      .mockResolvedValueOnce(fresh);
    expect(await readValidatedPendingState(read, validate, () => recovery.recover())).toBe(fresh);
    expect(read).toHaveBeenCalledTimes(2);
    expect(recovery.snapshot()).toMatchObject({ active: true, recoveries: 1 });
  });

  it("rejects both-stale responses after one retry", async () => {
    const recovery = new PendingStateRecovery();
    recovery.configureFallback(true);
    const read = vi.fn().mockResolvedValue({ timestamp: 8_000n });
    await expect(
      readValidatedPendingState(read, validate, () => recovery.recover()),
    ).rejects.toThrow("pending state is too stale");
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("does not retry a contract revert or an unrelated exception", async () => {
    const recover = vi.fn(() => true);
    const read = vi.fn().mockRejectedValue(new Error("position is healthy"));
    await expect(readValidatedPendingState(read, validate, recover)).rejects.toThrow("healthy");
    expect(read).toHaveBeenCalledOnce();
    expect(recover).not.toHaveBeenCalled();
  });

  it("fails closed without a fallback and does not hammer an active fallback", async () => {
    const recovery = new PendingStateRecovery();
    const read = vi.fn().mockResolvedValue({ timestamp: 8_000n });
    await expect(
      readValidatedPendingState(read, validate, () => recovery.recover()),
    ).rejects.toThrow("too stale");
    expect(read).toHaveBeenCalledOnce();
    recovery.configureFallback(true);
    expect(recovery.recover()).toBe(true);
    expect(recovery.recover()).toBe(false);
    read.mockClear();
    await expect(
      readValidatedPendingState(read, validate, () => recovery.recover()),
    ).rejects.toThrow("too stale");
    expect(read).toHaveBeenCalledOnce();
  });

  it("uses bounded monotonic cooldown, then permits a primary re-probe", () => {
    let now = 100;
    const recovery = new PendingStateRecovery(30_000, () => now);
    recovery.configureFallback(true);
    expect(recovery.recover()).toBe(true);
    now = 30_099;
    expect(recovery.recover()).toBe(false);
    now = 30_100;
    expect(recovery.active).toBe(false);
    expect(recovery.recover()).toBe(true);
    expect(recovery.snapshot().recoveries).toBe(2);
  });
});

describe("scanner validation uses the same pending snapshot on retry", () => {
  it.each(["stale", "missing"] as const)(
    "recovers %s metadata before building any positions",
    async (kind) => {
      vi.spyOn(Date, "now").mockReturnValue(10_000_000);
      const fresh = [
        { status: "success", result: 77n },
        { status: "success", result: 9_990n },
      ];
      const stale = [
        { status: "success", result: 1n },
        { status: "success", result: 8_000n },
      ];
      actions.multicall
        .mockResolvedValueOnce(kind === "stale" ? stale : [])
        .mockResolvedValueOnce(fresh);
      const recover = vi.fn(() => true);
      const scanner = new PendingCandidateScanner(
        "[test]",
        8453,
        { chain: base } as never,
        {} as never,
        [],
        {} as never,
        recover,
      );
      const result = await scanner.scanPending();
      expect(result.positions).toEqual([]);
      expect(result.metrics.pendingBlockNumber).toBe(77n);
      expect(result.metrics.pendingClockDeltaSeconds).toBe(10);
      expect(recover).toHaveBeenCalledOnce();
      expect(actions.multicall).toHaveBeenCalledTimes(2);
      const [first, second] = actions.multicall.mock.calls;
      expect(first![0]).toBe(second![0]);
      expect(first![1]).toEqual(second![1]);
      expect(first![1].blockTag).toBe("pending");
      // 500 supported candidates exceed 8192 bytes. Chunking would read
      // different pending states, with metadata describing only the first.
      expect(first![1].batchSize).toBe(0);
    },
  );
});

async function rpcServer(value: string) {
  const methods: string[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += String(chunk);
    });
    req.on("end", () => {
      const payload = JSON.parse(body) as { id: number; method: string };
      methods.push(payload.method);
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ jsonrpc: "2.0", id: payload.id, result: value }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no TCP address");
  return {
    url: `http://127.0.0.1:${address.port}`,
    methods,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => {
          if (error) reject(error);
          else resolve();
        }),
      ),
  };
}

describe("read transport follows pending recovery", () => {
  it("routes follow-up reads to fallback after a stale successful HTTP response", async () => {
    const primary = await rpcServer("0x1");
    const fallback = await rpcServer("0x2");
    try {
      const circuit = new ProviderQuotaCircuit();
      const client = createPublicClient({
        chain: base,
        transport: quotaAwareHttp(primary.url, fallback.url, circuit),
      });
      const result = await readValidatedPendingState(
        () => client.request({ method: "eth_blockNumber" }),
        (value) => {
          if (value === "0x1") throw new UnusablePendingStateError("stale snapshot");
        },
        () => circuit.pendingStateRecovery.recover(),
      );
      expect(result).toBe("0x2");
      expect(await client.request({ method: "eth_blockNumber" })).toBe("0x2");
      expect(primary.methods).toEqual(["eth_blockNumber"]);
      expect(fallback.methods).toEqual(["eth_blockNumber", "eth_blockNumber"]);
      expect(circuit.isOpen).toBe(false);
      expect(circuit.snapshot().pendingStateFallback.active).toBe(true);
    } finally {
      await Promise.all([primary.close(), fallback.close()]);
    }
  });

  it("does not claim a recoverable route when no fallback exists", () => {
    const circuit = new ProviderQuotaCircuit();
    createPublicClient({
      chain: base,
      transport: quotaAwareHttp("http://127.0.0.1:1", undefined, circuit),
    });
    expect(circuit.pendingStateRecovery.recover()).toBe(false);
  });
});
