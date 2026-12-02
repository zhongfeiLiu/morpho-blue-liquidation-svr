import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  SVR_BASE,
  SVR_SESSION_LIMITS,
  svrConfig,
  type SvrConfig,
} from "@morpho-blue-liquidation-bot/config/svrAtlas";
import { keccak256, zeroAddress } from "viem";
import { afterEach, describe, expect, it } from "vitest";

import {
  assertAdmissionRunWindow,
  checkAcceptance,
  configFingerprint,
} from "../../src/svr/safety.js";
import { verifyBoundedTrialAcceptance } from "../../src/svr/verifyBoundedTrialAcceptance.js";

import { cfg } from "./svrFixtures.js";

const directories: string[] = [];
const code = "0x123456";
const codeHash = keccak256(code);
afterEach(() => {
  for (const directory of directories.splice(0))
    fs.rmSync(directory, { recursive: true, force: true });
});
function fixture() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "svr-admission-test-"));
  directories.push(directory);
  const config: SvrConfig = {
    ...cfg("live"),
    acceptancePolicy: "bounded-trial",
    acceptanceFile: path.join(directory, "admission.json"),
    trial: {
      id: "bounded-test",
      totalRiskWei: 21384936124071829n,
      maxAttempts: 0,
      allowGasLoss: true,
    },
  };
  const proof: Record<string, unknown> = {
    chainId: SVR_BASE.chainId,
    solver: config.solver,
    creationDataHash: keccak256("0xaabb"),
    creationSimulationCodeHash: codeHash,
    liveCodeHash: codeHash,
    deployedGettersVerified: true,
  };
  const admission: Record<string, unknown> = {
    schema: 2,
    kind: "bounded-risk-trial",
    operatorRiskAcknowledged: true,
    fullAtlasReplayPassed: false,
    evidenceLevel: "deployment-code-and-preflight-only",
    externalAuthorizationProven: false,
    gatewaySelectionProven: false,
    settlementProven: false,
    chainId: SVR_BASE.chainId,
    solver: config.solver,
    solverCodeHash: codeHash,
    configFingerprint: configFingerprint(config),
    expiresAt: Date.now() + 60000,
    trialId: config.trial!.id,
    totalRiskWei: config.trial!.totalRiskWei.toString(),
    maxAttempts: 0,
    proofFile: "proof.json",
  };
  const save = () => {
    const contents = JSON.stringify(proof);
    fs.writeFileSync(path.join(directory, "proof.json"), contents);
    admission.proofSha256 = createHash("sha256").update(contents).digest("hex");
    fs.writeFileSync(config.acceptanceFile!, JSON.stringify(admission));
  };
  save();
  return { config, proof, admission, directory, save };
}

