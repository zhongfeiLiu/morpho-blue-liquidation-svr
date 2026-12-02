import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import {
  SVR_BASE,
  SVR_OBSERVER,
  svrConfig,
  type SvrConfig,
} from "@morpho-blue-liquidation-bot/config/svrAtlas";

import { AtlasGateway, type SocketFactory } from "./gateway.js";
import { safeError } from "./logging.js";
import { parseAuction } from "./protocol.js";

/** Public subscription only: no wallet, strategy, signing, bid or funding code. */
export class SvrObserver {
  private gateway: AtlasGateway;
  private heartbeat?: ReturnType<typeof setInterval>;
  private running = false;
  private segment = 0;
  private logBytes = 0;
  private readonly runId = `${new Date().toISOString().replaceAll(":", "-")}-${process.pid}`;
  private readonly startedAt = new Date().toISOString();
  private frames = 0;
  private baseFrames = 0;
  private targetAuctions = 0;
  private invalidFrames = 0;
  private lastFrameAt?: string;
  private lastTargetAt?: string;
  private counters: Record<string, number> = {};

  constructor(
    private cfg: SvrConfig,
    factory?: SocketFactory,
  ) {
    if (cfg.mode !== "observe") throw new Error("public observer requires observe mode");
    fs.mkdirSync(cfg.outputDir, { recursive: true, mode: 0o700 });
    this.gateway = new AtlasGateway(
      cfg,
      (raw) => {
        this.receive(raw);
      },
      (event, detail) => {
        this.record(event, detail);
        this.writeStatus();
      },
      factory,
    );
  }

  private logFile() {
    return path.join(
      this.cfg.outputDir,
      `observer-${this.runId}-${String(this.segment).padStart(6, "0")}.jsonl`,
    );
  }

  private record(event: string, detail?: unknown) {
    this.counters[event] = (this.counters[event] ?? 0) + 1;
    const line =
      JSON.stringify({ at: new Date().toISOString(), event, detail }, (_key, value: unknown) =>
        typeof value === "bigint" ? value.toString() : value,
      ) + "\n";
    const bytes = Buffer.byteLength(line);
    if (bytes > SVR_OBSERVER.maxLogBytes) {
      this.counters["record-too-large"] = (this.counters["record-too-large"] ?? 0) + 1;
      return;
    }
    if (this.logBytes + bytes > SVR_OBSERVER.maxLogBytes) {
      this.segment++;
      this.logBytes = 0;
    }
    fs.appendFileSync(this.logFile(), line, { mode: 0o600 });
    this.logBytes += bytes;
    // Only files owned by this observer are eligible for bounded retention.
    const logs = fs
      .readdirSync(this.cfg.outputDir)
      .filter((name) => /^observer-\d{4}-\d{2}-\d{2}T[\d.-]+Z-\d+-\d{6}\.jsonl$/.test(name))
      .sort();
    for (const name of logs.slice(0, Math.max(0, logs.length - SVR_OBSERVER.retainedLogFiles)))
      fs.unlinkSync(path.join(this.cfg.outputDir, name));
  }

  private receive(raw: unknown) {
    this.frames++;
    this.lastFrameAt = new Date().toISOString();
    let auction: ReturnType<typeof parseAuction>;
    try {
      const frame = raw as { partial_user_operation?: { chainId?: unknown } } | null;
      const chain = frame?.partial_user_operation?.chainId;
      if (
        typeof chain === "string" &&
        /^0x[0-9a-f]+$/i.test(chain) &&
        BigInt(chain) === BigInt(SVR_BASE.chainId)
      )
        this.baseFrames++;
      auction = parseAuction(raw);
    } catch {
      this.invalidFrames++;
      return;
    }
    // Storage failures must not masquerade as malformed public auction data.
    if (auction) {
      this.targetAuctions++;
      this.lastTargetAt = this.lastFrameAt;
      // Persist every matching public report, even after the initial sample
      // budget of the old 60-second runner. Independent auction IDs remain distinct.
      this.record("target-auction", { auction, raw, tradingEnabled: false });
      this.writeStatus();
    }
  }

  snapshot() {
    return {
      schema: 1,
      mode: "observe",
      tradingEnabled: false,
      privateKeyLoaded: false,
      runId: this.runId,
      pid: process.pid,
      startedAt: this.startedAt,
      observedAt: new Date().toISOString(),
      running: this.running,
      gatewayReady: this.gateway.ready,
      chainId: SVR_BASE.chainId,
      marketId: SVR_BASE.marketId,
      aggregator: SVR_BASE.aggregator,
      frames: this.frames,
      baseFrames: this.baseFrames,
      targetAuctions: this.targetAuctions,
      invalidFrames: this.invalidFrames,
      lastFrameAt: this.lastFrameAt,
      lastTargetAt: this.lastTargetAt,
      counters: { ...this.counters },
      settlementConfirmed: false,
    };
  }

  private writeStatus() {
    const file = path.join(this.cfg.outputDir, "observer-status.json");
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.snapshot(), null, 2) + "\n", { mode: 0o600 });
    fs.renameSync(tmp, file);
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.record("observer-start", { tradingEnabled: false });
    this.writeStatus();
    this.gateway.start();
    this.heartbeat = setInterval(() => {
      this.writeStatus();
    }, SVR_OBSERVER.heartbeatMs);
  }

  stop() {
    if (!this.running) return;
    this.running = false;
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.gateway.stop();
    this.record("observer-stop", { tradingEnabled: false });
    this.writeStatus();
  }
}

export async function main() {
  if (process.argv.slice(2).some((arg) => arg !== "--once"))
    throw new Error("Usage: observer.ts [--once]");
  const cfg = svrConfig();
  const observer = new SvrObserver(cfg);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let resolveStopped: (() => void) | undefined;
  const stop = () => {
    observer.stop();
    if (timer) clearTimeout(timer);
    resolveStopped?.();
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    const stopped = new Promise<void>((resolve) => {
      resolveStopped = resolve;
    });
    observer.start();
    if (process.argv.includes("--once")) timer = setTimeout(stop, cfg.durationMs);
    await stopped;
  } finally {
    stop();
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href)
  void main().catch((error: unknown) => {
    console.error(
      JSON.stringify({ event: "observer-fatal", reason: safeError(error), tradingEnabled: false }),
    );
    process.exitCode = 1;
  });
