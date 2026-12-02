import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { Socket } from "node:net";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  cancellableRead,
  createSvrReadFetch,
  withSvrReadSignal,
} from "../../src/svr/readContext.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

async function loopback(handler: (request: IncomingMessage, response: ServerResponse) => void) {
  const sockets = new Set<Socket>();
  const server = createServer(handler);
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("loopback-bind-failed");
  return {
    url: `http://127.0.0.1:${address.port}`,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) reject(error);
          else resolve();
        });
      });
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("SVR read-only cancellation scopes", () => {
  it("aborts a real loopback request before headers instead of only racing its promise", async () => {
    const received = deferred<undefined>();
    const closed = deferred<undefined>();
    const server = await loopback((request) => {
      request.once("close", () => {
        closed.resolve(undefined);
      });
      received.resolve(undefined);
    });
    try {
      const control = new AbortController();
      const readFetch = createSvrReadFetch(5000);
      const task = withSvrReadSignal(control.signal, () => readFetch(server.url));
      const outcome = expect(task).rejects.toThrow("stop-read");
      await received.promise;
      control.abort(new Error("stop-read"));
      await outcome;
      await closed.promise;
    } finally {
      await server.close();
    }
  });

  it("keeps a body deadline after response headers have arrived", async () => {
    const server = await loopback((_request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.write('{"unfinished":');
    });
    try {
      const readFetch = createSvrReadFetch(120);
      const started = Date.now();
      const response = await readFetch(server.url);
      expect(response.status).toBe(200);
      const error: unknown = await response.json().then(
        () => undefined,
        (reason: unknown) => reason,
      );
      expect(error).toBeInstanceOf(Error);
      expect(["AbortError", "TimeoutError"]).toContain((error as Error).name);
      expect(Date.now() - started).toBeLessThan(2000);
    } finally {
      await server.close();
    }
  });

  it("isolates simultaneous ALS scopes and does not leak cancelled preparation into later reads", async () => {
    const responses = new Map<string, ServerResponse>();
    const server = await loopback((request, response) => {
      if (request.url === "/outside") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end('{"outside":true}');
      } else {
        responses.set(request.url!, response);
        response.writeHead(200, { "content-type": "application/json" });
        response.write('{"ok":');
      }
    });
    try {
      const a = new AbortController();
      const b = new AbortController();
      const readFetch = createSvrReadFetch(5000);
      const responseA = withSvrReadSignal(a.signal, async () => {
        await Promise.resolve();
        return readFetch(server.url + "/a");
      });
      const responseB = withSvrReadSignal(b.signal, async () => {
        await Promise.resolve();
        return readFetch(server.url + "/b");
      });
      const [ra, rb] = await Promise.all([responseA, responseB]);
      const failed = expect(ra.json()).rejects.toBeInstanceOf(Error);
      const surviving = rb.json();
      a.abort(new Error("cancel-a-only"));
      await failed;
      expect(b.signal.aborted).toBe(false);
      responses.get("/b")!.end("true}");
      await expect(surviving).resolves.toEqual({ ok: true });
      b.abort(new Error("scope-completed"));
      const outside = await readFetch(server.url + "/outside");
      await expect(outside.json()).resolves.toEqual({ outside: true });
    } finally {
      await server.close();
    }
  });

  it.each(["init", "request"] as const)(
    "combines the preparation signal with cancellation inherited from %s",
    async (source) => {
      const scope = new AbortController();
      const inherited = new AbortController();
      const signals: (AbortSignal | null | undefined)[] = [];
      const fakeFetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
        signals.push(init?.signal);
        return new Response("{}");
      });
      vi.stubGlobal("fetch", fakeFetch);
      const readFetch = createSvrReadFetch(5000);
      const input =
        source === "request"
          ? new Request("http://127.0.0.1/", { signal: inherited.signal })
          : "http://127.0.0.1/";
      await withSvrReadSignal(scope.signal, () =>
        readFetch(input, source === "init" ? { signal: inherited.signal } : undefined),
      );
      expect(signals[0]?.aborted).toBe(false);
      inherited.abort(new Error("inherited-cancel"));
      expect(signals[0]?.aborted).toBe(true);
      expect(signals[0]?.reason.message).toBe("inherited-cancel");
      expect(scope.signal.aborted).toBe(false);
    },
  );

  it("does not invoke work for a signal already aborted at scope entry", () => {
    const control = new AbortController();
    control.abort(new Error("already-stopped"));
    const work = vi.fn(async () => 1);
    expect(() => withSvrReadSignal(control.signal, work)).toThrow("already-stopped");
    expect(() => cancellableRead(work, control.signal)).toThrow("already-stopped");
    expect(work).not.toHaveBeenCalled();
  });

  it.each(["resolve", "reject"] as const)(
    "cancellableRead ignores a late %s without continuing the consumer",
    async (action) => {
      const pending = deferred<number>();
      const control = new AbortController();
      const consumed = vi.fn();
      const work = vi.fn(() => pending.promise);
      const task = cancellableRead(work, control.signal).then(consumed);
      const outcome = expect(task).rejects.toThrow("stop-read");
      await Promise.resolve();
      expect(work).toHaveBeenCalledOnce();
      control.abort(new Error("stop-read"));
      await outcome;
      if (action === "resolve") pending.resolve(1);
      else pending.reject(new Error("late-rejection"));
      await Promise.resolve();
      await Promise.resolve();
      expect(consumed).not.toHaveBeenCalled();
    },
  );
});
