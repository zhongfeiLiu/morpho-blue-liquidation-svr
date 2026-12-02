import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { Socket } from "node:net";

import { http } from "viem";
import { describe, expect, it, vi } from "vitest";

import {
  isTransientProviderError,
  ProviderQuotaCircuit,
  quotaAwareHttp,
} from "../../src/utils/providerQuotaCircuit.js";
import { createRpcFetchWithBodyDeadline } from "../../src/utils/rpcFetchDeadline.js";

async function loopback(handler: (request: IncomingMessage, response: ServerResponse) => void) {
  const sockets = new Set<Socket>();
  const server = createServer(handler);
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("loopback did not bind");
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

function unfinishedBody(_request: IncomingMessage, response: ServerResponse) {
  response.writeHead(200, { "content-type": "application/json" });
  response.write('{"jsonrpc":"2.0","id":1,"result":');
}

describe("RPC response body deadlines", () => {
  it("terminates an unfinished body after headers while preserving viem errors", async () => {
    const server = await loopback(unfinishedBody);
    try {
      const transport = http(server.url, {
        retryCount: 0,
        timeout: 150,
        fetchFn: createRpcFetchWithBodyDeadline(150),
      })({});
      const result = await transport.request({ method: "eth_blockNumber" }).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(result).toMatchObject({
        name: "HttpRequestError",
        cause: { name: "TimeoutError" },
      });
      expect(isTransientProviderError(result)).toBe(true);
    } finally {
      await server.close();
    }
  });

  it("uses the normal bounded fallback when the primary body stalls", async () => {
    const primary = await loopback(unfinishedBody);
    let fallbackRequests = 0;
    const fallback = await loopback((_request, response) => {
      fallbackRequests++;
      response.writeHead(200, { "content-type": "application/json" });
      response.end('{"jsonrpc":"2.0","id":1,"result":"0x10"}');
    });
    try {
      const transport = quotaAwareHttp(
        primary.url,
        fallback.url,
        new ProviderQuotaCircuit(),
      )({
        timeout: 150,
      });
      await expect(transport.request({ method: "eth_blockNumber" })).resolves.toBe("0x10");
      expect(fallbackRequests).toBe(1);
    } finally {
      await primary.close();
      await fallback.close();
    }
  });

  it.each(["init", "request"] as const)(
    "preserves cancellation inherited from %s",
    async (source) => {
      const controller = new AbortController();
      const reason = new Error("caller cancelled");
      const response = new Response("{}");
      const fakeFetch = vi.fn(
        async (_input: string | URL | Request, _init?: RequestInit) => response,
      );
      const boundedFetch = createRpcFetchWithBodyDeadline(5_000, fakeFetch);
      const input =
        source === "request"
          ? new Request("http://127.0.0.1/", { signal: controller.signal })
          : "http://127.0.0.1/";
      const result = await boundedFetch(
        input,
        source === "init" ? { signal: controller.signal, method: "POST" } : undefined,
      );
      expect(result).toBe(response);
      const signal = fakeFetch.mock.calls[0]![1]!.signal!;
      expect(signal.aborted).toBe(false);
      controller.abort(reason);
      expect(signal.aborted).toBe(true);
      expect(signal.reason).toBe(reason);
    },
  );

  it("creates an independent deadline for each request", async () => {
    const signals: (AbortSignal | null | undefined)[] = [];
    const boundedFetch = createRpcFetchWithBodyDeadline(5_000, async (_input, init) => {
      signals.push(init?.signal);
      return new Response("{}");
    });
    await boundedFetch("http://127.0.0.1/");
    await boundedFetch("http://127.0.0.1/");
    expect(signals[0]).not.toBe(signals[1]);
    expect(signals.every((signal) => signal?.aborted === false)).toBe(true);
  });

  it.each([0, -1, Infinity, 0.5, 2_147_483_648])("rejects invalid deadlines: %s", (timeout) => {
    expect(() => createRpcFetchWithBodyDeadline(timeout)).toThrow("positive integer");
  });
});
