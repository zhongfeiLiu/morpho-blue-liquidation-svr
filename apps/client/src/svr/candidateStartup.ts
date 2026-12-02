import { safeError } from "./logging.js";
import { cancellableRead } from "./readContext.js";

export class CandidateHttpError extends Error {
  constructor(readonly status: number) {
    super("candidate-api-http");
    this.name = "CandidateHttpError";
  }
}

const TRANSIENT_CODES = new Set([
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
export function isCandidateStartupRetryable(error: unknown): boolean {
  if (error instanceof CandidateHttpError)
    return [408, 429, 500, 502, 503, 504].includes(error.status);
  if (!(error instanceof Error)) return false;
  if (error.name === "TimeoutError") return true;
  const value = error as Error & { code?: unknown; cause?: { code?: unknown } };
  const code = value.code ?? value.cause?.code;
  // Do not retry arbitrary TypeError/programming or GraphQL/data errors.
  return typeof code === "string" && TRANSIENT_CODES.has(code);
}

export interface CandidateRefreshOptions {
  timeoutMs: number;
  signal: AbortSignal;
}

/** Startup-only bounded reads, not an auction retry or a live auto-restart. */
export async function loadInitialCandidates(
  refresh: (options: CandidateRefreshOptions) => Promise<void>,
  options: {
    signal: AbortSignal;
    stopRequested: () => boolean;
    onStop: () => void;
    log: (event: string, detail: unknown) => void;
  },
) {
  const local = new AbortController();
  const signal = AbortSignal.any([options.signal, local.signal]);
  const checkStop = () => {
    if (!signal.aborted && options.stopRequested()) {
      local.abort(new Error("svr-stopped"));
      options.onStop();
    }
  };
  const active = () => {
    checkStop();
    signal.throwIfAborted();
  };
  const poll = setInterval(checkStop, 100);
  const sleep = async (ms: number) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await cancellableRead(
        () =>
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, ms);
          }),
        signal,
      );
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };
  try {
    for (let attempt = 1; attempt <= 3; attempt++) {
      active();
      const deadline = new AbortController();
      const attemptSignal = AbortSignal.any([signal, deadline.signal]);
      const timer = setTimeout(() => {
        deadline.abort(
          new DOMException("Initial candidate read deadline exceeded", "TimeoutError"),
        );
      }, 10000);
      const started = Date.now();
      let retry = false;
      try {
        options.log("startup-candidates-attempt", {
          stage: "candidate-loading",
          attempt,
          maxAttempts: 3,
          timeoutMs: 10000,
        });
        await cancellableRead(
          () => refresh({ timeoutMs: 10000, signal: attemptSignal }),
          attemptSignal,
        );
        active();
        options.log("startup-candidates-ready", {
          stage: "candidate-loading",
          attempt,
          elapsedMs: Date.now() - started,
        });
        return;
      } catch (error) {
        active(); // Cancellation must never turn into a retry.
        retry = attempt < 3 && isCandidateStartupRetryable(error);
        options.log("startup-candidates-failed", {
          stage: "candidate-loading",
          attempt,
          elapsedMs: Date.now() - started,
          reason: safeError(error),
          status: error instanceof CandidateHttpError ? error.status : undefined,
          retrying: retry,
          backoffMs: retry ? attempt * 1000 : 0,
        });
        if (!retry) throw error;
      } finally {
        clearTimeout(timer);
      }
      if (retry) await sleep(attempt * 1000);
    }
  } finally {
    clearInterval(poll);
  }
}
