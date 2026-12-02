import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  SVR_BASE,
  SVR_SESSION_LIMITS,
  type SvrConfig,
} from "@morpho-blue-liquidation-bot/config/svrAtlas";
import { keccak256, zeroAddress, type Hex } from "viem";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  main,
  makeTrialAdmission,
  installTrialAdmission,
  type TrialDeploymentProof,
} from "../../src/svr/prepareTrial.js";
import { configFingerprint } from "../../src/svr/safety.js";
import { createSvrClient } from "../../src/svr/strategy.js";

import { cfg } from "./svrFixtures.js";

// This suite may exercise parsing and pure record generation, never any RPC client.
vi.mock("../../src/svr/strategy.js", () => ({
  createSvrClient: vi.fn(() => {
    throw new Error("RPC forbidden in offline preparation tests");
  }),
}));

const code: Hex = "0x123456";
const codeHash = keccak256(code);
const proofSha256 = "a".repeat(64);
const now = 1700000000000;
function fixture() {
  const config: SvrConfig = {
    ...cfg("live"),
    acceptancePolicy: "bounded-trial",
    trial: {
      id: "offline-preparation-test",
      totalRiskWei: 1000000000000000n,
      allowGasLoss: true,
      maxAttempts: 0,
    },
  };
  const proof: TrialDeploymentProof = {
    chainId: SVR_BASE.chainId,
    solver: config.solver!,
    creationDataHash: keccak256("0xaabb"),
    creationSimulationCodeHash: codeHash,
    liveCodeHash: codeHash,
    deployedGettersVerified: true,
  };
  const prepare = (acknowledged = true) =>
    makeTrialAdmission(config, code, proof, "proof.json", proofSha256, acknowledged, now);
  return { config, proof, prepare };
}

afterEach(() => vi.restoreAllMocks());

describe("offline bounded trial admission preparation", () => {
  it("binds the final live configuration and makes no full replay or settlement claim", () => {
    const { config, prepare } = fixture();
    const record = prepare();
    expect(record).toEqual({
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
      expiresAt: now + config.durationMs + SVR_SESSION_LIMITS.admissionStartupGraceMs,
      trialId: config.trial!.id,
      totalRiskWei: "1000000000000000",
      maxAttempts: 0,
      proofFile: "proof.json",
      proofSha256,
    });
    expect(record.configFingerprint).not.toBe(configFingerprint({ ...config, mode: "shadow" }));
  });
  it("covers a seven-day run with only one hour for manual startup", () => {
    const f = fixture();
    f.config.durationMs = 604800000;
    const record = f.prepare();
    expect(record.expiresAt).toBe(now + 608400000);
    expect(record.totalRiskWei).toBe(f.config.trial!.totalRiskWei.toString());
    expect(record.trialId).toBe(f.config.trial!.id);
  });
  it.each([999, 604800001, NaN, Infinity])(
    "rejects invalid programmatic duration %s",
    (duration) => {
      const f = fixture();
      f.config.durationMs = duration;
      expect(f.prepare).toThrow("invalid-trial-duration");
    },
  );
  it("retains the default one-attempt limit when programmatic config omits it", () => {
    const f = fixture();
    delete f.config.trial!.maxAttempts;
    expect(f.prepare().maxAttempts).toBe(1);
  });
  it("requires explicit operator acknowledgement", () => {
    expect(() => fixture().prepare(false)).toThrow(
      "explicit-bounded-trial-acknowledgement-required",
    );
  });
  it.each(["observe", "shadow"] as const)("does not issue a live record for mode %s", (mode) => {
    const f = fixture();
    f.config.mode = mode;
    expect(f.prepare).toThrow("explicit-bounded-trial-acknowledgement-required");
  });
  it("does not turn the full policy into a weaker acceptance", () => {
    const f = fixture();
    f.config.acceptancePolicy = "full";
    expect(f.prepare).toThrow("explicit-bounded-trial-acknowledgement-required");
  });
  it("requires an explicit trial", () => {
    const f = fixture();
    delete f.config.trial;
    expect(f.prepare).toThrow("explicit-bounded-trial-acknowledgement-required");
  });
  it.each([
    ["chainId", 1],
    ["solver", zeroAddress],
    ["creationDataHash", "0x1234"],
    ["creationSimulationCodeHash", keccak256("0xdead")],
    ["liveCodeHash", keccak256("0xbeef")],
    ["deployedGettersVerified", false],
  ])("rejects mismatching proof field %s", (key, value) => {
    const f = fixture();
    Object.assign(f.proof, { [key]: value });
    expect(f.prepare).toThrow("deployment-code-proof-mismatch");
  });
  it("rejects undeployed empty code", () => {
    const f = fixture();
    expect(() =>
      makeTrialAdmission(f.config, "0x", f.proof, "proof.json", proofSha256, true, now),
    ).toThrow("deployment-code-proof-mismatch");
  });
  it.each(["", "a".repeat(63), "0x" + proofSha256, "Z".repeat(64)])(
    "requires an exact lowercase SHA256 proof digest: %s",
    (digest) => {
      const f = fixture();
      expect(() =>
        makeTrialAdmission(f.config, code, f.proof, "proof.json", digest, true, now),
      ).toThrow("deployment-code-proof-mismatch");
    },
  );
  it("does not mutate the supplied configuration or proof", () => {
    const f = fixture();
    const config = structuredClone(f.config);
    const proof = structuredClone(f.proof);
    f.prepare();
    expect(f.config).toEqual(config);
    expect(f.proof).toEqual(proof);
    expect(createSvrClient).not.toHaveBeenCalled();
  });
});

