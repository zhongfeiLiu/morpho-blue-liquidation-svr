export function conciseError(error: unknown) {
  if (error && typeof error === "object" && "shortMessage" in error) {
    return String((error as { shortMessage?: unknown }).shortMessage);
  }

  const message = error instanceof Error ? error.message : String(error);
  return message.replace(
    /\b(https?|wss?):\/\/([^\s/]+)\/v2\/[^\s)]+/gi,
    (_match, protocol: string, host: string) => `${protocol}://${host}/v2/<redacted>`,
  );
}
