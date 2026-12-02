import { runtimeFlashblocksConfig } from "@morpho-blue-liquidation-bot/config";
import { afterEach, describe, expect, it, vi } from "vitest";

import { shouldRunContinuousFeeWarm, usesHttpPolling } from "../../src/flashblocks.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("HTTP-only pending scanner mode", () => {
  it("does not require a WebSocket URL", () => {
    vi.stubEnv("FLASHBLOCKS_ENABLED", "true");
    vi.stubEnv("FLASHBLOCKS_WSS_SUBSCRIPTION", "httpPolling");
    vi.stubEnv("FLASHBLOCKS_WS_URL_8453", "");
    vi.stubEnv("FLASHBLOCKS_FALLBACK_HTTP_URL_8453", "https://mainnet.base.org");

    const config = runtimeFlashblocksConfig(8453);
    expect(config.wsSubscription).toBe("httpPolling");
    expect(config.wsUrl).toBeUndefined();
    expect(config.fallbackRpcUrl).toBe("https://mainnet.base.org/");
  });

  it("disables WSS and the continuous one-second fee warmer", () => {
    expect(usesHttpPolling("httpPolling")).toBe(true);
    expect(shouldRunContinuousFeeWarm("httpPolling")).toBe(false);
    expect(usesHttpPolling("pendingLogs", true)).toBe(true);
    expect(shouldRunContinuousFeeWarm("pendingLogs", true)).toBe(false);
    expect(shouldRunContinuousFeeWarm("pendingLogs", false)).toBe(true);
  });
});
