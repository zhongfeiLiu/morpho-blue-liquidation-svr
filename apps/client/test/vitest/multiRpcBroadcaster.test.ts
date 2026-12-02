import { keccak256 } from "viem";
import { base } from "viem/chains";
import { afterEach, describe, expect, it, vi } from "vitest";

const actions = vi.hoisted(() => ({ sendRawTransaction: vi.fn() }));
vi.mock("viem/actions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("viem/actions")>()),
  sendRawTransaction: actions.sendRawTransaction,
}));

import {
  firstSuccessfulBroadcast,
  MultiRpcBroadcaster,
} from "../../src/utils/multiRpcBroadcaster.js";

const HASH = `0x${"12".repeat(32)}` as const;
const SERIALIZED = "0x02deadbeef";

afterEach(() => vi.clearAllMocks());

describe("multi-RPC broadcaster", () => {
  it("returns the first successful acknowledgement", async () => {
    const result = await firstSuccessfulBroadcast([
      async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        throw new Error("slow failure");
      },
      async () => HASH,
    ]);

    expect(result.hash).toBe(HASH);
    expect(result.endpointIndex).toBe(1);
    expect(result.latencyMs).toBeGreaterThanOrEqual(0);
  });

  it("fails only after every endpoint rejects", async () => {
    await expect(
      firstSuccessfulBroadcast([
        async () => {
          throw new Error("one");
        },
        async () => {
          throw new Error("two");
        },
      ]),
    ).rejects.toThrow("All broadcast endpoints rejected");
  });

  it.each(["unknown transaction", "unknown transaction type", "UNKNOWN TRANSACTION"])(
    "does not misreport %s as a successful ACK",
    async (message) => {
      // sendRawTransaction is mocked: no signed bytes leave this process.
      actions.sendRawTransaction.mockRejectedValue(new Error(message));
      const broadcaster = new MultiRpcBroadcaster(base, ["http://127.0.0.1:1"], 1_000);
      await expect(broadcaster.broadcast(SERIALIZED)).rejects.toThrow(
        "All broadcast endpoints rejected",
      );
      expect(actions.sendRawTransaction).toHaveBeenCalledOnce();
    },
  );

  it.each(["already known", "known transaction: 0x1234", "already imported"])(
    "preserves the idempotent ACK for %s",
    async (message) => {
      actions.sendRawTransaction.mockRejectedValue(new Error(message));
      const broadcaster = new MultiRpcBroadcaster(base, ["http://127.0.0.1:1"], 1_000);
      await expect(broadcaster.broadcast(SERIALIZED)).resolves.toMatchObject({
        hash: keccak256(SERIALIZED),
      });
    },
  );

  it("rejects an acknowledgement whose hash does not match the signed bytes", async () => {
    // The hash is determined by the signed bytes. An endpoint answering with a
    // different one is not reporting our transaction, and accepting it would
    // leave the receipt watcher waiting on a hash that never lands.
    actions.sendRawTransaction.mockResolvedValue(HASH);
    const broadcaster = new MultiRpcBroadcaster(base, ["http://127.0.0.1:1"], 1_000);

    await expect(broadcaster.broadcast(SERIALIZED)).rejects.toThrow(
      "All broadcast endpoints rejected",
    );
  });

  it("accepts the acknowledgement when the hash matches", async () => {
    actions.sendRawTransaction.mockResolvedValue(keccak256(SERIALIZED));
    const broadcaster = new MultiRpcBroadcaster(base, ["http://127.0.0.1:1"], 1_000);

    await expect(broadcaster.broadcast(SERIALIZED)).resolves.toMatchObject({
      hash: keccak256(SERIALIZED),
    });
  });
});
