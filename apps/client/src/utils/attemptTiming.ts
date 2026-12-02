type Stage = "route" | "simulation" | "feeQuote" | "totalFee" | "gasBalance" | "sign" | "broadcast";

/** Monotonic per-opportunity timings. Overlapping stage durations are not additive. */
export class AttemptTiming {
  private readonly startedAt = performance.now();
  private readonly stages: Partial<Record<Stage, { calls: number; ms: number; active: number }>> =
    {};

  constructor(private readonly onStageComplete?: (stage: Stage, elapsedMs: number) => void) {}

  async measure<T>(stage: Stage, operation: () => Promise<T>): Promise<T> {
    const entry = (this.stages[stage] ??= { calls: 0, ms: 0, active: 0 });
    const start = performance.now();
    entry.calls++;
    entry.active++;
    try {
      return await operation();
    } finally {
      const elapsedMs = performance.now() - start;
      entry.ms += elapsedMs;
      entry.active--;
      this.onStageComplete?.(stage, Math.round(elapsedMs));
    }
  }

  snapshot() {
    return {
      totalMs: Math.round(performance.now() - this.startedAt),
      stages: Object.fromEntries(
        Object.entries(this.stages).map(([stage, entry]) => [
          stage,
          { ...entry, ms: Math.round(entry.ms) },
        ]),
      ),
    };
  }
}