describe("bounded trial CLI rejects incomplete input without network or files", () => {
  it.each([
    [],
    ["--plan"],
    ["--plan", "/not-a-real-deployment-plan.json"],
    ["--plan", "/not-a-real-deployment-plan.json", "--ack"],
    ["--unknown", "/not-a-real-deployment-plan.json", "--ack-bounded-risk"],
    ["--plan", "/not-a-real-deployment-plan.json", "--ack-bounded-risk", "--extra"],
  ])("rejects malformed arguments %j before file or RPC access", async (...argv) => {
    const read = vi.spyOn(fs, "readFileSync");
    const write = vi.spyOn(fs, "writeFileSync");
    const mkdir = vi.spyOn(fs, "mkdirSync");
    await expect(main(argv, {})).rejects.toThrow("Usage:");
    expect(read).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(mkdir).not.toHaveBeenCalled();
    expect(createSvrClient).not.toHaveBeenCalled();
  });
  it.each(["--renew-expired", "--renew-insufficient"])(
    "recognizes %s but still requires explicit public configuration",
    async (flag) => {
      const read = vi.spyOn(fs, "readFileSync");
      const write = vi.spyOn(fs, "writeFileSync");
      await expect(
        main(["--plan", "/not-a-real-deployment-plan.json", "--ack-bounded-risk", flag], {}),
      ).rejects.toThrow("shadow/live requires");
      expect(read).not.toHaveBeenCalled();
      expect(write).not.toHaveBeenCalled();
      expect(createSvrClient).not.toHaveBeenCalled();
    },
  );
  it("requires complete explicit public configuration even with the CLI acknowledgement", async () => {
    const read = vi.spyOn(fs, "readFileSync");
    const write = vi.spyOn(fs, "writeFileSync");
    const mkdir = vi.spyOn(fs, "mkdirSync");
    await expect(
      main(["--plan", "/not-a-real-deployment-plan.json", "--ack-bounded-risk"], {}),
    ).rejects.toThrow("shadow/live requires");
    expect(read).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(mkdir).not.toHaveBeenCalled();
    expect(createSvrClient).not.toHaveBeenCalled();
  });
});

