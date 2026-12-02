import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import {
  SVR_BASE as B,
  SVR_DEPLOYMENT as D,
  SVR_SESSION_LIMITS,
  svrConfig,
  svrDeploymentConfig,
  type SvrConfig,
} from "@morpho-blue-liquidation-bot/config/svrAtlas";
import { formatEther, formatUnits, keccak256, type Hex } from "viem";

import { safeError } from "./logging.js";
import { loadDeploymentArtifact, prepareDeployment } from "./prepareDeployment.js";
import { bondedBalance, configFingerprint, json, preflight, RiskJournal } from "./safety.js";
import { createSvrClient } from "./strategy.js";

export interface TrialDeploymentProof {
  chainId: number;
  solver: string;
  creationDataHash: Hex;
  creationSimulationCodeHash: Hex;
  liveCodeHash: Hex;
  deployedGettersVerified: true;
}
/** This explicitly accepts experimental risk; it never claims a full replay, profit or settlement. */
export function makeTrialAdmission(
  cfg: SvrConfig,
  code: Hex,
  proof: TrialDeploymentProof,
  proofFile: string,
  proofSha256: string,
  acknowledged: boolean,
  now = Date.now(),
) {
  if (
    !acknowledged ||
    cfg.mode !== "live" ||
    cfg.acceptancePolicy !== "bounded-trial" ||
    !cfg.trial
  )
    throw new Error("explicit-bounded-trial-acknowledgement-required");
  if (
    !Number.isSafeInteger(cfg.durationMs) ||
    cfg.durationMs < 1000 ||
    cfg.durationMs > SVR_SESSION_LIMITS.maxDurationMs
  )
    throw new Error("invalid-trial-duration");
  if (
    code === "0x" ||
    proof.chainId !== B.chainId ||
    proof.solver.toLowerCase() !== cfg.solver?.toLowerCase() ||
    proof.liveCodeHash !== keccak256(code) ||
    proof.creationSimulationCodeHash !== proof.liveCodeHash ||
    !proof.deployedGettersVerified ||
    !/^0x[0-9a-fA-F]{64}$/.test(proof.creationDataHash) ||
    !/^[0-9a-f]{64}$/.test(proofSha256)
  )
    throw new Error("deployment-code-proof-mismatch");
  return {
    schema: 2,
    kind: "bounded-risk-trial",
    operatorRiskAcknowledged: true,
    fullAtlasReplayPassed: false,
    evidenceLevel: "deployment-code-and-preflight-only",
    externalAuthorizationProven: false,
    gatewaySelectionProven: false,
    settlementProven: false,
    chainId: B.chainId,
    solver: cfg.solver,
    solverCodeHash: keccak256(code),
    configFingerprint: configFingerprint(cfg),
    expiresAt: now + cfg.durationMs + SVR_SESSION_LIMITS.admissionStartupGraceMs,
    trialId: cfg.trial.id,
    totalRiskWei: cfg.trial.totalRiskWei.toString(),
    maxAttempts: cfg.trial.maxAttempts ?? 1,
    proofFile,
    proofSha256,
  };
}

type TrialAdmission = ReturnType<typeof makeTrialAdmission>;
interface AdmissionFiles {
  record: TrialAdmission;
  proofBody: string;
}
const sha256 = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
function exists(file: string) {
  try {
    fs.lstatSync(file);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}
function publicBytes(file: string) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error("invalid-admission-public-file");
    return fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}
