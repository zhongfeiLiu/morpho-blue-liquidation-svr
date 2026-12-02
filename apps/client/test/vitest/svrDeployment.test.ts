import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  SVR_BASE,
  SVR_DEPLOYMENT,
  svrDeploymentConfig,
} from "@morpho-blue-liquidation-bot/config/svrAtlas";
import { decodeAbiParameters, type Hex, zeroAddress } from "viem";
import { afterEach, describe, it, expect } from "vitest";

import { loadDeploymentArtifact, prepareDeployment } from "../../src/svr/prepareDeployment.js";

import { signer } from "./svrFixtures.js";

const contractDirectory = path.resolve("contracts/atlas");
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
function copied() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "svr-unsigned-"));
  dirs.push(dir);
  fs.cpSync(contractDirectory, dir, {
    recursive: true,
    filter: (source) =>
      !source.includes(`${path.sep}cache${path.sep}`) && !source.endsWith(`${path.sep}cache`),
  });
  return dir;
}
function configured() {
  return svrDeploymentConfig({
    SVR_SIGNER_ADDRESS: signer,
    SVR_DEPLOYMENT_USE_HISTORICAL_ROUTES: "true",
  });
}
describe("offline unsigned deployment preparation", () => {
  it("matches fresh artifact to current source files and ABI", () => {
    const a = loadDeploymentArtifact(contractDirectory);
    expect(a.metadata.compiler.version).toBe(SVR_DEPLOYMENT.compiler);
    expect(a.bytecode.object.startsWith("0x")).toBe(true);
  });
  it("missing owner produces no dummy-address transaction", () => {
    const report = prepareDeployment(
      svrDeploymentConfig({ SVR_DEPLOYMENT_USE_HISTORICAL_ROUTES: "true" }),
      loadDeploymentArtifact(contractDirectory),
    );
    expect(report.missing).toEqual(["SVR_SIGNER_ADDRESS"]);
    expect(report.transaction).toBeNull();
    expect(report.owner).toBeNull();
  });
  it("missing paths blocks encoding instead of guessing a pool", () => {
    const report = prepareDeployment(
      svrDeploymentConfig({ SVR_SIGNER_ADDRESS: signer }),
      loadDeploymentArtifact(contractDirectory),
    );
    expect(report.missing).toHaveLength(2);
    expect(report.transaction).toBeNull();
  });
  it("encodes creation bytecode plus exact constructor tuple; omits to and from", () => {
    const a = loadDeploymentArtifact(contractDirectory),
      report = prepareDeployment(configured(), a);
    expect(report.transaction).toMatchObject({ chainId: "0x2105", value: "0x0" });
    expect(report.transaction).not.toHaveProperty("to");
    expect(report.transaction).not.toHaveProperty("from");
    expect(report.readyToBroadcast).toBe(false);
    expect(report.signatureProduced).toBe(false);
    const constructor = a.abi.find((x) => x.type === "constructor");
    if (!constructor || constructor.type !== "constructor") throw new Error("missing-constructor");
    const suffix: Hex = `0x${report.transaction!.data.slice(a.bytecode.object.length)}`;
    const args = decodeAbiParameters(constructor.inputs, suffix);
    expect(args[2]).toBe(signer);
    expect(args[0]).toBe(SVR_BASE.weth);
    expect(args[8]).toEqual(report.limits);
  });
  it("rejects zero owner and zero bid in constructor", () => {
    const a = loadDeploymentArtifact(contractDirectory);
    expect(() =>
      prepareDeployment(svrDeploymentConfig({ SVR_SIGNER_ADDRESS: zeroAddress }), a),
    ).toThrow("zero-owner");
    expect(() => prepareDeployment(svrDeploymentConfig({ SVR_MAX_BID_ETH: "0" }), a)).toThrow(
      "constructor-limits",
    );
  });
  it("ignores live request and private keys during offline preparation", () => {
    const input = svrDeploymentConfig({
      SVR_MODE: "live",
      SVR_PRIVATE_KEY: "must-not-use",
      PRIVATE_KEY: "must-not-use",
    });
    expect(input.config.mode).toBe("observe");
    const json = JSON.stringify(input, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
    expect(json).not.toContain("must-not-use");
  });
  it("binds explicit deployer separately rather than assuming owner deploys", () => {
    const input = configured();
    input.deployer = SVR_BASE.usdc;
    const report = prepareDeployment(input, loadDeploymentArtifact(contractDirectory));
    expect(report.owner).toBe(signer);
    expect(report.transaction?.from).toBe(SVR_BASE.usdc);
  });
  it("rejects changed source instead of reusing a stale artifact", () => {
    const dir = copied();
    fs.appendFileSync(path.join(dir, "src/MorphoAtlasSolver.sol"), "\n// changed\n");
    expect(() => loadDeploymentArtifact(dir)).toThrow("source-hash-mismatch");
  });
  it("rejects mismatched exported ABI", () => {
    const dir = copied();
    fs.writeFileSync(path.join(dir, SVR_DEPLOYMENT.abi), "[]");
    expect(() => loadDeploymentArtifact(dir)).toThrow("ABI-artifact-mismatch");
  });
  it("rejects non-creation bytecode placeholders and wrong compiler", () => {
    const dir = copied(),
      file = path.join(dir, SVR_DEPLOYMENT.artifact),
      a = JSON.parse(fs.readFileSync(file, "utf8"));
    a.bytecode.object = "0x__$notLinked$__";
    fs.writeFileSync(file, JSON.stringify(a));
    expect(() => loadDeploymentArtifact(dir)).toThrow("creation-bytecode");
    a.metadata.compiler.version = "0.8.99";
    fs.writeFileSync(file, JSON.stringify(a));
    expect(() => loadDeploymentArtifact(dir)).toThrow("compiler");
  });
});