describe("explicit admission renewal (local files and dummy proofs only)", () => {
  const directories: string[] = [];
  afterEach(() => {
    for (const directory of directories.splice(0))
      fs.rmSync(directory, { recursive: true, force: true });
  });
  function localFixture() {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "svr-renew-offline-"));
    directories.push(directory);
    const f = fixture();
    f.config.acceptanceFile = path.join(directory, "admission.json");
    f.config.stateDir = path.join(directory, "state");
    f.config.killSwitchFile = path.join(f.config.stateDir, "STOP");
    fs.mkdirSync(f.config.stateDir);
    const proofBody = JSON.stringify(f.proof, null, 2) + "\n";
    const proofHash = createHash("sha256").update(proofBody).digest("hex");
    const record = makeTrialAdmission(
      f.config,
      code,
      f.proof,
      "admission.json.proof.json",
      proofHash,
      true,
      Date.now() - 24 * 3600 * 1000,
    );
    const original = JSON.stringify(record, null, 2) + "\n";
    fs.writeFileSync(f.config.acceptanceFile, original);
    const proofPath = path.join(directory, record.proofFile);
    fs.writeFileSync(proofPath, proofBody);
    const lockPath = path.join(
      f.config.stateDir,
      `${SVR_BASE.chainId}-${f.config.signer!.toLowerCase()}.lock`,
    );
    const riskPath = lockPath.replace(/\.lock$/, ".risk.jsonl");
    const risk =
      JSON.stringify({
        schema: 2,
        timeZone: "UTC",
        day: "2023-11-14",
        id: "previous-reserved-attempt",
        amount: "100000000000000",
        gasReserve: "10000000000000",
        reservedAt: now,
        trialId: f.config.trial!.id,
      }) + "\n";
    fs.writeFileSync(riskPath, risk);
    const verify = vi.fn(async (proofName: string) => ({
      record: makeTrialAdmission(f.config, code, f.proof, proofName, proofHash, true),
      proofBody,
    }));
    const renew = (mode: boolean | "insufficient-duration" = true) =>
      installTrialAdmission(f.config, mode, true, verify);
    const unchanged = () => {
      expect(fs.readFileSync(f.config.acceptanceFile!, "utf8")).toBe(original);
      expect(fs.readFileSync(proofPath, "utf8")).toBe(proofBody);
      expect(fs.readFileSync(riskPath, "utf8")).toBe(risk);
    };
    return {
      ...f,
      directory,
      proofBody,
      proofPath,
      record,
      original,
      lockPath,
      riskPath,
      risk,
      verify,
      renew,
      unchanged,
    };
  }
  it("archives exact originals, atomically renews the same budget, and never resets risk", async () => {
    const f = localFixture();
    const output = await f.renew();
    expect(f.verify).toHaveBeenCalledOnce();
    expect(output.archiveDirectory).toBeTruthy();
    expect(fs.readFileSync(path.join(output.archiveDirectory!, "admission.json"), "utf8")).toBe(
      f.original,
    );
    expect(
      fs.readFileSync(path.join(output.archiveDirectory!, "admission.json.proof.json"), "utf8"),
    ).toBe(f.proofBody);
    expect(fs.readFileSync(f.proofPath, "utf8")).toBe(f.proofBody);
    expect(fs.readFileSync(f.riskPath, "utf8")).toBe(f.risk);
    const current = JSON.parse(fs.readFileSync(f.config.acceptanceFile!, "utf8"));
    expect(current.expiresAt).toBeGreaterThan(Date.now());
    expect(current.totalRiskWei).toBe(f.record.totalRiskWei);
    expect(current.trialId).toBe(f.record.trialId);
    expect(current.maxAttempts).toBe(f.record.maxAttempts);
    expect(current.proofFile).not.toBe(f.record.proofFile);
    expect(fs.readFileSync(path.join(f.directory, current.proofFile), "utf8")).toBe(f.proofBody);
    expect(fs.existsSync(f.lockPath)).toBe(false);
    expect(createSvrClient).not.toHaveBeenCalled();
  });
  it("renews an expired short run to seven days without resetting the shared budget", async () => {
    const f = localFixture();
    f.config.durationMs = 604800000;
    const before = Date.now();
    const result = await f.renew();
    expect(result.record.expiresAt).toBeGreaterThanOrEqual(before + 608400000);
    expect(result.record.expiresAt).toBeLessThanOrEqual(Date.now() + 608400000);
    expect(result.record.totalRiskWei).toBe(f.record.totalRiskWei);
    expect(result.record.trialId).toBe(f.record.trialId);
    expect(fs.readFileSync(f.riskPath, "utf8")).toBe(f.risk);
    expect(createSvrClient).not.toHaveBeenCalled();
  });
  it("explicitly replaces an unexpired record that cannot cover seven days, preserving budget and risk", async () => {
    const f = localFixture();
    f.config.durationMs = 604800000;
    const previous = JSON.stringify({ ...f.record, expiresAt: Date.now() + 2 * 86400000 });
    fs.writeFileSync(f.config.acceptanceFile!, previous);
    const before = Date.now();
    const result = await f.renew("insufficient-duration");
    expect(result.archiveDirectory).toContain(".superseded-");
    expect(fs.readFileSync(path.join(result.archiveDirectory!, "admission.json"), "utf8")).toBe(
      previous,
    );
    expect(result.record.expiresAt).toBeGreaterThanOrEqual(before + 608400000);
    expect(result.record.totalRiskWei).toBe(f.record.totalRiskWei);
    expect(result.record.trialId).toBe(f.record.trialId);
    expect(result.record.maxAttempts).toBe(f.record.maxAttempts);
    expect(fs.readFileSync(f.riskPath, "utf8")).toBe(f.risk);
    expect(fs.readFileSync(f.proofPath, "utf8")).toBe(f.proofBody);
    expect(fs.existsSync(f.lockPath)).toBe(false);
    expect(createSvrClient).not.toHaveBeenCalled();
  });
  it("also accepts an expired record with the explicit insufficient-duration mode", async () => {
    const f = localFixture();
    const result = await f.renew("insufficient-duration");
    expect(result.archiveDirectory).toContain(".expired-");
    expect(fs.readFileSync(f.riskPath, "utf8")).toBe(f.risk);
  });
  it.each([0, 1, 3600000])(
    "does not replace admission already covering the run plus %s ms",
    async (extra) => {
      const f = localFixture();
      vi.spyOn(Date, "now").mockReturnValue(now);
      const original = JSON.stringify({
        ...f.record,
        expiresAt: now + f.config.durationMs + extra,
      });
      fs.writeFileSync(f.config.acceptanceFile!, original);
      await expect(f.renew("insufficient-duration")).rejects.toThrow(
        "renewal-admission-already-covers-run",
      );
      expect(f.verify).not.toHaveBeenCalled();
      expect(fs.readFileSync(f.config.acceptanceFile!, "utf8")).toBe(original);
      expect(fs.readFileSync(f.riskPath, "utf8")).toBe(f.risk);
      expect(fs.existsSync(f.lockPath)).toBe(false);
    },
  );
  it.each(["STOP", "lock", "budget", "proof", "session", "verification"])(
    "retains the %s safety check for insufficient-duration renewal",
    async (condition) => {
      const f = localFixture();
      f.config.durationMs = 604800000;
      fs.writeFileSync(
        f.config.acceptanceFile!,
        JSON.stringify({
          ...f.record,
          expiresAt: Date.now() + 2 * 86400000,
          ...(condition === "session" ? { trialId: "different-session" } : {}),
        }),
      );
      if (condition === "STOP") fs.writeFileSync(f.config.killSwitchFile, "stop");
      if (condition === "lock") fs.writeFileSync(f.lockPath, "existing-run");
      if (condition === "budget")
        fs.writeFileSync(f.riskPath, f.risk.replace('"100000000000000"', '"1000000000000000"'));
      if (condition === "proof") fs.writeFileSync(f.proofPath, "{}\n");
      if (condition === "verification")
        f.verify.mockRejectedValue(new Error("deployment-source-or-funding-failed"));
      const admission = fs.readFileSync(f.config.acceptanceFile!);
      const risk = fs.readFileSync(f.riskPath);
      const proof = fs.readFileSync(f.proofPath);
      await expect(f.renew("insufficient-duration")).rejects.toThrow();
      expect(fs.readFileSync(f.config.acceptanceFile!)).toEqual(admission);
      expect(fs.readFileSync(f.riskPath)).toEqual(risk);
      expect(fs.readFileSync(f.proofPath)).toEqual(proof);
      expect(f.verify).toHaveBeenCalledTimes(condition === "verification" ? 1 : 0);
    },
  );
  it("requires acknowledgement for insufficient-duration renewal", async () => {
    const f = localFixture();
    await expect(
      installTrialAdmission(f.config, "insufficient-duration", false, f.verify),
    ).rejects.toThrow("acknowledgement-required");
    f.unchanged();
  });
  it.each([0, -1, NaN, Infinity])(
    "rejects malformed original expiry %s without renewal",
    async (expiresAt) => {
      const f = localFixture();
      fs.writeFileSync(f.config.acceptanceFile!, JSON.stringify({ ...f.record, expiresAt }));
      await expect(f.renew("insufficient-duration")).rejects.toThrow("renewal-invalid-expiry");
      expect(f.verify).not.toHaveBeenCalled();
    },
  );
  it.each(["too-short", "too-long"])(
    "refuses a verified admission with %s coverage",
    async (kind) => {
      const f = localFixture();
      f.config.durationMs = 604800000;
      await expect(
        installTrialAdmission(f.config, true, true, async (name) => {
          const result = await f.verify(name);
          result.record.expiresAt = Date.now() + (kind === "too-short" ? 604799999 : 608500000);
          return result;
        }),
      ).rejects.toThrow("verified-admission-mismatch");
      f.unchanged();
    },
  );
  it("requires both explicit renewal and bounded-risk acknowledgement", async () => {
    const f = localFixture();
    await expect(installTrialAdmission(f.config, false, true, f.verify)).rejects.toThrow(
      "admission-already-exists",
    );
    await expect(installTrialAdmission(f.config, true, false, f.verify)).rejects.toThrow(
      "acknowledgement-required",
    );
    expect(f.verify).not.toHaveBeenCalled();
    f.unchanged();
  });
  it.each([
    ["chainId", 1],
    ["solver", zeroAddress],
    ["trialId", "new-budget-session"],
    ["totalRiskWei", "2000000000000000"],
    ["maxAttempts", 1],
  ])("rejects changed session field %s before verification", async (key, value) => {
    const f = localFixture();
    fs.writeFileSync(f.config.acceptanceFile!, JSON.stringify({ ...f.record, [key]: value }));
    const before = fs.readFileSync(f.config.acceptanceFile!);
    await expect(f.renew()).rejects.toThrow("renewal-session-or-budget-mismatch");
    expect(f.verify).not.toHaveBeenCalled();
    expect(fs.readFileSync(f.config.acceptanceFile!)).toEqual(before);
    expect(fs.existsSync(f.lockPath)).toBe(false);
  });
  it("rejects an unexpired record without rewriting it", async () => {
    const f = localFixture();
    fs.writeFileSync(
      f.config.acceptanceFile!,
      JSON.stringify({ ...f.record, expiresAt: Date.now() + 1000 }),
    );
    await expect(f.renew()).rejects.toThrow("renewal-requires-expired");
    expect(f.verify).not.toHaveBeenCalled();
  });
  it.each(["lock", "STOP"])("does not renew while %s is present", async (kind) => {
    const f = localFixture();
    const file = kind === "lock" ? f.lockPath : f.config.killSwitchFile;
    fs.writeFileSync(file, "keep-original-marker");
    await expect(f.renew()).rejects.toThrow();
    expect(f.verify).not.toHaveBeenCalled();
    expect(fs.readFileSync(file, "utf8")).toBe("keep-original-marker");
    f.unchanged();
  });
  it("preserves originals and releases its lock when deployment verification fails", async () => {
    const f = localFixture();
    f.verify.mockRejectedValue(new Error("deployment-source-or-funding-failed"));
    await expect(f.renew()).rejects.toThrow("deployment-source-or-funding-failed");
    f.unchanged();
    expect(fs.existsSync(f.lockPath)).toBe(false);
    expect(fs.readdirSync(f.directory).some((name) => name.includes(".expired-"))).toBe(false);
  });
  it("refuses a tampered old proof and a symlink admission", async () => {
    const f = localFixture();
    fs.writeFileSync(f.proofPath, "{}\n");
    await expect(f.renew()).rejects.toThrow("renewal-proof-hash-mismatch");
    expect(f.verify).not.toHaveBeenCalled();
    fs.unlinkSync(f.config.acceptanceFile!);
    fs.symlinkSync(f.proofPath, f.config.acceptanceFile!);
    await expect(f.renew()).rejects.toThrow();
    expect(fs.lstatSync(f.config.acceptanceFile!).isSymbolicLink()).toBe(true);
  });
  it("blocks a second renewal on the same live-run lock", async () => {
    const f = localFixture();
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = installTrialAdmission(f.config, true, true, async (name) => {
      await hold;
      return f.verify(name);
    });
    await expect(f.renew()).rejects.toThrow();
    expect(fs.existsSync(f.lockPath)).toBe(true);
    release();
    await first;
    expect(f.verify).toHaveBeenCalledOnce();
    expect(fs.existsSync(f.lockPath)).toBe(false);
  });
  it("rechecks STOP after verification and retains originals", async () => {
    const f = localFixture();
    await expect(
      installTrialAdmission(f.config, true, true, async (name) => {
        const result = await f.verify(name);
        fs.writeFileSync(f.config.killSwitchFile, "stop");
        return result;
      }),
    ).rejects.toThrow("renewal-stop-present");
    f.unchanged();
  });
  it("rejects exhausted session budget without resetting its journal", async () => {
    const f = localFixture();
    const spent = f.risk.replace('"100000000000000"', '"1000000000000000"');
    fs.writeFileSync(f.riskPath, spent);
    await expect(f.renew()).rejects.toThrow("trial-budget-or-attempts-exhausted");
    expect(f.verify).not.toHaveBeenCalled();
    expect(fs.readFileSync(f.riskPath, "utf8")).toBe(spent);
  });
  it("leaves the original pair intact if atomic commit fails", async () => {
    const f = localFixture();
    vi.spyOn(fs, "renameSync").mockImplementation(() => {
      throw new Error("simulated-rename-failure");
    });
    await expect(f.renew()).rejects.toThrow("simulated-rename-failure");
    f.unchanged();
    expect(fs.existsSync(f.lockPath)).toBe(false);
    expect(
      fs.readdirSync(f.directory).filter((name) => name.startsWith("admission.json.proof-")),
    ).toEqual([]);
  });
  it("detects admission changes made while deployment checks are in flight", async () => {
    const f = localFixture();
    await expect(
      installTrialAdmission(f.config, true, true, async (name) => {
        const result = await f.verify(name);
        fs.writeFileSync(f.config.acceptanceFile!, f.original + " ");
        return result;
      }),
    ).rejects.toThrow("renewal-original-files-changed");
    expect(fs.readFileSync(f.config.acceptanceFile!, "utf8")).toBe(f.original + " ");
    expect(fs.readFileSync(f.proofPath, "utf8")).toBe(f.proofBody);
  });
  it("requires deployment code identity to survive renewal", async () => {
    const f = localFixture();
    await expect(
      installTrialAdmission(f.config, true, true, async (name) => {
        const result = await f.verify(name);
        result.record.solverCodeHash = keccak256("0xffff");
        return result;
      }),
    ).rejects.toThrow("verified-admission-mismatch");
    f.unchanged();
  });
  it("does not change originals when archival creation fails", async () => {
    const f = localFixture();
    const original = fs.mkdtempSync.bind(fs);
    vi.spyOn(fs, "mkdtempSync").mockImplementation((prefix, options) => {
      if (String(prefix).includes(".expired-")) throw new Error("simulated-archive-failure");
      return original(prefix, options);
    });
    await expect(f.renew()).rejects.toThrow("simulated-archive-failure");
    f.unchanged();
    expect(fs.existsSync(f.lockPath)).toBe(false);
  });
  it("accepts a tighter gas-profit policy while keeping the original session and budget", async () => {
    const f = localFixture();
    f.config.trial!.allowGasLoss = false;
    const installed = await f.renew();
    expect(installed.record.configFingerprint).not.toBe(f.record.configFingerprint);
    expect(installed.record.totalRiskWei).toBe(f.record.totalRiskWei);
    expect(fs.readFileSync(f.riskPath, "utf8")).toBe(f.risk);
  });
  it("does not delete a pre-existing first-admission proof on exclusive-write failure", async () => {
    const f = localFixture();
    fs.unlinkSync(f.config.acceptanceFile!);
    await expect(installTrialAdmission(f.config, false, true, f.verify)).rejects.toThrow();
    expect(fs.readFileSync(f.proofPath, "utf8")).toBe(f.proofBody);
    expect(fs.existsSync(f.config.acceptanceFile!)).toBe(false);
    expect(fs.existsSync(f.lockPath)).toBe(false);
  });
});