function writeDurable(file: string, bytes: string | Buffer) {
  const fd = fs.openSync(file, "wx", 0o600);
  try {
    fs.writeFileSync(fd, bytes);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}
function sameSession(value: unknown, cfg: SvrConfig): value is TrialAdmission {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    record.schema === 2 &&
    record.kind === "bounded-risk-trial" &&
    record.operatorRiskAcknowledged === true &&
    record.fullAtlasReplayPassed === false &&
    record.evidenceLevel === "deployment-code-and-preflight-only" &&
    record.externalAuthorizationProven === false &&
    record.gatewaySelectionProven === false &&
    record.settlementProven === false &&
    record.chainId === B.chainId &&
    typeof record.solver === "string" &&
    record.solver.toLowerCase() === cfg.solver?.toLowerCase() &&
    record.trialId === cfg.trial?.id &&
    record.totalRiskWei === cfg.trial?.totalRiskWei.toString() &&
    record.maxAttempts === (cfg.trial?.maxAttempts ?? 1) &&
    typeof record.solverCodeHash === "string" &&
    /^0x[0-9a-fA-F]{64}$/.test(record.solverCodeHash) &&
    typeof record.configFingerprint === "string" &&
    /^[a-f0-9]{64}$/.test(record.configFingerprint)
  );
}
// `true` retains the legacy expired-only contract. The additional mode is explicit,
// and is allowed only when the existing admission cannot cover a complete new run.
type Renewal = boolean | "insufficient-duration";
function renewableAdmission(cfg: SvrConfig, acceptance: string, renewal: Renewal) {
  const bytes = publicBytes(acceptance);
  const record = JSON.parse(bytes.toString()) as TrialAdmission;
  if (!record || !sameSession(record, cfg)) throw new Error("renewal-session-or-budget-mismatch");
  if (!Number.isSafeInteger(record.expiresAt) || record.expiresAt <= 0)
    throw new Error("renewal-invalid-expiry");
  const now = Date.now();
  if (renewal === "insufficient-duration") {
    if (record.expiresAt >= now + cfg.durationMs)
      throw new Error("renewal-admission-already-covers-run");
  } else if (record.expiresAt > now) {
    throw new Error("renewal-requires-expired-admission");
  }
  // Renewal only accepts sibling proof files; it never follows a path outside this directory.
  if (
    typeof record.proofFile !== "string" ||
    !record.proofFile ||
    path.basename(record.proofFile) !== record.proofFile ||
    record.proofFile === "." ||
    record.proofFile === ".." ||
    !/^[a-f0-9]{64}$/.test(record.proofSha256)
  )
    throw new Error("renewal-invalid-proof-path");
  const proofPath = path.join(path.dirname(acceptance), record.proofFile);
  const proofBytes = publicBytes(proofPath);
  if (sha256(proofBytes) !== record.proofSha256) throw new Error("renewal-proof-hash-mismatch");
  const proof = JSON.parse(proofBytes.toString()) as Record<string, unknown>;
  if (
    !proof ||
    proof.chainId !== B.chainId ||
    typeof proof.solver !== "string" ||
    proof.solver.toLowerCase() !== cfg.solver?.toLowerCase() ||
    proof.liveCodeHash !== record.solverCodeHash ||
    proof.creationSimulationCodeHash !== record.solverCodeHash ||
    proof.deployedGettersVerified !== true ||
    typeof proof.creationDataHash !== "string" ||
    !/^0x[0-9a-fA-F]{64}$/.test(proof.creationDataHash)
  )
    throw new Error("renewal-deployment-proof-mismatch");
  return { bytes, record, proofPath, proofBytes };
}

/**
 * Explicit local admission replacement only, never a trading action. Verification
 * completes before archival/install. A fresh immutable proof plus one atomic
 * admission rename keeps the old pair usable on every pre-commit failure.
 */
