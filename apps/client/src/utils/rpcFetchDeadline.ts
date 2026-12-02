import type { HttpTransportConfig } from "viem";

type RpcFetch = NonNullable<HttpTransportConfig["fetchFn"]>;

/**
 * viem's HTTP timeout currently ends when fetch returns response headers, before
 * its response.json()/text() await. This independent signal stays attached to
 * the response body, preventing an unfinished body from pinning shared reads.
 * It does not retry, consume/clone the body, or reinterpret submission outcomes.
 */
export function createRpcFetchWithBodyDeadline(
  timeoutMs: number,
  fetchImplementation: RpcFetch = globalThis.fetch,
): RpcFetch {
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647) {
    throw new Error("RPC body deadline must be a positive integer within the timer range");
  }
  return (input, init) => {
    const inheritedSignal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    // Create this per request, never once per transport. Do not cancel the
    // timer after headers: subsequent body reads must retain the same deadline.
    const deadlineSignal = AbortSignal.timeout(timeoutMs);
    const signal = inheritedSignal
      ? AbortSignal.any([inheritedSignal, deadlineSignal])
      : deadlineSignal;
    return fetchImplementation(input, { ...init, signal });
  };
}
