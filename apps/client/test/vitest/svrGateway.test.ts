import { afterEach, describe, it, expect, vi } from "vitest";

import { AtlasGateway, type SocketLike } from "../../src/svr/gateway.js";

import { cfg, frame } from "./svrFixtures.js";
class FakeSocket implements SocketLike {
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  sent: string[] = [];
  close = vi.fn(() => this.onclose?.());
  send(s: string) {
    this.sent.push(s);
  }
  receive(x: unknown) {
    this.onmessage?.({ data: JSON.stringify(x) });
  }
}
const flush = async () => {
  await Promise.resolve();
  await Promise.resolve();
};
afterEach(() => {
  vi.useRealTimers();
});
describe("Atlas websocket transport", () => {
  function setup() {
    const sockets: FakeSocket[] = [],
      onAuction = vi.fn(),
      log = vi.fn();
    const g = new AtlasGateway(cfg(), onAuction, log, () => {
      const s = new FakeSocket();
      sockets.push(s);
      return s;
    });
    g.start();
    return { g, sockets, onAuction, log };
  }
  async function subscribe(s: FakeSocket) {
    s.onopen!();
    expect(JSON.parse(s.sent[0]!)).toMatchObject({
      jsonrpc: "2.0",
      method: "solver_subscribe",
      params: ["userOperations"],
    });
    s.receive({ id: JSON.parse(s.sent[0]!).id, result: "sub-1" });
    await flush();
  }
  it("requires subscription acknowledgement before accepting auctions", async () => {
    const { g, sockets, onAuction } = setup(),
      s = sockets[0]!;
    expect(g.ready).toBe(false);
    await subscribe(s);
    expect(g.ready).toBe(true);
    s.receive({
      method: "solver_subscription",
      params: { subscription: "wrong", result: frame() },
    });
    expect(onAuction).not.toHaveBeenCalled();
    s.receive({
      method: "solver_subscription",
      params: { subscription: "sub-1", result: frame() },
    });
    expect(onAuction).toHaveBeenCalledOnce();
    g.stop();
  });
  it("matches numeric RPC responses and exposes rejection", async () => {
    const { g, sockets } = setup(),
      s = sockets[0]!;
    await subscribe(s);
    const p = g.request("solver_submitSolverOperation", []);
    const assertion = expect(p).rejects.toThrow("rejected (-1)");
    s.receive({
      id: JSON.parse(s.sent[1]!).id,
      error: { code: -1, message: "unsafe payload must not be logged" },
    });
    await assertion;
    g.stop();
  });
  it("disconnect rejects pending submit and reconnect resubscribes without replay", async () => {
    vi.useFakeTimers();
    const { g, sockets } = setup(),
      s = sockets[0]!;
    await subscribe(s);
    const p = g.request("solver_submitSolverOperation", []),
      assertion = expect(p).rejects.toThrow("outcome may be unknown");
    s.close();
    await assertion;
    await vi.advanceTimersByTimeAsync(cfg().reconnectMs);
    expect(sockets).toHaveLength(2);
    await subscribe(sockets[1]!);
    expect(sockets[1]!.sent).toHaveLength(1);
    g.stop();
  });
  it("ack timeout is not automatically retried", async () => {
    vi.useFakeTimers();
    const { g, sockets } = setup(),
      s = sockets[0]!;
    await subscribe(s);
    const p = g.request("solver_submitSolverOperation", []),
      assertion = expect(p).rejects.toThrow("do not blindly resubmit");
    await vi.advanceTimersByTimeAsync(cfg().rpcTimeoutMs);
    await assertion;
    expect(s.sent).toHaveLength(2);
    g.stop();
  });
  it("rejects oversized frames", async () => {
    const { g, sockets } = setup(),
      s = sockets[0]!;
    await subscribe(s);
    s.onmessage!({ data: "x".repeat(cfg().maxMessageBytes + 1) });
    expect(s.close).toHaveBeenCalled();
    expect(g.ready).toBe(false);
    g.stop();
  });
  it("does not expose arbitrary RPC methods", async () => {
    const { g } = setup();
    await expect(g.request("eth_sendRawTransaction", [])).rejects.toThrow("Unsupported");
    g.stop();
  });

  it("clears the connecting handshake deadline even when close never emits onclose", async () => {
    vi.useFakeTimers();
    const { g, sockets } = setup();
    const socket = sockets[0]!;
    socket.close.mockImplementation(() => undefined);
    expect(vi.getTimerCount()).toBe(2); // connection deadline and idle heartbeat
    g.stop();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(socket.close).toHaveBeenCalledOnce();
    expect(sockets).toHaveLength(1);
    expect(socket.sent).toEqual([]);
    expect(g.ready).toBe(false);
  });

  it("detaches before close when native WebSocket re-enters onerror", async () => {
    vi.useFakeTimers();
    const { g, sockets, log } = setup();
    const old = sockets[0]!;
    await subscribe(old);
    const pending = g.request("solver_submitSolverOperation", []);
    const rejected = expect(pending).rejects.toThrow("outcome may be unknown");
    old.close.mockImplementation(() => {
      // Node 22 undici close during a failed handshake emits onerror again.
      if (old.close.mock.calls.length > 5) throw new Error("recursive close");
      old.onerror?.();
    });

    expect(() => old.onerror?.()).not.toThrow();
    await rejected;
    expect(old.close).toHaveBeenCalledOnce();
    expect(g.ready).toBe(false);
    expect(log.mock.calls.filter(([event]) => event === "disconnected")).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(1); // one reconnect, no orphan heartbeat

    old.onerror?.();
    old.onclose?.();
    await vi.advanceTimersByTimeAsync(cfg().reconnectMs);
    expect(sockets).toHaveLength(2);
    await subscribe(sockets[1]!);
    expect(sockets[1]!.sent).toHaveLength(1); // never replay uncertain submissions
    g.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("reconnects after a handshake timeout even if close never emits onclose", async () => {
    vi.useFakeTimers();
    const { g, sockets } = setup();
    const old = sockets[0]!;
    old.close.mockImplementation(() => undefined);
    await vi.advanceTimersByTimeAsync(cfg().rpcTimeoutMs);
    expect(old.close).toHaveBeenCalledOnce();
    expect(g.ready).toBe(false);
    await vi.advanceTimersByTimeAsync(cfg().reconnectMs);
    expect(sockets).toHaveLength(2);
    g.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("ignores late events from a stopped socket after a new generation starts", async () => {
    vi.useFakeTimers();
    const { g, sockets } = setup();
    const old = sockets[0]!;
    old.close.mockImplementation(() => undefined);
    g.stop();
    g.start();
    const current = sockets[1]!;
    old.onopen?.();
    old.onerror?.();
    old.onclose?.();
    expect(old.sent).toEqual([]);
    expect(current.sent).toEqual([]);
    expect(vi.getTimerCount()).toBe(2); // old close cannot clear the new deadline
    await subscribe(current);
    expect(g.ready).toBe(true);
    old.onopen?.();
    old.onclose?.();
    await vi.advanceTimersByTimeAsync(cfg().reconnectMs);
    expect(current.sent).toHaveLength(1);
    expect(sockets).toHaveLength(2);
    g.stop();
    expect(vi.getTimerCount()).toBe(0);
  });
});