export async function installTrialAdmission(
  cfg: SvrConfig,
  renewal: Renewal,
  acknowledged: boolean,
  verify: (proofName: string) => Promise<AdmissionFiles>,
) {
  if (
    !acknowledged ||
    cfg.mode !== "live" ||
    cfg.acceptancePolicy !== "bounded-trial" ||
    !cfg.trial ||
    !cfg.acceptanceFile ||
    !cfg.signer
  )
    throw new Error("explicit-bounded-trial-acknowledgement-required");
  if (![false, true, "insufficient-duration"].includes(renewal))
    throw new Error("invalid-renewal-mode");
  if (
    !Number.isSafeInteger(cfg.durationMs) ||
    cfg.durationMs < 1000 ||
    cfg.durationMs > SVR_SESSION_LIMITS.maxDurationMs
  )
    throw new Error("invalid-trial-duration");
  const acceptance = path.resolve(cfg.acceptanceFile);
  const directory = path.dirname(acceptance);
  const state = path.resolve(cfg.stateDir);
  const lockPath = path.join(state, `${B.chainId}-${cfg.signer.toLowerCase()}.lock`);
  const stopped = () => exists(cfg.killSwitchFile) || exists(path.join(state, "STOP"));
  if (stopped()) throw new Error("renewal-stop-present");
  if (!renewal && exists(acceptance))
    throw new Error("admission-already-exists-review-before-replacing");
  if (renewal && !exists(acceptance)) throw new Error("renewal-admission-missing");
  fs.mkdirSync(state, { recursive: true, mode: 0o700 });
  // The live runner uses this exact exclusive lock, so it cannot start midway through renewal.
  const fd = fs.openSync(lockPath, "wx", 0o600);
  const ownLock = fs.fstatSync(fd);
  let staged: string | undefined;
  let installedProof: string | undefined;
  let committed = false;
  try {
    fs.writeSync(
      fd,
      json({ pid: process.pid, kind: "admission-preparation", startedAt: Date.now() }),
    );
    fs.fsyncSync(fd);
    if (stopped()) throw new Error("renewal-stop-present");
    const previous = renewal ? renewableAdmission(cfg, acceptance, renewal) : undefined;
    const journal = new RiskJournal(
      path.join(state, `${B.chainId}-${cfg.signer.toLowerCase()}.risk.jsonl`),
      cfg.dailyRiskWei,
      cfg.riskDayTimeZone,
      cfg.maxAuctionRiskWei,
      cfg.trial,
    );
    if (journal.remainingTrialRisk() === 0n) throw new Error("trial-budget-or-attempts-exhausted");
    const proofName =
      path.basename(acceptance) + (renewal ? `.proof-${randomUUID()}.json` : ".proof.json");
    const verified = await verify(proofName);
    if (
      !sameSession(verified.record, cfg) ||
      verified.record.proofFile !== proofName ||
      verified.record.proofSha256 !== sha256(verified.proofBody) ||
      verified.record.configFingerprint !== configFingerprint(cfg) ||
      !Number.isSafeInteger(verified.record.expiresAt) ||
      verified.record.expiresAt < Date.now() + cfg.durationMs ||
      verified.record.expiresAt > Date.now() + SVR_SESSION_LIMITS.maxAdmissionTtlMs ||
      (previous && previous.record.solverCodeHash !== verified.record.solverCodeHash)
    )
      throw new Error("verified-admission-mismatch");
    const assertUnchanged = () => {
      if (stopped()) throw new Error("renewal-stop-present");
      const lock = fs.lstatSync(lockPath);
      if (lock.ino !== ownLock.ino || lock.dev !== ownLock.dev)
        throw new Error("renewal-lock-changed");
      if (
        previous &&
        (!publicBytes(acceptance).equals(previous.bytes) ||
          !publicBytes(previous.proofPath).equals(previous.proofBytes))
      )
        throw new Error("renewal-original-files-changed");
      if (journal.remainingTrialRisk() === 0n)
        throw new Error("trial-budget-or-attempts-exhausted");
    };
    assertUnchanged();
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    staged = fs.mkdtempSync(path.join(directory, ".admission-stage-"));
    const stagedAdmission = path.join(staged, "admission.json");
    writeDurable(stagedAdmission, json(verified.record) + "\n");
    // Archive exact original bytes only after every deployment/funding/source check succeeds.
    let archiveDirectory: string | undefined;
    if (previous) {
      archiveDirectory = fs.mkdtempSync(
        path.join(
          directory,
          path.basename(acceptance) +
            (previous.record.expiresAt <= Date.now() ? ".expired-" : ".superseded-"),
        ),
      );
      writeDurable(path.join(archiveDirectory, path.basename(acceptance)), previous.bytes);
      writeDurable(
        path.join(archiveDirectory, path.basename(previous.proofPath)),
        previous.proofBytes,
      );
    }
    const stagedProof = path.join(staged, "proof.json");
    writeDurable(stagedProof, verified.proofBody);
    const proofPath = path.join(directory, proofName);
    fs.linkSync(stagedProof, proofPath);
    installedProof = proofPath;
    assertUnchanged();
    if (renewal) fs.renameSync(stagedAdmission, acceptance);
    else fs.linkSync(stagedAdmission, acceptance); // No replacement of a concurrently created first record.
    committed = true;
    return { ...verified, archiveDirectory };
  } finally {
    try {
      if (staged) fs.rmSync(staged, { recursive: true, force: true });
      if (!committed && installedProof && exists(installedProof)) fs.unlinkSync(installedProof);
    } finally {
      fs.closeSync(fd);
      const lock = exists(lockPath) ? fs.lstatSync(lockPath) : undefined;
      if (lock?.ino === ownLock.ino && lock.dev === ownLock.dev) fs.unlinkSync(lockPath);
    }
  }
}

