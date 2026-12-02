/** A local cutoff of read-only work, not an arbitrary application failure. */
export class ReadDeadlineError extends Error {
  constructor(
    readonly label: string,
    readonly timeoutMs: number,
  ) {
    super(`${label} exceeded ${timeoutMs}ms`);
    this.name = "ReadDeadlineError";
  }
}

/**
 * Bound read-only work even when a provider never settles. Callers must write
 * caches AFTER awaiting this promise so late values cannot overwrite fresh
 * state. This does not cancel network I/O; never wrap signing or broadcasting.
 */
export async function withReadDeadline<T>(
  read: () => T | PromiseLike<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new ReadDeadlineError(label, timeoutMs));
    }, timeoutMs);
  });
  try {
    return await Promise.race([read(), timeout]);
  } finally {
    clearTimeout(timer);
  }
}
