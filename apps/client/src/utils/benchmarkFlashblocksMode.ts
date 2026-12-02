import type { FlashblocksSubscriptionMode } from "@morpho-blue-liquidation-bot/config";

export type FlashblocksBenchmarkMode = "http-poll" | "flashblocks-wss";

export function resolveFlashblocksBenchmarkMode(
  wsUrl: string | undefined,
  subscription: FlashblocksSubscriptionMode,
): FlashblocksBenchmarkMode {
  // An explicitly configured HTTP-only production profile must not be
  // redirected into the WebSocket benchmark merely because a stale WSS URL
  // remains present in the environment.
  return !wsUrl || subscription === "httpPolling" ? "http-poll" : "flashblocks-wss";
}