/** USER-RUN ONLY: read-only RPC + explicit local admission file; no key/sign/send API exists here. */
export async function main(argv = process.argv.slice(2), env = process.env) {
  const renewal: Renewal =
    argv.length === 4 && argv[3] === "--renew-insufficient"
      ? "insufficient-duration"
      : argv.length === 4 && argv[3] === "--renew-expired";
  if ((!renewal && argv.length !== 3) || argv[0] !== "--plan" || argv[2] !== "--ack-bounded-risk")
    throw new Error(
      "Usage: prepareTrial.ts --plan /absolute/deployment-plan.json --ack-bounded-risk [--renew-expired | --renew-insufficient]",
    );
  const cfg = svrConfig({
    ...env,
    SVR_MODE: "live",
    SVR_ENABLE_LIVE: "I_ACCEPT_ATLAS_BID_AND_GAS_RISK",
  });
  if (cfg.acceptancePolicy !== "bounded-trial" || !cfg.trial || !cfg.acceptanceFile)
    throw new Error("explicit-trial-config-and-acceptance-file-required");
  const acceptance = path.resolve(cfg.acceptanceFile);
  const installed = await installTrialAdmission(cfg, renewal, true, async (proofName) => {
    const rawPlan = fs.readFileSync(path.resolve(argv[1]!), "utf8"),
      plan = JSON.parse(rawPlan);
    if (
      plan.kind !== "unsigned-svr-solver-deployment-plan" ||
      plan.chainId !== B.chainId ||
      plan.owner?.toLowerCase() !== cfg.signer?.toLowerCase() ||
      !plan.transaction?.data
    )
      throw new Error("deployment-plan-owner-or-chain-mismatch");
    const artifact = loadDeploymentArtifact(path.resolve(D.contractDirectory));
    // Re-encode from current audited compiler/source artefact, never trust arbitrary plan bytecode.
    const rebuilt = prepareDeployment(
      svrDeploymentConfig({
        SVR_SIGNER_ADDRESS: plan.owner,
        SVR_DEPLOYER_ADDRESS: plan.deployer,
        SVR_COLLATERAL_TO_LOAN_PATH: plan.routes.collateralToLoan,
        SVR_LOAN_TO_WETH_PATH: plan.routes.loanToWeth,
        SVR_MARKET: B.market,
        SVR_MAX_SEIZED_COLLATERAL: formatUnits(
          BigInt(plan.limits.maxSeizedAssets),
          B.collateralDecimals,
        ),
        SVR_MAX_REPAY_USDC: formatUnits(BigInt(plan.limits.maxRepaidAssets), 6),
        SVR_MAX_BID_ETH: formatEther(BigInt(plan.limits.maxBidWei)),
        SVR_MIN_NET_PROFIT_ETH: formatEther(BigInt(plan.limits.minProfitWei)),
      }),
      artifact,
    );
    if (
      rebuilt.transaction?.data !== plan.transaction.data ||
      rebuilt.unsignedDataHash !== plan.unsignedDataHash
    )
      throw new Error("deployment-plan-does-not-match-current-source");
    const client = createSvrClient(cfg);
    await preflight({ ...cfg, mode: "shadow" }, client); // Verify immutable getters without claiming full admission.
    const block = await client.getBlockNumber({ cacheTime: 0 });
    const [code, simulated, bond, walletBalance] = await Promise.all([
      client.getCode({ address: cfg.solver!, blockNumber: block }),
      // eth_call contract creation returns constructor-created runtime, with the exact immutable parameters.
      client.call({
        account: cfg.signer!,
        data: rebuilt.transaction!.data,
        gas: 8000000n,
        blockNumber: block,
      }),
      bondedBalance(client, cfg.signer!, block),
      client.getBalance({ address: cfg.signer!, blockNumber: block }),
    ]);
    if (
      !code ||
      code === "0x" ||
      !simulated.data ||
      code.toLowerCase() !== simulated.data.toLowerCase()
    )
      throw new Error("live-code-does-not-match-creation-simulation");
    if (bond <= 0n) throw new Error("Atlas-bonded-gas-required");
    if (cfg.trial!.totalRiskWei > walletBalance + bond)
      throw new Error("trial-budget-exceeds-current-wallet-plus-bond-deduct-setup-fees");
    const proof = {
      chainId: B.chainId,
      solver: cfg.solver!,
      creationDataHash: rebuilt.unsignedDataHash!,
      creationSimulationCodeHash: keccak256(simulated.data),
      liveCodeHash: keccak256(code),
      deployedGettersVerified: true as const,
      checkedBlock: block,
      walletBalanceWei: walletBalance,
      bondedWei: bond,
      deploymentPlanSha256: createHash("sha256").update(rawPlan).digest("hex"),
      sourceHashes: rebuilt.sourceHashes,
      note: "Only deployed code and immutable preflight checked. Not proof of auctioneer authorization, gateway selection, future liquidity, profit or settlement.",
    };
    const body = json(proof) + "\n";
    const record = makeTrialAdmission(
      cfg,
      code,
      proof,
      proofName,
      createHash("sha256").update(body).digest("hex"),
      true,
    );
    return { record, proofBody: body };
  });
  console.log(
    json({
      acceptanceFile: acceptance,
      evidenceLevel: installed.record.evidenceLevel,
      renewed: Boolean(renewal),
      archiveDirectory: installed.archiveDirectory,
      fullAtlasReplayPassed: false,
      signed: false,
      broadcast: false,
      botStarted: false,
    }),
  );
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((error: unknown) => {
    console.error(
      json({ error: safeError(error), signed: false, broadcast: false, botStarted: false }),
    );
    process.exitCode = 1;
  });
}
