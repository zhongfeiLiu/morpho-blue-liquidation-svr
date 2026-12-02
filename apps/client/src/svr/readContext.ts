import { AsyncLocalStorage } from "node:async_hooks";

import type { HttpTransportConfig } from "viem";

import { createRpcFetchWithBodyDeadline } from "../utils/rpcFetchDeadline.js";

const readSignals = new AsyncLocalStorage<AbortSignal>();

/** Only a read-only preparation scope is cancellable. Never wrap signing or submission. */
export function withSvrReadSignal<T>(signal: AbortSignal | undefined, work: () => Promise<T>) {
  signal?.throwIfAborted();
  return signal ? readSignals.run(signal, work) : work();
}

export function createSvrReadFetch(timeoutMs: number): NonNullable<HttpTransportConfig["fetchFn"]> {
  const fetchWithDeadline = createRpcFetchWithBodyDeadline(timeoutMs);
  return (input, init) => {
    const scope = readSignals.getStore();
    const inherited = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    const signal = scope && inherited ? AbortSignal.any([scope, inherited]) : (scope ?? inherited);
    return fetchWithDeadline(input, { ...init, ...(signal ? { signal } : {}) });
  };
}

/** A late read cannot hold a slot, publish state, or schedule the next read. */
export function cancellableRead<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  if (!signal) return work();
  return new Promise<T>((resolve, reject) => {
    const aborted = () => {
      const reason: unknown = signal.reason;
      reject(reason instanceof Error ? reason : new Error("svr-read-aborted"));
    };
    signal.addEventListener("abort", aborted, { once: true });
    Promise.resolve()
      .then(() => {
        signal.throwIfAborted();
        return work();
      })
      .then(resolve, reject)
      .finally(() => {
        signal.removeEventListener("abort", aborted);
      });
  });
}
