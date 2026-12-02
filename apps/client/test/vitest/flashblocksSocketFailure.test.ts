import type { FlashblocksConfig } from "@morpho-blue-liquidation-bot/config";
import { afterEach, describe, expect, it, vi } from "vitest";

import { FlashblocksRaceRunner } from "../../src/flashblocks.js";

class NoisyWebSocket {
  static instances: NoisyWebSocket[] = [];

  onopen?: () => void;
  onerror?: () => void;
  onclose?: (event: { reason?: unknown }) => void;
  onmessage?: (event: { data: string }) => void;
  closeCalls = 0;

  constructor(readonly url: string) {
    NoisyWebSocket.instances.push(this);
  }

  send(_payload: string) {}

  close() {
    this.closeCalls++;
  }
}

const config: FlashblocksConfig = {
  enabled: true,
  wsUrl: "wss://quota.example.invalid",
  pendingRpcUrl: "https://quota.example.invalid",
  fallbackRpcUrl: "https://mainnet-preconf.base.org",
  wsSubscription: "pendingLogs",
  candidateMaxHealthFactor: 1.1,
  candidateRefreshMs: 300_000,
  maxCandidates: 50,
  minScanIntervalMs: 100,
  idleScanIntervalMs: 60_000,
  armedScanIntervalMs: 5_000,
  armedMaxHealthFactor: 1.03,
  armedDurationMs: 30_000,
  priceCacheMs: 300_000,
  priorityFeeMultiplier: 2,
  minPriorityFeeGwei: 0.0005,
  maxPriorityFeeGwei: 0.25,
  broadcastRpcUrls: [],
  broadcastTimeoutMs: 1_500,
};

afterEach(() => {
  vi.restoreAllMocks();
  NoisyWebSocket.instances = [];
});

describe("Flashblocks WebSocket failure guard", () => {
  it("logs and closes only once when one socket emits an error storm", async () => {
    const originalDescriptor = Object.getOwnPropertyDescriptor(globalThis, "WebSocket");
    Object.defineProperty(globalThis, "WebSocket", {
      configurable: true,
      writable: true,
      value: NoisyWebSocket,
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const scanner = {
      start: vi.fn(async () => undefined),
      stop: vi.fn(),
      getPendingLogFilters: vi.fn(() => []),
      getCandidateCacheAgeMs: vi.fn(() => 0),
      scanPending: vi.fn(async () => ({
        positions: [],
        metrics: { candidates: 0, positionsRead: 0, liquidatable: 0, readMs: 0 },
      })),
    };
    const bot = {
      warmFastPath: vi.fn(async () => undefined),
      warmFeeQuote: vi.fn(async () => undefined),
      runPositions: vi.fn(async () => undefined),
    };
    const runner = new FlashblocksRaceRunner(
      "[test] ",
      {} as unknown as ConstructorParameters<typeof FlashblocksRaceRunner>[1],
      scanner as unknown as ConstructorParameters<typeof FlashblocksRaceRunner>[2],
      bot as unknown as ConstructorParameters<typeof FlashblocksRaceRunner>[3],
      config,
    );

    try {
      await runner.start();
      const socket = NoisyWebSocket.instances[0];
      expect(socket).toBeDefined();

      for (let index = 0; index < 100; index++) socket?.onerror?.();

      expect(socket?.closeCalls).toBe(1);
      expect(
        errorSpy.mock.calls.filter((call) => String(call[0]).includes("WebSocket transport error")),
      ).toHaveLength(1);
    } finally {
      runner.stop();
      if (originalDescriptor) Object.defineProperty(globalThis, "WebSocket", originalDescriptor);
      else Reflect.deleteProperty(globalThis, "WebSocket");
    }
  });
});
