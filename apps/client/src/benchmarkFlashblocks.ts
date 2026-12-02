import {
  DEFAULT_BROADCAST_TIMEOUT_MS,
  DEFAULT_FLASHBLOCKS_CANDIDATE_MAX_HF,
  DEFAULT_FLASHBLOCKS_CANDIDATE_REFRESH_MS,
  DEFAULT_FLASHBLOCKS_ARMED_DURATION_MS,
  DEFAULT_FLASHBLOCKS_ARMED_MAX_HF,
  DEFAULT_FLASHBLOCKS_ARMED_SCAN_INTERVAL_MS,
  DEFAULT_FLASHBLOCKS_IDLE_SCAN_INTERVAL_MS,
  DEFAULT_FLASHBLOCKS_MAX_PRIORITY_FEE_GWEI,
  DEFAULT_FLASHBLOCKS_MIN_PRIORITY_FEE_GWEI,
  DEFAULT_FLASHBLOCKS_PRICE_CACHE_MS,
  DEFAULT_FLASHBLOCKS_PRIORITY_FEE_MULTIPLIER,
  parseFlashblocksSubscriptionMode,
} from "@morpho-blue-liquidation-bot/config";
import { MorphoApiDataProvider } from "@morpho-blue-liquidation-bot/data-providers";
import { createPublicClient, createWalletClient, http, webSocket } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { watchBlockNumber } from "viem/actions";
import { base } from "viem/chains";

import {
  buildPendingLogSubscriptionRequests,
  PendingCandidateScanner,
  type PendingScanMetrics,
} from "./flashblocks";
import { resolveFlashblocksBenchmarkMode } from "./utils/benchmarkFlashblocksMode";
import { conciseError } from "./utils/conciseError";

const DEFAULT_MARKET = "0x8793cf302b8ffd655ab97bd1c695dbd967807e8367a65cb2f4edaf1380ba1bda";

function numberEnv(name: string, fallback: number) {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isFinite(value) || value <= 0) throw new Error(`${name} must be positive`);
  return value;
}

function percentile(samples: number[], value: number) {
  if (samples.length === 0) return undefined;
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((value / 100) * sorted.length) - 1)];
}

function summarize(
  mode: "http-poll" | "flashblocks-wss",
  samples: PendingScanMetrics[],
  intervals: number[],
) {
  const scanTimes = samples.map((sample) => sample.readMs);
  const blockReadTimes = samples.flatMap((sample) =>
    sample.blockReadMs === undefined ? [] : [sample.blockReadMs],
  );
  const stateReadTimes = samples.flatMap((sample) =>
    sample.stateReadMs === undefined ? [] : [sample.stateReadMs],
  );
  return {
    mode,
    sampleCount: samples.length,
    candidateCount: samples.at(-1)?.candidates ?? 0,
    positionsRead: samples.at(-1)?.positionsRead ?? 0,
    liquidatable: samples.at(-1)?.liquidatable ?? 0,
    minimumHealthFactor: samples.at(-1)?.minimumHealthFactor,
    scanMs: {
      p50: percentile(scanTimes, 50),
      p95: percentile(scanTimes, 95),
      max: scanTimes.length ? Math.max(...scanTimes) : undefined,
    },
    blockReadMs: {
      p50: percentile(blockReadTimes, 50),
      p95: percentile(blockReadTimes, 95),
    },
    stateReadMs: {
      p50: percentile(stateReadTimes, 50),
      p95: percentile(stateReadTimes, 95),
    },
    headIntervalMs: {
      p50: percentile(intervals, 50),
      p95: percentile(intervals, 95),
    },
    measuredAt: new Date().toISOString(),
  };
}

