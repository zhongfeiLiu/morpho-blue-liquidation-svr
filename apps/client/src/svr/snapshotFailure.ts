export type SnapshotStage = "head" | "snapshot-state" | "snapshot-validate" | "borrow-rate";
export type SnapshotFailureKind =
  | "rate-limited"
  | "timeout"
  | "network"
  | "contract"
  | "validation"
  | "stopped"
  | "unknown";
const NAMES = new Set([
  "Error",
  "TypeError",
  "AbortError",
  "TimeoutError",
  "HttpRequestError",
  "RpcRequestError",
  "ContractFunctionExecutionError",
  "CallExecutionError",
  "ContractFunctionRevertedError",
  "ContractFunctionZeroDataError",
  "ExecutionRevertedError",
  "InvalidInputRpcError",
  "InternalRpcError",
  "UnknownRpcError",
  "LimitExceededRpcError",
  "ResourceUnavailableRpcError",
]);
const NETWORK_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "EAI_AGAIN",
  "ENETUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_SOCKET",
]);
const LOCAL_REASONS = new Set([
  "snapshot-read-deadline",
  "svr-stopped",
  "chain-head-stale",
  "candidate-cache-stale",
  "oracle-market-mapping-changed",
  "unsupported-oracle-price-scale",
  "snapshot-result-length",
]);
export interface SnapshotFailure {
  reason: string;
  kind: SnapshotFailureKind;
  causes: string[];
  status?: number;
  rpcCode?: number;
  retryAfterMs?: number;
}

/** Never expose raw messages, URLs, headers, RPC bodies, calldata or signatures. */
export function classifySnapshotFailure(error: unknown, now = Date.now()): SnapshotFailure {
  const causes: string[] = [];
  const seen = new Set<object>();
  let value = error,
    status: number | undefined,
    rpcCode: number | undefined,
    retryAfterMs: number | undefined;
  let local: string | undefined,
    network = false;
  for (
    let depth = 0;
    depth < 8 && value && typeof value === "object" && !seen.has(value);
    depth++
  ) {
    seen.add(value);
    const e = value as {
      name?: unknown;
      message?: unknown;
      status?: unknown;
      code?: unknown;
      headers?: unknown;
      cause?: unknown;
    };
    causes.push(typeof e.name === "string" && NAMES.has(e.name) ? e.name : "Error");
    if (typeof e.message === "string" && LOCAL_REASONS.has(e.message)) local = e.message;
    if (typeof e.code === "string" && NETWORK_CODES.has(e.code)) network = true;
    if (typeof e.code === "number" && Number.isSafeInteger(e.code) && Math.abs(e.code) <= 32768)
      rpcCode ??= e.code;
    if (
      typeof e.status === "number" &&
      Number.isInteger(e.status) &&
      e.status >= 100 &&
      e.status <= 599
    )
      status ??= e.status;
    if (e.headers instanceof Headers && (e.status === 429 || e.status === 503)) {
      const header = e.headers.get("retry-after")?.trim();
      if (header) {
        const delay = /^\d+(?:\.\d+)?$/.test(header)
          ? Number(header) * 1000
          : /^[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(header)
            ? Date.parse(header) - now
            : NaN;
        if (Number.isFinite(delay) && delay >= 0) retryAfterMs = Math.max(retryAfterMs ?? 0, delay);
      }
    }
    value = e.cause;
  }
  const kind: SnapshotFailureKind =
    local === "svr-stopped"
      ? "stopped"
      : status === 429 || rpcCode === -32005
        ? "rate-limited"
        : local === "snapshot-read-deadline" ||
            causes.includes("TimeoutError") ||
            causes.includes("AbortError")
          ? "timeout"
          : network ||
              (status !== undefined && [408, 500, 502, 503, 504].includes(status)) ||
              (status === undefined && causes.includes("HttpRequestError"))
            ? "network"
            : causes.some((x) =>
                  [
                    "ContractFunctionRevertedError",
                    "ContractFunctionZeroDataError",
                    "ExecutionRevertedError",
                  ].includes(x),
                )
              ? "contract"
              : local
                ? "validation"
                : "unknown";
  return {
    reason: local ?? causes[0] ?? "UnknownError",
    kind,
    causes,
    ...(status === undefined ? {} : { status }),
    ...(rpcCode === undefined ? {} : { rpcCode }),
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
  };
}

export interface SnapshotFailureDetail extends SnapshotFailure {
  stage: SnapshotStage;
  elapsedMs: number;
  backoffMs: number;
  nextRetryAt?: string;
  retryAfterBeyondSession: boolean;
}
export class SnapshotRefreshError extends Error {
  constructor(
    readonly detail: SnapshotFailureDetail,
    cause: unknown,
  ) {
    super(detail.reason, { cause });
    this.name = "SnapshotRefreshError";
  }
}
export function snapshotFailureDetails(error: unknown): SnapshotFailure | SnapshotFailureDetail {
  return error instanceof SnapshotRefreshError ? error.detail : classifySnapshotFailure(error);
}

/** Timestamp gate only: no sleeping promise, retry timer, request, or held warming lock. */
export function snapshotBackoff(
  failure: SnapshotFailure,
  failures: number,
  now: number,
  sessionEndsAt: number,
) {
  const transient = ["rate-limited", "timeout", "network"].includes(failure.kind);
  const base = transient
    ? Math.min(
        10000,
        (failure.kind === "rate-limited" ? 2000 : 1000) *
          2 ** Math.min(4, Math.max(0, failures - 1)),
      )
    : 0;
  const requested = transient ? Math.max(base, failure.retryAfterMs ?? 0) : 0;
  const remaining = Math.max(0, sessionEndsAt - now);
  const backoffMs = Math.min(requested, remaining);
  return {
    backoffMs,
    nextWarmAt: now + backoffMs,
    retryAfterBeyondSession: (failure.retryAfterMs ?? 0) > remaining,
  };
}
