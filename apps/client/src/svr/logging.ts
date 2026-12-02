/** Never serialize viem errors: they can contain RPC credentials, calldata or signatures. */
export function safeError(error: unknown): string {
  if (!(error instanceof Error)) return "UnknownError";
  if (
    error.constructor === Error &&
    /^[A-Za-z0-9 _():;.,/-]{1,160}$/.test(error.message) &&
    !/https?:|wss?:|0x[a-fA-F0-9]{32}/.test(error.message)
  )
    return error.message;
  return error.name.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 64) || "Error";
}
