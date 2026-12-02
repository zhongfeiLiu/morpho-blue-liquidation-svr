/**
 * A successful HTTP response can still contain unusable pending state.
 * Only scanner-validated metadata failures qualify; contract reverts must not.
 */
export class UnusablePendingStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnusablePendingStateError";
  }
}

/** Shared by the scanner and its read transport, never the signing/broadcast path. */
export class PendingStateRecovery {
  private fallbackConfigured = false;
  private fallbackUntilMs = 0;
  private recoveries = 0;

  constructor(
    private readonly cooldownMs = 30_000,
    private readonly now = () => performance.now(),
  ) {}

  configureFallback(configured: boolean) {
    this.fallbackConfigured = configured;
  }

  get active() {
    return this.fallbackConfigured && this.now() < this.fallbackUntilMs;
  }

  recover() {
    if (!this.fallbackConfigured || this.active) return false;
    this.fallbackUntilMs = this.now() + this.cooldownMs;
    this.recoveries++;
    return true;
  }

  snapshot() {
    return {
      active: this.active,
      recoveries: this.recoveries,
      cooldownRemainingMs: this.active ? Math.max(0, this.fallbackUntilMs - this.now()) : 0,
    };
  }
}

/**
 * Retry the complete read once after changing the shared transport route.
 * Never merge results from different providers or weaken the validation.
 */
export async function readValidatedPendingState<T>(
  read: () => Promise<T>,
  validate: (result: T) => void,
  recover?: () => boolean,
): Promise<T> {
  try {
    const result = await read();
    validate(result);
    return result;
  } catch (error) {
    if (!(error instanceof UnusablePendingStateError) || !recover?.()) throw error;
  }
  const result = await read();
  validate(result);
  return result;
}
