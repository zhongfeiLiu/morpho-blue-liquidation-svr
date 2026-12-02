import { ReadDeadlineError } from "./readDeadline";

const DEFAULT_INITIAL_RETRY_DELAY_MS = 1_000;
const DEFAULT_MAX_RETRY_DELAY_MS = 60_000;

const TRANSIENT_STARTUP_PATTERNS = [
  /\b(?:timeout|timed out)\b/i,
  /request took too long to respond/i,
  /\b(?:aborterror|socketclosederror)\b/i,
  /\b(?:econnreset|econnrefused|etimedout|ehostunreach|enetunreach|eai_again|epipe)\b/i,
  /\bfetch failed\b/i,
  /\bnetwork error\b/i,
  /\bsocket hang up\b/i,
  /\b(?:socket|connection) (?:was )?(?:closed|reset|refused)\b/i,
  /\btemporarily unavailable\b/i,
  /\b(?:too many requests|rate limit(?:ed| exceeded)?)\b/i,
] as const;

function collectErrorText(value: unknown, seen = new Set<unknown>(), depth = 0): string[] {
  if (depth > 6 || value === null || value === undefined || seen.has(value)) return [];
  if (typeof value === "string") return [value];
  if (typeof value === "number" || typeof value === "boolean") return [String(value)];
  if (typeof value !== "object") return [];

  seen.add(value);
  const record = value as Record<string, unknown>;
  const text: string[] = [];
  for (const key of [
    "name",
    "message",
    "details",
    "shortMessage",
    "reason",
    "code",
    "error",
    "cause",
  ]) {
    if (key in record) text.push(...collectErrorText(record[key], seen, depth + 1));
  }
  return text;
}

function findHttpStatus(value: unknown, seen = new Set<unknown>(), depth = 0): number | undefined {
  if (depth > 6 || value === null || value === undefined || seen.has(value)) return undefined;
  if (typeof value !== "object") return undefined;

  seen.add(value);
  const record = value as Record<string, unknown>;
  const rawStatus = record.status ?? record.statusCode;
  const status = typeof rawStatus === "string" ? Number(rawStatus) : rawStatus;
  if (typeof status === "number" && Number.isInteger(status)) return status;

  for (const key of ["response", "error", "cause"]) {
    if (!(key in record)) continue;
    const nested = findHttpStatus(record[key], seen, depth + 1);
    if (nested !== undefined) return nested;
  }
  return undefined;
}

function findHttpStatusInText(text: string) {
  const match = /\b(?:http(?:\/\d(?:\.\d)?)?|status(?:\s+code)?)\s*[:=]?\s*(\d{3})\b/i.exec(text);
  if (!match?.[1]) return undefined;
  const status = Number(match[1]);
  return Number.isInteger(status) ? status : undefined;
}

function isRetryableHttpStatus(status: number) {
  return status === 408 || status === 425 || status === 429 || (status >= 500 && status <= 599);
}

/**
 * Retry only errors that carry concrete evidence of a temporary transport or
 * upstream-server failure. Unknown errors remain fatal so bad credentials and
 * invalid safety configuration cannot be hidden in an endless retry loop.
 */
export function isTransientStartupError(error: unknown) {
  if (error instanceof ReadDeadlineError) return true;
  const status = findHttpStatus(error);
  if (status !== undefined) return isRetryableHttpStatus(status);

  const text = collectErrorText(error).join(" ");
  const textStatus = findHttpStatusInText(text);
  if (textStatus !== undefined) return isRetryableHttpStatus(textStatus);
  return TRANSIENT_STARTUP_PATTERNS.some((pattern) => pattern.test(text));
}

export function startupRetryDelayMs(
  consecutiveFailure: number,
  initialDelayMs = DEFAULT_INITIAL_RETRY_DELAY_MS,
  maxDelayMs = DEFAULT_MAX_RETRY_DELAY_MS,
) {
  if (!Number.isInteger(consecutiveFailure) || consecutiveFailure < 1) {
    throw new Error("consecutiveFailure must be a positive integer");
  }
  if (!Number.isFinite(initialDelayMs) || initialDelayMs <= 0) {
    throw new Error("initialDelayMs must be positive");
  }
  if (!Number.isFinite(maxDelayMs) || maxDelayMs < initialDelayMs) {
    throw new Error("maxDelayMs must be at least initialDelayMs");
  }

  return Math.min(maxDelayMs, initialDelayMs * 2 ** Math.min(30, consecutiveFailure - 1));
}

export interface StartupSequenceOptions {
  launch: () => Promise<unknown>;
  startHealthServer: () => Promise<unknown>;
  onRetry: (error: unknown, consecutiveFailure: number, delayMs: number) => void;
  onHealthServerError: (error: unknown) => void;
  sleep?: (delayMs: number) => Promise<void>;
  initialRetryDelayMs?: number;
  maxRetryDelayMs?: number;
}

/** Starts trading first, then attaches the optional diagnostic endpoint. */
export async function runStartupSequence(options: StartupSequenceOptions) {
  const sleep =
    options.sleep ??
    ((delayMs: number) => new Promise<void>((resolve) => setTimeout(resolve, delayMs)));
  let consecutiveFailures = 0;

  for (;;) {
    try {
      await options.launch();
      break;
    } catch (error) {
      if (!isTransientStartupError(error)) throw error;
      consecutiveFailures++;
      const delayMs = startupRetryDelayMs(
        consecutiveFailures,
        options.initialRetryDelayMs,
        options.maxRetryDelayMs,
      );
      options.onRetry(error, consecutiveFailures, delayMs);
      await sleep(delayMs);
    }
  }

  try {
    await options.startHealthServer();
  } catch (error) {
    // The HTTP server is diagnostic-only. Trading is already running and must
    // survive EADDRINUSE or other listener failures.
    options.onHealthServerError(error);
  }
}
