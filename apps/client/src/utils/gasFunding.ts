import { withReadDeadline } from "./readDeadline.js";

export interface GasFundingSnapshot {
  ready: boolean;
  state: "unknown" | "sufficient" | "insufficient" | "stale" | "superseded";
  balanceWei?: string;
  requiredWei: string;
  feeRequirementKnown: boolean;
  checkedAt?: number;
}

/** Read-only gate. Never tops up, signs, or treats a failed read as a zero-cost transaction. */
export class GasFundingGuard {
  private requiredWei = 1n;
  private feeRequirementKnown = false;
  private generation = 0;
  private observation?: GasFundingSnapshot;

  constructor(
    private readonly readBalance: () => Promise<bigint>,
    private readonly now = Date.now,
    private readonly timeoutMs = 5_000,
    private readonly maxAgeMs = 120_000,
  ) {}

  snapshot(): GasFundingSnapshot {
    const observation = this.observation;
    if (!observation) {
      return {
        ready: false,
        state: "unknown",
        requiredWei: this.requiredWei.toString(),
        feeRequirementKnown: this.feeRequirementKnown,
      };
    }
    const age = this.now() - observation.checkedAt!;
    if (age < 0 || age > this.maxAgeMs) {
      return { ...observation, ready: false, state: "stale" };
    }
    return { ...observation };
  }

  /** Hot path: reuse a recent observation, changing only the local requirement. */
  cachedCheck(requiredWei: bigint): GasFundingSnapshot {
    if (typeof requiredWei !== "bigint" || requiredWei <= 0n)
      throw new Error("gas funding requirement must be positive");
    this.requiredWei = requiredWei;
    this.feeRequirementKnown = true;
    const observed = this.snapshot();
    const age = observed.checkedAt === undefined ? Infinity : this.now() - observed.checkedAt;
    if (observed.balanceWei === undefined || observed.state === "stale" || age < 0 || age >= 30_000)
      return {
        ...observed,
        ready: false,
        state: "stale",
        requiredWei: requiredWei.toString(),
      };
    const ready = BigInt(observed.balanceWei) >= requiredWei;
    const result: GasFundingSnapshot = {
      ...observed,
      ready,
      state: ready ? "sufficient" : "insufficient",
      requiredWei: requiredWei.toString(),
      feeRequirementKnown: true,
    };
    this.observation = result;
    ++this.generation;
    return result;
  }

  async check(requiredWei?: bigint, preserveCachedBalance = false): Promise<GasFundingSnapshot> {
    if (requiredWei !== undefined) {
      if (typeof requiredWei !== "bigint" || requiredWei <= 0n) {
        throw new Error("gas funding requirement must be a positive bigint");
      }
      this.requiredWei = requiredWei;
      this.feeRequirementKnown = true;
    }
    const requirement = this.requiredWei;
    const known = this.feeRequirementKnown;
    const generation = ++this.generation;
    // Do not keep reporting success from a cheaper attempt while its new,
    // higher requirement is being checked.
    // Fast-path background refresh may reuse an unexpired observation. A new
    // transaction requirement still invalidates readiness until its read finishes.
    if (!preserveCachedBalance || requiredWei !== undefined) this.observation = undefined;
    let result: GasFundingSnapshot;
    try {
      const balance = await withReadDeadline(this.readBalance, this.timeoutMs, "gas balance read");
      if (typeof balance !== "bigint" || balance < 0n) throw new Error("invalid gas balance");
      const covered = balance >= requirement;
      const ready = known && covered;
      result = {
        ready,
        state: !covered ? "insufficient" : known ? "sufficient" : "unknown",
        balanceWei: balance.toString(),
        requiredWei: requirement.toString(),
        feeRequirementKnown: known,
        checkedAt: this.now(),
      };
    } catch {
      result = {
        ready: false,
        state: "unknown",
        requiredWei: requirement.toString(),
        feeRequirementKnown: known,
        checkedAt: this.now(),
      };
    }
    // A slow background read may not overwrite a newer per-transaction check.
    if (generation !== this.generation) {
      return { ...result, ready: false, state: "superseded" };
    }
    this.observation = result;
    return result;
  }
}
