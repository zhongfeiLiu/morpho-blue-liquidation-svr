import { describe, expect, it } from "vitest";

import { parseFlashblocksSubscriptionMode } from "../../../config/src/runtimeFlashblocks.js";
import { resolveFlashblocksBenchmarkMode } from "../../src/utils/benchmarkFlashblocksMode.js";

describe("Flashblocks benchmark mode", () => {
  it("uses the shared parser and sends httpPolling through the HTTP benchmark", () => {
    const subscription = parseFlashblocksSubscriptionMode("httpPolling");

    expect(subscription).toBe("httpPolling");
    expect(resolveFlashblocksBenchmarkMode("wss://stale.example.test", subscription)).toBe(
      "http-poll",
    );
  });

  it("keeps WebSocket modes on the WebSocket benchmark when a URL exists", () => {
    expect(
      resolveFlashblocksBenchmarkMode(
        "wss://flashblocks.example.test",
        parseFlashblocksSubscriptionMode("pendingLogs"),
      ),
    ).toBe("flashblocks-wss");
  });
});
