import { createServer } from "node:http";

import { createPublicClient, HttpRequestError, TimeoutError } from "viem";
import { base } from "viem/chains";
import { describe, expect, it } from "vitest";

import {
  isTerminalProviderQuotaError,
  isTransientProviderError,
  ProviderQuotaCircuit,
  quotaAwareHttp,
} from "../../src/utils/providerQuotaCircuit.js";

async function quotaServer(
  mode: "quota" | "rate" | "timeout" | "unavailable" | "ok",
  counter: { requests: number },
) {
  const server = createServer((request, response) => {
    counter.requests++;
    let body = "";
    request.on("data", (chunk) => (body += String(chunk)));
    request.on("end", () => {
      if (mode === "timeout") return;
      if (mode === "unavailable") response.statusCode = 503;
      const payload = JSON.parse(body) as { id: number };
      response.setHeader("content-type", "application/json");
      response.end(
        JSON.stringify(
          mode !== "ok"
            ? {
                jsonrpc: "2.0",
                id: payload.id,
                error: {
                  code: 429,
                  message: mode === "quota" ? "Monthly capacity limit exceeded" : "over rate limit",
                },
              }
            : { jsonrpc: "2.0", id: payload.id, result: "0x1" },
        ),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("test server has no TCP address");
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () => {
      server.closeAllConnections();
      return new Promise<void>((resolve, reject) =>
        server.close((error) => {
          if (error) reject(error);
          else resolve();
        }),
      );
    },
  };
}

describe("provider monthly quota circuit", () => {
  it.each(["timeout", "unavailable"] as const)(
    "recovers a real HTTP %s without hammering the primary",
    async (mode) => {
      const primaryCount = { requests: 0 };
      const fallbackCount = { requests: 0 };
      const primary = await quotaServer(mode, primaryCount);
      const fallback = await quotaServer("ok", fallbackCount);
      try {
        const circuit = new ProviderQuotaCircuit();
        const client = createPublicClient({
          chain: base,
          transport: (options) =>
            quotaAwareHttp(primary.url, fallback.url, circuit)({ ...options, timeout: 100 }),
        });
        expect(await client.request({ method: "eth_blockNumber" })).toBe("0x1");
        expect(await client.request({ method: "eth_blockNumber" })).toBe("0x1");
        expect(primaryCount.requests).toBe(1);
        expect(fallbackCount.requests).toBe(2);
        expect(circuit.isOpen).toBe(false);
      } finally {
        await Promise.all([primary.close(), fallback.close()]);
      }
    },
  );

  it("recognizes real viem timeouts and transient HTTP status errors", () => {
    expect(
      isTransientProviderError(new TimeoutError({ url: "https://rpc.invalid", body: {} })),
    ).toBe(true);
    for (const status of [408, 429, 500, 502, 503, 504]) {
      expect(
        isTransientProviderError(new HttpRequestError({ url: "https://rpc.invalid", status })),
      ).toBe(true);
    }
  });

  it("does not retry contract reverts or credential errors as transient failures", () => {
    expect(isTransientProviderError(new Error("execution reverted: position is healthy"))).toBe(
      false,
    );
    for (const status of [400, 401, 403, 404]) {
      expect(
        isTransientProviderError(new HttpRequestError({ url: "https://rpc.invalid", status })),
      ).toBe(false);
    }
  });

  it("recognizes nested Alchemy monthly-capacity errors", () => {
    expect(
      isTerminalProviderQuotaError({
        cause: { error: { code: 429, message: "Monthly capacity limit exceeded" } },
      }),
    ).toBe(true);
  });

  it("does not permanently disable an endpoint for an ordinary rate limit", () => {
    const error = { code: 429, message: "Too many requests" };
    expect(isTerminalProviderQuotaError(error)).toBe(false);
    expect(isTransientProviderError(error)).toBe(true);
  });

  it("opens once and notifies listeners once", () => {
    const circuit = new ProviderQuotaCircuit();
    let notifications = 0;
    circuit.onOpen(() => notifications++);

    expect(circuit.tripIfTerminal(new Error("Monthly compute unit limit reached"))).toBe(true);
    expect(circuit.tripIfTerminal(new Error("Monthly capacity limit exceeded"))).toBe(true);
    expect(circuit.isOpen).toBe(true);
    expect(notifications).toBe(1);
    expect(circuit.snapshot().reason).toBe("monthly-provider-quota");
  });

  it("moves to fallback once and never probes the exhausted primary again", async () => {
    const primaryCount = { requests: 0 };
    const fallbackCount = { requests: 0 };
    const primary = await quotaServer("quota", primaryCount);
    const fallback = await quotaServer("ok", fallbackCount);
    try {
      const circuit = new ProviderQuotaCircuit();
      const client = createPublicClient({
        chain: base,
        transport: quotaAwareHttp(primary.url, fallback.url, circuit),
      });

      expect(await client.request({ method: "eth_blockNumber" })).toBe("0x1");
      expect(await client.request({ method: "eth_blockNumber" })).toBe("0x1");
      expect(primaryCount.requests).toBe(1);
      expect(fallbackCount.requests).toBe(2);
      expect(circuit.isOpen).toBe(true);
    } finally {
      await Promise.all([primary.close(), fallback.close()]);
    }
  });

  it("uses a cooldown fallback for an ordinary rate limit without opening permanently", async () => {
    const primaryCount = { requests: 0 };
    const fallbackCount = { requests: 0 };
    const primary = await quotaServer("rate", primaryCount);
    const fallback = await quotaServer("ok", fallbackCount);
    try {
      const circuit = new ProviderQuotaCircuit();
      const client = createPublicClient({
        chain: base,
        transport: quotaAwareHttp(primary.url, fallback.url, circuit),
      });

      expect(await client.request({ method: "eth_blockNumber" })).toBe("0x1");
      expect(await client.request({ method: "eth_blockNumber" })).toBe("0x1");
      expect(primaryCount.requests).toBe(1);
      expect(fallbackCount.requests).toBe(2);
      expect(circuit.isOpen).toBe(false);
    } finally {
      await Promise.all([primary.close(), fallback.close()]);
    }
  });
});