describe("explicit bounded-risk trial admission, never full replay acceptance", () => {
  it("keeps full policy by default and rejects unknown policies", () => {
    expect(svrConfig({}).acceptancePolicy).toBe("full");
    expect(() => svrConfig({ SVR_ACCEPTANCE_POLICY: "off" })).toThrow("SVR_ACCEPTANCE_POLICY");
  });
  it("requires an explicit valid trial budget without automatically enabling live", () => {
    expect(() => svrConfig({ SVR_ACCEPTANCE_POLICY: "bounded-trial" })).toThrow(
      "requires an explicit trial",
    );
    expect(() =>
      svrConfig({
        SVR_ACCEPTANCE_POLICY: "bounded-trial",
        SVR_TRIAL_ID: "test",
        SVR_TRIAL_TOTAL_RISK_ETH: "0",
      }),
    ).toThrow("positive");
    const config = svrConfig({
      SVR_ACCEPTANCE_POLICY: "bounded-trial",
      SVR_TRIAL_ID: "test",
      SVR_TRIAL_TOTAL_RISK_ETH: "0.001",
      SVR_TRIAL_MAX_ATTEMPTS: "0",
    });
    expect(config.mode).toBe("observe");
    expect(config.acceptancePolicy).toBe("bounded-trial");
    expect(config.trial?.maxAttempts).toBe(0);
  });
  it("accepts only the bounded acknowledgement with matching deployment proof", () => {
    const f = fixture();
    expect(() => {
      checkAcceptance(f.config, code);
    }).not.toThrow();
    expect(f.admission.fullAtlasReplayPassed).toBe(false);
    expect(f.admission.settlementProven).toBe(false);
  });
  it("binds acceptance policy to the configuration fingerprint", () => {
    const f = fixture();
    expect(configFingerprint({ ...f.config, acceptancePolicy: "full" })).not.toBe(
      configFingerprint(f.config),
    );
  });
  it.each([
    "fullAtlasReplayPassed",
    "externalAuthorizationProven",
    "gatewaySelectionProven",
    "settlementProven",
  ])("rejects falsely claiming %s in bounded admission", (key) => {
    const f = fixture();
    f.admission[key] = true;
    f.save();
    expect(() => {
      checkAcceptance(f.config, code);
    }).toThrow("acknowledgement");
  });
  it.each([
    "fullAtlasReplayPassed",
    "externalAuthorizationProven",
    "gatewaySelectionProven",
    "settlementProven",
    "operatorRiskAcknowledged",
  ])("requires explicit acknowledgement field %s", (key) => {
    const f = fixture();
    Reflect.deleteProperty(f.admission, key);
    f.save();
    expect(() => {
      checkAcceptance(f.config, code);
    }).toThrow("acknowledgement");
  });
  it.each([
    ["schema", 1],
    ["kind", "full-atlas-fork-replay"],
    ["operatorRiskAcknowledged", false],
    ["evidenceLevel", "full-settlement-verified"],
    ["chainId", 1],
    ["solver", zeroAddress],
    ["solverCodeHash", keccak256("0xbeef")],
    ["configFingerprint", "wrong"],
    ["trialId", "different-session"],
    ["totalRiskWei", "1"],
    ["maxAttempts", 1],
  ])("rejects a different record field %s", (key, value) => {
    const f = fixture();
    f.admission[key] = value;
    f.save();
    expect(() => {
      checkAcceptance(f.config, code);
    }).toThrow("acknowledgement");
  });
  it("rejects expired and beyond-seven-days-plus-grace admission", () => {
    const f = fixture();
    const now = Date.now();
    for (const expiresAt of [now, now - 1, now + SVR_SESSION_LIMITS.maxAdmissionTtlMs + 1]) {
      f.admission.expiresAt = expiresAt;
      f.save();
      expect(() => {
        verifyBoundedTrialAcceptance(f.config, code, configFingerprint(f.config), now);
      }).toThrow("acknowledgement");
    }
    f.admission.expiresAt = now + SVR_SESSION_LIMITS.maxAdmissionTtlMs;
    f.save();
    expect(() => {
      verifyBoundedTrialAcceptance(f.config, code, configFingerprint(f.config), now);
    }).not.toThrow();
  });
  it("requires coverage at startup but still validates bids late in the seven-day window", () => {
    const f = fixture();
    const now = Date.now();
    f.config.durationMs = 604800000;
    f.admission.expiresAt = now + 608400000;
    f.save();
    expect(() => {
      assertAdmissionRunWindow(f.config, now);
    }).not.toThrow();
    expect(() => {
      assertAdmissionRunWindow(f.config, now + 3600000);
    }).not.toThrow();
    expect(() => {
      assertAdmissionRunWindow(f.config, now + 3600001);
    }).toThrow("does-not-cover");
    expect(() => {
      verifyBoundedTrialAcceptance(f.config, code, configFingerprint(f.config), now + 604800000);
    }).not.toThrow();
    expect(() => {
      verifyBoundedTrialAcceptance(f.config, code, configFingerprint(f.config), now + 608400000);
    }).toThrow();
  });
  it("will not start a seven-day run under an older one-day admission", () => {
    const f = fixture();
    const now = Date.now();
    f.config.durationMs = 604800000;
    f.admission.expiresAt = now + 86400000;
    f.save();
    expect(() => {
      assertAdmissionRunWindow(f.config, now);
    }).toThrow("does-not-cover");
  });
  it("keeps full-replay admission limited to 24 hours", () => {
    const f = fixture();
    const now = Date.now();
    f.config.acceptancePolicy = "full";
    f.admission.expiresAt = now + 608400000;
    f.save();
    expect(() => {
      assertAdmissionRunWindow(f.config, now);
    }).toThrow("does-not-cover");
  });
  it("rejects a programmatic bounded policy without a trial or deployed code", () => {
    const f = fixture();
    expect(() => {
      checkAcceptance({ ...f.config, trial: undefined }, code);
    }).toThrow("explicit valid trial");
    expect(() => {
      checkAcceptance(f.config, "0x");
    }).toThrow("explicit valid trial");
  });
  it("rejects tampered proof bytes before parsing their asserted values", () => {
    const f = fixture();
    fs.appendFileSync(path.join(f.directory, "proof.json"), " ");
    expect(() => {
      checkAcceptance(f.config, code);
    }).toThrow("proof hash mismatch");
  });
  it.each([
    ["chainId", 1],
    ["solver", zeroAddress],
    ["creationSimulationCodeHash", keccak256("0xbeef")],
    ["liveCodeHash", keccak256("0xbeef")],
    ["deployedGettersVerified", false],
    ["creationDataHash", "0x1234"],
  ])("rejects mismatched deployment proof field %s", (key, value) => {
    const f = fixture();
    f.proof[key] = value;
    f.save();
    expect(() => {
      checkAcceptance(f.config, code);
    }).toThrow("deployment proof mismatch");
  });
  it("rejects missing proof and proof paths outside the admission directory", () => {
    const f = fixture();
    delete f.admission.proofFile;
    f.save();
    expect(() => {
      checkAcceptance(f.config, code);
    }).toThrow("Missing bounded-trial");
    f.admission.proofFile = "../outside.json";
    f.save();
    expect(() => {
      checkAcceptance(f.config, code);
    }).toThrow("inside its admission directory");
  });
  it("never permits bounded admission to substitute for default full replay acceptance", () => {
    const f = fixture();
    for (const acceptancePolicy of ["full", undefined] as const)
      expect(() => {
        checkAcceptance({ ...f.config, acceptancePolicy }, code);
      }).toThrow("Acceptance missing");
  });
  it("keeps genuine full acceptance requirements unchanged", () => {
    const f = fixture();
    f.config.acceptancePolicy = "full";
    const replay = JSON.stringify({
      kind: "full-atlas-fork-replay",
      solver: f.config.solver,
      solverCodeHash: codeHash,
      passed: true,
      forecastOnly: false,
      cases: [{ solverSuccess: true, inventoryPreserved: true, netProfitPositive: true }],
    });
    fs.writeFileSync(path.join(f.directory, "replay.json"), replay);
    fs.writeFileSync(
      f.config.acceptanceFile!,
      JSON.stringify({
        schema: 1,
        authorized: true,
        fullAtlasReplayPassed: true,
        chainId: SVR_BASE.chainId,
        configFingerprint: configFingerprint(f.config),
        solver: f.config.solver,
        solverCodeHash: codeHash,
        expiresAt: Date.now() + 60000,
        replayEvidenceFile: "replay.json",
        replayEvidenceSha256: createHash("sha256").update(replay).digest("hex"),
      }),
    );
    expect(() => {
      checkAcceptance(f.config, code);
    }).not.toThrow();
  });
});
