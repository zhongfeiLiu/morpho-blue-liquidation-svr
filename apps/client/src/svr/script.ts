import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { SVR_BASE, SVR_RUNTIME, svrConfig } from "@morpho-blue-liquidation-bot/config/svrAtlas";
import type { Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";

import { loadInitialCandidates } from "./candidateStartup.js";
import { SvrEngine } from "./engine.js";
import { AtlasGateway } from "./gateway.js";
import { safeError } from "./logging.js";
import { parseAuction } from "./protocol.js";
import { cancellableRead, withSvrReadSignal } from "./readContext.js";
import {
  assertAdmissionRunWindow,
  bondedBalance,
  checkAcceptance,
  configFingerprint,
  json,
  preflight,
  RiskJournal,
  verifyPayload,
  verifyPayloadAndBond,
} from "./safety.js";
import { pollSvrSettlement } from "./settlement.js";
import { snapshotFailureDetails } from "./snapshotFailure.js";
import { createSvrClient, SvrStrategy } from "./strategy.js";

/** Deliberately standalone: no dotenv, legacy bot, transaction broadcaster or wallet import. */
export async function main() {
  const cfg = svrConfig();
  fs.mkdirSync(cfg.outputDir, { recursive: true, mode: 0o700 });
  const runId = new Date().toISOString().replaceAll(":", "-");
  const logFile = path.join(cfg.outputDir, `${runId}.jsonl`);
  const counts: Record<string, number> = {};
  const snapshotTelemetry = new Map<string, { at: number; suppressed: number }>();
  const log = (event: string, detail?: unknown) => {
    counts[event] = (counts[event] ?? 0) + 1;
    // Warm snapshots run every second. Sample only their diagnostics so a
    // seven-day run does not bury trade evidence in tens of MB of heartbeat logs.
    // Candidates and every auction/signature/submission/settlement stay unsampled.
    if (event === "snapshot-ready" || event === "snapshot-refresh-failed") {
      const previous = snapshotTelemetry.get(event);
      const now = Date.now();
      if (previous && now - previous.at < 60000) {
        previous.suppressed++;
        return;
      }
      detail = {
        ...(detail && typeof detail === "object" ? detail : {}),
        suppressedSincePrevious: previous?.suppressed ?? 0,
      };
      snapshotTelemetry.set(event, { at: now, suppressed: 0 });
    }
    const line = json({ at: new Date().toISOString(), event, detail });
    fs.appendFileSync(logFile, line + "\n", { mode: 0o600 });
    console.log(line);
  };
  const client = createSvrClient(cfg);
  const snapshotClient = cfg.snapshotRpcUrl
    ? createSvrClient({ ...cfg, rpcUrl: cfg.snapshotRpcUrl })
    : client;
  let lock: string | undefined, engine: SvrEngine | undefined, gateway: AtlasGateway | undefined;
  const inFlight = new Set<Promise<void>>();
  let strategy: SvrStrategy | undefined;
  let warm: ReturnType<typeof setInterval> | undefined;
  let attemptsConsumed = 0,
    confirmedLiquidations = 0;
  let refresh: ReturnType<typeof setInterval> | undefined,
    timer: ReturnType<typeof setTimeout> | undefined;
  let resolveStopped: (() => void) | undefined,
    stopped = false;
  let stopReason = "not-stopped";
  const startup = new AbortController();
  const stopRequested = () =>
    fs.existsSync(cfg.killSwitchFile) || fs.existsSync(path.join(cfg.stateDir, "STOP"));
  const stop = (reason = "requested") => {
    if (stopped) return;
    stopped = true;
    startup.abort(new Error("svr-stopped"));
    stopReason = reason;
    engine?.stop();
    strategy?.stop();
    if (warm) clearInterval(warm);
    gateway?.stop();
    if (refresh) clearInterval(refresh);
    if (timer) clearTimeout(timer);
    resolveStopped?.();
    // Telemetry must never prevent cancellation, timer cleanup or shutdown.
    try {
      log("stopping", { reason, configuredDurationMs: cfg.durationMs, autoRestart: false });
    } catch {
      /* Keep stopping even if the log destination is unavailable. */
    }
  };
  const onInt = () => {
    stop("signal-SIGINT");
  };
  const onTerm = () => {
    stop("signal-SIGTERM");
  };
  process.once("SIGINT", onInt);
  process.once("SIGTERM", onTerm);
  try {
    log("start", {
      mode: cfg.mode,
      chainId: SVR_BASE.chainId,
      marketId: SVR_BASE.marketId,
      configFingerprint: configFingerprint(cfg),
      privateKeyLoaded: false,
      configuredDurationMs: cfg.durationMs,
    });
    try {
      log("preflight", await preflight(cfg, client));
    } catch (e) {
      if (cfg.mode !== "observe") throw e;
      log("observe-preflight-unverified", { reason: safeError(e), tradingEnabled: false });
    }
    if (stopped) return;
    if (cfg.snapshotRpcUrl) {
      const snapshotChainId = await withSvrReadSignal(startup.signal, () =>
        cancellableRead(() => snapshotClient.getChainId(), startup.signal),
      );
      if (snapshotChainId !== SVR_BASE.chainId) throw new Error("snapshot-rpc-chain-mismatch");
      log("snapshot-rpc-verified", { chainId: snapshotChainId });
    }
    if (stopped) return;
    let sign: ConstructorParameters<typeof SvrEngine>[1]["sign"];
    let authorize: () => Promise<void> = async () => {
      throw new Error("live-not-authorized");
    };
    let journal: RiskJournal | undefined;
    if (cfg.mode === "live") {
      // Authorize again before reading the dedicated key. Legacy PRIVATE_KEY is never accessed.
      const code = await client.getCode({ address: cfg.solver! });
      if (!code) throw new Error("solver-code-missing");
      authorize = async () => {
        checkAcceptance(cfg, code);
      };
      await authorize();
      assertAdmissionRunWindow(cfg);
      const state = path.resolve(cfg.stateDir);
      fs.mkdirSync(state, { recursive: true, mode: 0o700 });
      const lockPath = path.join(state, `${SVR_BASE.chainId}-${cfg.signer!.toLowerCase()}.lock`);
      const fd = fs.openSync(lockPath, "wx", 0o600);
      lock = lockPath;
      try {
        fs.writeSync(
          fd,
          json({
            pid: process.pid,
            startedAt: Date.now(),
            configFingerprint: configFingerprint(cfg),
          }),
        );
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      const key = process.env.SVR_PRIVATE_KEY;
      delete process.env.SVR_PRIVATE_KEY;
      if (!key || !/^0x[0-9a-fA-F]{64}$/.test(key))
        throw new Error("dedicated-SVR_PRIVATE_KEY-required");
      const account = privateKeyToAccount(key as Hex);
      if (account.address.toLowerCase() !== cfg.signer!.toLowerCase())
        throw new Error("SVR-signer-address-mismatch");
      sign = (parameters) => account.signTypedData(parameters);
      journal = new RiskJournal(
        path.join(state, `${SVR_BASE.chainId}-${account.address.toLowerCase()}.risk.jsonl`),
        cfg.dailyRiskWei,
        cfg.riskDayTimeZone,
        cfg.maxAuctionRiskWei,
        cfg.trial,
      );
      if (journal.remainingTrialRisk() === 0n)
        throw new Error("trial-budget-or-attempts-exhausted");
      log("live-authorized", { signer: account.address, solver: cfg.solver });
    }
    strategy = new SvrStrategy(cfg, client, log, snapshotClient);
    if (cfg.mode !== "observe") {
      await loadInitialCandidates((options) => strategy!.refreshCandidates(options), {
        signal: startup.signal,
        stopRequested,
        onStop: () => {
          stop("stop-file");
        },
        log,
      });
      if (stopped) return;
      refresh = setInterval(() => {
        if (stopped) return;
        void strategy!.refreshCandidates().catch((e: unknown) => {
          log("candidate-refresh-failed", { reason: safeError(e) });
        });
      }, cfg.candidateRefreshMs);
      await strategy.refreshSnapshot().catch((e: unknown) => {
        log("snapshot-refresh-failed", snapshotFailureDetails(e));
      });
      if (stopRequested()) stop("stop-file");
      if (stopped) return;
      warm = setInterval(
        () => {
          if (stopped) return;
          void strategy!.refreshSnapshot().catch((e: unknown) => {
            log("snapshot-refresh-failed", snapshotFailureDetails(e));
          });
        },
        cfg.executionProfile === "bounded-fast" ? 250 : 1000,
      );
    }
    let frames = 0,
      targetFrames = 0;
    gateway = new AtlasGateway(
      cfg,
      (raw) => {
        frames++;
        // Public incoming auction data only. Never record outgoing signatures.
        let target = false;
        try {
          target = parseAuction(raw) !== undefined;
        } catch {
          /* engine records invalid input */
        }
        if (target && ++targetFrames <= SVR_RUNTIME.maxRecordedAuctions)
          fs.appendFileSync(
            path.join(cfg.outputDir, `${runId}.incoming.jsonl`),
            json({ receivedAt: Date.now(), raw }) + "\n",
            { mode: 0o600 },
          );
        const handled = engine!.handle(raw);
        inFlight.add(handled);
        void handled.finally(() => inFlight.delete(handled)).catch(() => {});
      },
      log,
    );
    engine = new SvrEngine(cfg, {
      prepare: (a, signal, validateDraft) =>
        strategy!.prepare(a, journal?.remainingTrialRisk(), signal, validateDraft),
      remainingRisk: () => journal?.remainingTrialRisk(),
      head: async () => {
        const b = await client.getBlock({ blockTag: "latest" });
        if (b.number === null || b.hash === null) throw new Error("head-pending");
        return { number: b.number, timestamp: b.timestamp, hash: b.hash, parentHash: b.parentHash };
      },
      verify: (op) => verifyPayload(client, op),
      bonded: () => bondedBalance(client, cfg.signer!),
      verifyAndBond: (op) => verifyPayloadAndBond(client, op),
      reserve: (id, risk, gas, balance) => {
        if (!journal) throw new Error("risk-journal-unavailable");
        journal.reserve(id, risk, gas, balance);
      },
      authorized: authorize,
      sign,
      submit: (params) => gateway!.request("solver_submitSolverOperation", params),
      ready: () => gateway!.ready,
      onAttemptFinished: async (attempt) => {
        if (!cfg.trial) return;
        attemptsConsumed++;
        try {
          const settlement = await pollSvrSettlement(client, {
            op: attempt.operation,
            borrower: attempt.borrower,
            fromBlock: attempt.fromBlock,
          });
          if (settlement.liquidationConfirmed) confirmedLiquidations++;
          log("trial-settlement", { auctionId: attempt.auctionId, ...settlement });
        } finally {
          // Keep the current attempt intact; only stop once it has finished.
          // maxAttempts=0 continues, but never refunds an uncertain reservation.
          if (journal?.remainingTrialRisk() === 0n) stop("risk-budget-or-attempts-exhausted");
        }
      },
      log,
    });
    if (stopped) return;
    const done = new Promise<void>((resolve) => {
      resolveStopped = resolve;
    });
    if (cfg.mode === "live") {
      // Preflight/candidate loading must not consume the authorized run window.
      await authorize();
      assertAdmissionRunWindow(cfg);
      if (stopped) return;
    }
    strategy.setWarmSessionDeadline(Date.now() + cfg.durationMs);
    log("run-window", {
      durationMs: cfg.durationMs,
      executionProfile: cfg.executionProfile ?? "quoted",
      maxConcurrentAuctions: cfg.maxConcurrentAuctions,
      maxAuctionAgeMs: cfg.maxAuctionAgeMs,
      scheduledStopAt: new Date(Date.now() + cfg.durationMs).toISOString(),
      autoRestart: false,
    });
    timer = setTimeout(() => {
      stop("duration-expired");
    }, cfg.durationMs);
    gateway.start();
    await done;
    await Promise.allSettled([...inFlight]);
    log("summary", {
      mode: cfg.mode,
      frames,
      counts: { ...counts },
      settlementConfirmed: confirmedLiquidations > 0,
      confirmedLiquidations,
      attemptsConsumed,
      fullAtlasReplayPerformed: false,
      stopReason,
      configuredDurationMs: cfg.durationMs,
    });
  } catch (e) {
    if (!stopped) {
      log("fatal", { reason: safeError(e) });
      process.exitCode = 1;
      stop("fatal");
    }
  } finally {
    stop("cleanup");
    if (refresh) clearInterval(refresh);
    if (warm) clearInterval(warm);
    if (timer) clearTimeout(timer);
    if (lock) fs.unlinkSync(lock);
    process.removeListener("SIGINT", onInt);
    process.removeListener("SIGTERM", onTerm);
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((e: unknown) => {
    console.error(json({ event: "fatal-before-start", reason: safeError(e) }));
    process.exitCode = 1;
  });
}
