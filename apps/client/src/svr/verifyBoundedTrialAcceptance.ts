import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import {
  SVR_BASE,
  SVR_SESSION_LIMITS,
  type SvrConfig,
} from "@morpho-blue-liquidation-bot/config/svrAtlas";
import { isAddress, keccak256, type Hex } from "viem";

const hash32 = (value: unknown): value is Hex =>
  typeof value === "string" && /^0x[0-9a-fA-F]{64}$/.test(value);
const object = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid bounded-trial record");
  return value as Record<string, unknown>;
};
const sameAddress = (value: unknown, expected: string | undefined) =>
  typeof value === "string" &&
  isAddress(value) &&
  typeof expected === "string" &&
  value.toLowerCase() === expected.toLowerCase();

/**
 * Explicit operator admission of a budgeted experiment, NOT full Atlas acceptance.
 * Hashes bind the human-reviewed proof to this deployment/configuration; they do not
 * turn a local JSON assertion into independent proof of authority, winning or profit.
 * This function performs no RPC, signing, wallet loading, funding or record creation.
 */
export function verifyBoundedTrialAcceptance(
  cfg: SvrConfig,
  code: Hex,
  expectedFingerprint: string,
  now = Date.now(),
): void {
  const trial = cfg.trial;
  if (
    cfg.acceptancePolicy !== "bounded-trial" ||
    !trial ||
    !/^[a-zA-Z0-9-]{1,100}$/.test(trial.id) ||
    typeof trial.totalRiskWei !== "bigint" ||
    trial.totalRiskWei <= 0n ||
    !Number.isSafeInteger(trial.maxAttempts ?? 1) ||
    (trial.maxAttempts ?? 1) < 0 ||
    !cfg.acceptanceFile ||
    !cfg.solver ||
    !isAddress(cfg.solver) ||
    !/^[a-f0-9]{64}$/.test(expectedFingerprint) ||
    !Number.isSafeInteger(now) ||
    now < 0 ||
    !/^0x(?:[a-fA-F0-9]{2})+$/.test(code)
  )
    throw new Error("Bounded-trial requires explicit valid trial, deployment and policy");
  const codeHash = keccak256(code);
  const admission = object(JSON.parse(fs.readFileSync(cfg.acceptanceFile, "utf8")));
  if (
    admission.schema !== 2 ||
    admission.kind !== "bounded-risk-trial" ||
    admission.operatorRiskAcknowledged !== true ||
    admission.fullAtlasReplayPassed !== false ||
    admission.evidenceLevel !== "deployment-code-and-preflight-only" ||
    admission.externalAuthorizationProven !== false ||
    admission.gatewaySelectionProven !== false ||
    admission.settlementProven !== false ||
    admission.chainId !== SVR_BASE.chainId ||
    !sameAddress(admission.solver, cfg.solver) ||
    admission.solverCodeHash !== codeHash ||
    admission.configFingerprint !== expectedFingerprint ||
    !Number.isSafeInteger(admission.expiresAt) ||
    (admission.expiresAt as number) <= now ||
    (admission.expiresAt as number) > now + SVR_SESSION_LIMITS.maxAdmissionTtlMs ||
    admission.trialId !== trial.id ||
    admission.totalRiskWei !== trial.totalRiskWei.toString() ||
    admission.maxAttempts !== (trial.maxAttempts ?? 1)
  )
    throw new Error("Bounded-trial acknowledgement missing, stale or different deployment/config");
  if (
    typeof admission.proofFile !== "string" ||
    !admission.proofFile ||
    path.isAbsolute(admission.proofFile) ||
    typeof admission.proofSha256 !== "string" ||
    !/^[a-f0-9]{64}$/.test(admission.proofSha256)
  )
    throw new Error("Missing bounded-trial deployment proof");
  const directory = path.dirname(path.resolve(cfg.acceptanceFile));
  const proofPath = path.resolve(directory, admission.proofFile);
  if (!proofPath.startsWith(directory + path.sep))
    throw new Error("Bounded-trial proof must be inside its admission directory");
  const bytes = fs.readFileSync(proofPath);
  if (createHash("sha256").update(bytes).digest("hex") !== admission.proofSha256)
    throw new Error("Bounded-trial proof hash mismatch");
  const proof = object(JSON.parse(bytes.toString()));
  if (
    proof.chainId !== SVR_BASE.chainId ||
    !sameAddress(proof.solver, cfg.solver) ||
    proof.creationSimulationCodeHash !== codeHash ||
    proof.liveCodeHash !== codeHash ||
    proof.deployedGettersVerified !== true ||
    !hash32(proof.creationDataHash)
  )
    throw new Error("Bounded-trial deployment proof mismatch");
}