async function main() {
  const sampleTarget = Math.trunc(numberEnv("BENCHMARK_SAMPLES", 20));
  const maxCandidates = Math.trunc(numberEnv("BENCHMARK_MAX_CANDIDATES", 20));
  const marketIds = (process.env.MARKET_IDS_8453 ?? DEFAULT_MARKET)
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean) as `0x${string}`[];
  const wsUrl = process.env.FLASHBLOCKS_WS_URL_8453?.trim();
  const rpcUrl = process.env.RPC_URL_8453 ?? base.rpcUrls.default.http[0];
  const wssSubscription = parseFlashblocksSubscriptionMode();
  const account = privateKeyToAccount(generatePrivateKey());
  const mode = resolveFlashblocksBenchmarkMode(wsUrl, wssSubscription);
  const scanClient = createWalletClient({
    account,
    chain: base,
    transport: http(rpcUrl, { retryCount: 0, timeout: 10_000 }),
  });
  const scanner = new PendingCandidateScanner(
    "[benchmark] ",
    base.id,
    scanClient,
    new MorphoApiDataProvider(),
    marketIds,
    {
      enabled: mode === "flashblocks-wss" || wssSubscription === "httpPolling",
      wsUrl,
      wsSubscription: wssSubscription,
      candidateMaxHealthFactor: numberEnv(
        "FLASHBLOCKS_CANDIDATE_MAX_HF",
        DEFAULT_FLASHBLOCKS_CANDIDATE_MAX_HF,
      ),
      candidateRefreshMs: DEFAULT_FLASHBLOCKS_CANDIDATE_REFRESH_MS,
      maxCandidates,
      minScanIntervalMs: 0,
      idleScanIntervalMs: DEFAULT_FLASHBLOCKS_IDLE_SCAN_INTERVAL_MS,
      armedScanIntervalMs: DEFAULT_FLASHBLOCKS_ARMED_SCAN_INTERVAL_MS,
      armedMaxHealthFactor: DEFAULT_FLASHBLOCKS_ARMED_MAX_HF,
      armedDurationMs: DEFAULT_FLASHBLOCKS_ARMED_DURATION_MS,
      priceCacheMs: DEFAULT_FLASHBLOCKS_PRICE_CACHE_MS,
      priorityFeeMultiplier: DEFAULT_FLASHBLOCKS_PRIORITY_FEE_MULTIPLIER,
      minPriorityFeeGwei: DEFAULT_FLASHBLOCKS_MIN_PRIORITY_FEE_GWEI,
      maxPriorityFeeGwei: DEFAULT_FLASHBLOCKS_MAX_PRIORITY_FEE_GWEI,
      broadcastRpcUrls: [],
      broadcastTimeoutMs: DEFAULT_BROADCAST_TIMEOUT_MS,
    },
  );

  await scanner.start();
  const samples: PendingScanMetrics[] = [];
  const intervals: number[] = [];

  if (mode === "http-poll") {
    for (let index = 0; index < sampleTarget; index++) {
      samples.push((await scanner.scanPending()).metrics);
      if (index + 1 < sampleTarget) await new Promise((resolve) => setTimeout(resolve, 200));
    }
  } else {
    let lastHeadAt: number | undefined;
    let running = false;
    await new Promise<void>((resolve, reject) => {
      let cleanup = () => {};
      const timeout = setTimeout(
        () => {
          cleanup();
          reject(new Error(`Timed out before receiving ${sampleTarget} Flashblocks heads`));
        },
        Math.max(30_000, sampleTarget * 2_000),
      );

      const onHead = async () => {
        try {
          const receivedAt = performance.now();
          if (lastHeadAt !== undefined) intervals.push(receivedAt - lastHeadAt);
          lastHeadAt = receivedAt;
          if (running) return;

          running = true;
          try {
            samples.push((await scanner.scanPending()).metrics);
            if (samples.length >= sampleTarget) {
              clearTimeout(timeout);
              cleanup();
              resolve();
            }
          } finally {
            running = false;
          }
        } catch (error: unknown) {
          clearTimeout(timeout);
          cleanup();
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      };

      if (
        wssSubscription === "pendingLogs" ||
        wssSubscription === "newFlashblocks" ||
        wssSubscription === "newFlashblockTransactions"
      ) {
        const NativeWebSocket = (globalThis as any).WebSocket;
        if (typeof NativeWebSocket !== "function") {
          clearTimeout(timeout);
          reject(new Error("WebSocket is not available in this runtime"));
          return;
        }
        const ws = new NativeWebSocket(wsUrl);
        cleanup = () => {
          try {
            ws.close();
          } catch {
            // ignore
          }
        };
        ws.onopen = () => {
          ws.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "eth_subscribe",
              params:
                wssSubscription === "pendingLogs"
                  ? (buildPendingLogSubscriptionRequests(scanner.getPendingLogFilters())[0]
                      ?.params ?? ["pendingLogs", {}])
                  : wssSubscription === "newFlashblockTransactions"
                    ? ["newFlashblockTransactions", false]
                    : ["newFlashblocks"],
            }),
          );
        };
        ws.onerror = (event: unknown) => {
          clearTimeout(timeout);
          cleanup();
          reject(event instanceof Error ? event : new Error("WebSocket error"));
        };
        ws.onmessage = async (event: any) => {
          let payload: unknown;
          try {
            payload = JSON.parse(
              typeof event.data === "string" ? event.data : new TextDecoder().decode(event.data),
            );
          } catch {
            return;
          }

          // subscription ack or unrelated messages
          if (
            typeof payload === "object" &&
            payload !== null &&
            (payload as { method?: string }).method !== "eth_subscription"
          ) {
            return;
          }
          await onHead();
        };
      } else {
        const headClient = createPublicClient({
          chain: base,
          transport: webSocket(wsUrl, { reconnect: true, retryCount: 2, timeout: 10_000 }),
        });
        cleanup = watchBlockNumber(headClient, {
          onBlockNumber: () => {
            void onHead().catch((error: unknown) => {
              clearTimeout(timeout);
              cleanup();
              reject(error instanceof Error ? error : new Error(String(error)));
            });
          },
          onError: (error) => {
            clearTimeout(timeout);
            cleanup();
            reject(error);
          },
        });
      }
    });
  }

  scanner.stop();
  console.log(JSON.stringify(summarize(mode, samples, intervals), null, 2));
  // viem keeps the WebSocket transport reconnect loop alive after unsubscribe.
  // This is a bounded CLI benchmark, so terminate after stdout has flushed.
  setImmediate(() => process.exit(0));
}

void main().catch((error: unknown) => {
  console.error(conciseError(error));
  process.exit(1);
});
