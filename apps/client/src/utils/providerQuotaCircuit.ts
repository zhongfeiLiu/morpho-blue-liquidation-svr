import { createTransport, http, type EIP1193RequestFn, type Transport } from "viem";

import { PendingStateRecovery } from "./pendingStateRecovery";
import { createRpcFetchWithBodyDeadline } from "./rpcFetchDeadline";

const TERMINAL_QUOTA_PATTERNS = [
  /monthly capacity limit/i,
  /monthly compute (?:unit )?limit/i,
  /compute units?.{0,32}(?:exceeded|exhausted|limit)/i,
  /\bcu limit\b/i,
  /requests have stopped until the next billing cycle/i,
] as const;

const TRANSIENT_PROVIDER_PATTERNS = [
  /status\s*:?\s*429/i,
  /\bover rate limit\b/i,
  /\btoo many requests\b/i,
  /\brate limit(?:ed| exceeded)?\b/i,
  /\b(?:econnreset|econnrefused|etimedout)\b/i,
  /\bfetch failed\b/i,
  /\bnetwork error\b/i,
  /\brequest timeout\b/i,
  /\brequest (?:timed out|took too long to respond)\b/i,
  /\boperation was aborted due to timeout\b/i,
] as const;

function hasTransientHttpStatus(value: unknown, seen = new Set<unknown>(), depth = 0): boolean {
  if (depth > 5 || value === null || typeof value !== "object" || seen.has(value)) return false;
  seen.add(value);
  const record = value as Record<string, unknown>;
  const status = Number(record.status);
  if (status === 408 || status === 429 || (status >= 500 && status <= 599)) return true;
  return [record.cause, record.error].some((cause) =>
    hasTransientHttpStatus(cause, seen, depth + 1),
  );
}

function collectErrorText(value: unknown, seen = new Set<unknown>(), depth = 0): string[] {
  if (depth > 5 || value === null || value === undefined || seen.has(value)) return [];
  if (typeof value === "string") return [value];
  if (typeof value === "number" || typeof value === "boolean") return [String(value)];
  if (typeof value !== "object") return [];

  seen.add(value);
  const record = value as Record<string, unknown>;
  const text: string[] = [];
  for (const key of [
    "message",
    "details",
    "shortMessage",
    "reason",
    "status",
    "code",
    "error",
    "cause",
  ]) {
    if (key in record) text.push(...collectErrorText(record[key], seen, depth + 1));
  }
  return text;
}

/** Distinguishes a monthly hard stop from ordinary, temporary HTTP 429s. */
export function isTerminalProviderQuotaError(value: unknown) {
  const text = collectErrorText(value).join(" ");
  return TERMINAL_QUOTA_PATTERNS.some((pattern) => pattern.test(text));
}

/** Errors for which a short public-endpoint cooldown is safer than hammering. */
export function isTransientProviderError(value: unknown) {
  if (isTerminalProviderQuotaError(value)) return false;
  const text = collectErrorText(value).join(" ");
  return (
    hasTransientHttpStatus(value) ||
    TRANSIENT_PROVIDER_PATTERNS.some((pattern) => pattern.test(text))
  );
}

export class ProviderQuotaCircuit {
  readonly pendingStateRecovery = new PendingStateRecovery();
  private openedAt?: number;
  private listeners = new Set<() => void>();

  get isOpen() {
    return this.openedAt !== undefined;
  }

  tripIfTerminal(value: unknown) {
    if (!isTerminalProviderQuotaError(value)) return false;
    if (this.openedAt !== undefined) return true;
    this.openedAt = Date.now();
    console.error(
      "[ProviderQuotaCircuit] terminal monthly quota detected; primary RPC is disabled for the remainder of this process",
    );
    for (const listener of this.listeners) listener();
    return true;
  }

  onOpen(listener: () => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  snapshot() {
    return {
      open: this.isOpen,
      openedAt: this.openedAt,
      reason: this.isOpen ? "monthly-provider-quota" : undefined,
      pendingStateFallback: this.pendingStateRecovery.snapshot(),
    };
  }
}

/**
 * Uses the paired Flashblocks HTTP endpoint until its monthly quota is known
 * to be exhausted, then permanently moves this process to the public HTTP
 * endpoint. Ordinary rate limits use the fallback only for an exponentially
 * bounded cooldown, so the process can regain the preconfirmation endpoint
 * without retrying it on every request.
 */
export function quotaAwareHttp(
  primaryUrl: string,
  publicFallbackUrl: string | undefined,
  circuit: ProviderQuotaCircuit,
): Transport {
  return ({ chain, timeout }) => {
    const requestTimeoutMs = timeout ?? 10_000;
    const primary = http(primaryUrl, {
      retryCount: 0,
      fetchFn: createRpcFetchWithBodyDeadline(requestTimeoutMs),
    })({ chain, retryCount: 0, timeout });
    const fallback =
      publicFallbackUrl && publicFallbackUrl !== primaryUrl
        ? http(publicFallbackUrl, {
            retryCount: 1,
            fetchFn: createRpcFetchWithBodyDeadline(requestTimeoutMs),
          })({ chain, retryCount: 1, timeout })
        : undefined;
    circuit.pendingStateRecovery.configureFallback(fallback !== undefined);
    let primaryCooldownUntil = 0;
    let transientFailures = 0;
    const request = (async (args: Parameters<EIP1193RequestFn>[0]) => {
      if (circuit.isOpen) {
        if (!fallback) {
          throw new Error("Primary RPC monthly quota is exhausted and no fallback is configured");
        }
        return fallback.request(args as never);
      }
      if (fallback && (circuit.pendingStateRecovery.active || Date.now() < primaryCooldownUntil)) {
        return fallback.request(args as never);
      }

      try {
        const result = await primary.request(args as never);
        transientFailures = 0;
        primaryCooldownUntil = 0;
        return result;
      } catch (error) {
        if (circuit.tripIfTerminal(error)) {
          if (!fallback) throw error;
          return fallback.request(args as never);
        }
        if (fallback && isTransientProviderError(error)) {
          transientFailures++;
          const cooldownMs = Math.min(60_000, 5_000 * 2 ** Math.min(4, transientFailures - 1));
          primaryCooldownUntil = Date.now() + cooldownMs;
          return fallback.request(args as never);
        }
        throw error;
      }
    }) as EIP1193RequestFn;

    return createTransport(
      {
        key: "quota-aware-http",
        name: "Quota-aware HTTP",
        type: "quota-aware-http",
        retryCount: 0,
        request,
      },
      { circuit, publicFallbackConfigured: fallback !== undefined },
    );
  };
}
