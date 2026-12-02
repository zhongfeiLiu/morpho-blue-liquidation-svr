export interface ProviderQuotaSnapshot {
  open: boolean;
}

/**
 * Returns only authority host data; provider credentials commonly live elsewhere in the URL.
 *
 * This runs inside the startup banner, so it must never be able to abort startup:
 * `new URL` throws on an empty or malformed string, and a diagnostic line is not
 * worth losing the trading loop over. Report the shape instead of raising.
 */
export function rpcEndpointHost(url: string | undefined) {
  if (url === undefined) return "none";
  try {
    return new URL(url).host;
  } catch {
    return "invalid";
  }
}

export function isProviderQuotaReady(snapshot: ProviderQuotaSnapshot) {
  return !snapshot.open;
}
