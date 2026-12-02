import { afterEach, describe, expect, it, vi } from "vitest";

import { resolveRpcUrl } from "../../../config/src/rpc.js";
import { ProviderQuotaCircuit } from "../../src/utils/providerQuotaCircuit.js";
import { isProviderQuotaReady, rpcEndpointHost } from "../../src/utils/rpcObservability.js";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("RPC degradation observability", () => {
  it("warns when config falls back while logging only the default host", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const fallback = "https://user:password@rpc.example.test/v2/provider-key?apiKey=secret";

    expect(resolveRpcUrl(8453, undefined, fallback)).toBe(fallback);
    expect(warn).toHaveBeenCalledOnce();
    expect(warn.mock.calls[0]?.[0]).toContain("host=rpc.example.test");
    expect(warn.mock.calls[0]?.[0]).not.toContain("provider-key");
    expect(warn.mock.calls[0]?.[0]).not.toContain("secret");
  });

  it("redacts RPC credentials, paths, and queries from the startup endpoint label", () => {
    expect(
      rpcEndpointHost("https://user:password@flashblocks.example.test:8443/v2/key?token=secret"),
    ).toBe("flashblocks.example.test:8443");
    expect(rpcEndpointHost(undefined)).toBe("none");
  });

  it.each(["", "not-a-url", "://missing-scheme"])(
    "labels %o instead of throwing out of the startup banner",
    (url) => {
      // This helper runs while the startup banner is being printed. A diagnostic
      // label must never be able to abort the trading loop.
      expect(() => rpcEndpointHost(url)).not.toThrow();
      expect(rpcEndpointHost(url)).toBe("invalid");
    },
  );

  it("logs a terminal circuit opening once and makes readiness fail", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const circuit = new ProviderQuotaCircuit();

    expect(isProviderQuotaReady(circuit.snapshot())).toBe(true);
    expect(circuit.tripIfTerminal(new Error("Monthly capacity limit exceeded"))).toBe(true);
    expect(circuit.tripIfTerminal(new Error("Monthly compute unit limit reached"))).toBe(true);
    expect(isProviderQuotaReady(circuit.snapshot())).toBe(false);
    expect(error).toHaveBeenCalledOnce();
    expect(error.mock.calls[0]?.[0]).toContain("primary RPC is disabled");
  });
});
