import { randomUUID } from "node:crypto";
import { lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { isAbsolute } from "node:path";

export const POSITION_FAILURE_DELAYS_MS = [300_000, 1_800_000, 86_400_000] as const;
interface FailureRecord {
  failures: number;
  blockedUntil: number;
  hashes: string[];
}

/** Confirmed reverts only. A clock tick, new block, or restart never clears the streak. */
export class PositionFailureBackoff {
  private records: Record<string, FailureRecord> = {};
  private storageHealthy = true;
  constructor(
    private readonly file?: string,
    private readonly now = () => Date.now(),
  ) {
    if (!file) return;
    if (!isAbsolute(file)) throw new Error("position failure state path must be absolute");
    try {
      const st = lstatSync(file);
      if (!st.isFile() || st.size > 2_000_000) throw new Error("invalid position failure state");
      const data = JSON.parse(readFileSync(file, "utf8")) as {
        version: number;
        records: Record<string, FailureRecord>;
      };
      if (
        data.version !== 1 ||
        !data.records ||
        typeof data.records !== "object" ||
        Array.isArray(data.records)
      )
        throw new Error("invalid position failure state");
      for (const [key, r] of Object.entries(data.records)) {
        if (
          !/^0x[0-9a-f]{64}:0x[0-9a-f]{40}$/.test(key) ||
          !r ||
          !Number.isSafeInteger(r.failures) ||
          r.failures < 1 ||
          !Number.isSafeInteger(r.blockedUntil) ||
          r.blockedUntil < 0 ||
          !Array.isArray(r.hashes) ||
          !r.hashes.length ||
          r.hashes.length > 32 ||
          r.hashes.some((h) => typeof h !== "string" || !/^0x[0-9a-f]{64}$/.test(h))
        )
          throw new Error("invalid position failure record");
      }
      this.records = data.records;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT")
        throw new Error("position failure state unreadable; refusing to forget prior failures");
    }
  }
  private key(market: string, borrower: string) {
    return `${market.toLowerCase()}:${borrower.toLowerCase()}`;
  }
  ready(market: string, borrower: string) {
    return (
      this.storageHealthy &&
      (this.records[this.key(market, borrower)]?.blockedUntil ?? 0) <= this.now()
    );
  }
  failed(market: string, borrower: string, hash: string) {
    const key = this.key(market, borrower),
      normalized = hash.toLowerCase();
    if (!/^0x[0-9a-f]{64}:0x[0-9a-f]{40}$/.test(key) || !/^0x[0-9a-f]{64}$/.test(normalized))
      throw new Error("invalid position failure identity");
    const old = this.records[key];
    if (old?.hashes.includes(normalized)) return { ...old, storageHealthy: this.storageHealthy };
    const failures = Math.min((old?.failures ?? 0) + 1, 1_000_000);
    const delay = POSITION_FAILURE_DELAYS_MS[Math.min(failures - 1, 2)]!;
    const record = {
      failures,
      blockedUntil: Math.max(old?.blockedUntil ?? 0, this.now() + delay),
      hashes: [...(old?.hashes ?? []), normalized].slice(-32),
    };
    this.records[key] = record;
    this.persist();
    return { ...record, storageHealthy: this.storageHealthy };
  }
  clear(market: string, borrower: string) {
    const key = this.key(market, borrower);
    if (!this.records[key]) return;
    Reflect.deleteProperty(this.records, key);
    this.persist();
  }
  private persist() {
    if (!this.file) return;
    const temp = `${this.file}.${process.pid}.${randomUUID()}.tmp`;
    try {
      const data = JSON.stringify({ version: 1, records: this.records });
      if (Buffer.byteLength(data) > 2_000_000) throw new Error("position failure state limit");
      writeFileSync(temp, data + "\n", { mode: 0o600, flag: "wx" });
      renameSync(temp, this.file);
    } catch {
      this.storageHealthy = false;
      console.error(
        "[failure-backoff] state write failed; all new position submissions blocked until recovery",
      );
    } finally {
      try {
        unlinkSync(temp);
      } catch {
        /* Atomic rename normally removed the temp file. */
      }
    }
  }
}
