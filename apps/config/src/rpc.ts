export function resolveRpcUrl(
  chainId: number,
  configuredRpcUrl: string | undefined,
  defaultRpcUrl: string | undefined,
) {
  const rpcUrl = configuredRpcUrl ?? defaultRpcUrl;
  if (!rpcUrl) throw new Error(`No RPC URL found for chainId ${chainId}`);

  let parsedRpcUrl: URL;
  try {
    parsedRpcUrl = new URL(rpcUrl);
  } catch {
    throw new Error(`Invalid RPC URL for chainId ${chainId}`);
  }

  if (configuredRpcUrl === undefined) {
    // Only the host is safe to log: provider paths, queries, and credentials
    // commonly contain API keys.
    console.warn(
      `[config][RPC fallback] RPC_URL_${chainId} is not set; using chain default host=${parsedRpcUrl.host}`,
    );
  }
  return rpcUrl;
}
