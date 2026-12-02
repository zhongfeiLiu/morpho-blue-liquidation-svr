import {
  BASE_CHAIN_ID,
  runtimeFlashblocksConfig,
  runtimeSafetyConfig,
} from "@morpho-blue-liquidation-bot/config";
import { MorphoApiDataProvider } from "@morpho-blue-liquidation-bot/data-providers";
import { createWalletClient, http } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { base } from "viem/chains";

import { buildPendingLogSubscriptionRequests, PendingCandidateScanner } from "./flashblocks";

async function main() {
  const config = runtimeFlashblocksConfig(BASE_CHAIN_ID);
  const safety = runtimeSafetyConfig(BASE_CHAIN_ID);
  if (!config.wsUrl || !config.pendingRpcUrl) {
    throw new Error("Flashblocks WSS and paired HTTP endpoints are required");
  }
  if (config.wsSubscription !== "pendingLogs") {
    throw new Error("Preflight requires FLASHBLOCKS_WSS_SUBSCRIPTION=pendingLogs");
  }

  const client = createWalletClient({
    chain: base,
    account: privateKeyToAccount(generatePrivateKey()),
    transport: http(config.pendingRpcUrl, { retryCount: 0, timeout: 10_000 }),
  });
  const scanner = new PendingCandidateScanner(
    "[preflight] ",
    BASE_CHAIN_ID,
    client,
    new MorphoApiDataProvider(),
    safety.marketIds,
    config,
  );
  await scanner.start();
  const scan = await scanner.scanPending();
  const requests = buildPendingLogSubscriptionRequests(scanner.getPendingLogFilters());
  if (requests.length === 0) throw new Error("No pendingLogs filters were derived");

  await new Promise<void>((resolve, reject) => {
    const NativeWebSocket = (globalThis as any).WebSocket;
    if (typeof NativeWebSocket !== "function") {
      reject(new Error("WebSocket is unavailable in this Node runtime"));
      return;
    }
    const ws = new NativeWebSocket(config.wsUrl!);
    const acknowledged = new Set<number>();
    const timeout = setTimeout(() => {
      ws.close();
      reject(new Error(`pendingLogs ACK timeout (${acknowledged.size}/${requests.length})`));
    }, 10_000);

    const close = () => {
      clearTimeout(timeout);
      ws.close();
    };
    ws.onopen = () => {
      requests.forEach((request) => ws.send(JSON.stringify(request)));
    };
    ws.onerror = () => {
      close();
      reject(new Error("Flashblocks WebSocket transport error"));
    };
    ws.onmessage = (event: any) => {
      let payload: unknown;
      try {
        payload = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (typeof payload !== "object" || payload === null) return;
      if ("error" in payload) {
        close();
        reject(new Error("pendingLogs subscription rejected"));
        return;
      }
      const id = (payload as { id?: unknown }).id;
      if (typeof id !== "number" || !("result" in payload)) return;
      acknowledged.add(id);
      if (acknowledged.size === requests.length) {
        close();
        console.log(
          JSON.stringify({
            pendingLogsAck: `${acknowledged.size}/${requests.length}`,
            filters: requests.length,
            candidates: scan.metrics.candidates,
            positionsRead: scan.metrics.positionsRead,
            minimumHealthFactor: scan.metrics.minimumHealthFactor,
            pendingReadMs: Number(scan.metrics.readMs.toFixed(1)),
          }),
        );
        resolve();
      }
    };
  });
  scanner.stop();
}

void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
