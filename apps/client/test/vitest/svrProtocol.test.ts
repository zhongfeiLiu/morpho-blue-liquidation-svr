import fs from "node:fs";

import { SVR_BASE as B, SVR_DOMAIN, svrConfig } from "@morpho-blue-liquidation-bot/config/svrAtlas";
import {
  encodeAbiParameters,
  encodeFunctionData,
  decodeFunctionData,
  zeroHash,
  hashTypedData,
  keccak256,
  stringToHex,
  zeroAddress,
} from "viem";
import { describe, it, expect } from "vitest";

import { safeError } from "../../src/svr/logging.js";
import {
  parseAuction,
  reportAbi,
  forwardAbi,
  solverAbi,
  solverTypes,
  wireOperation,
  queryAuthenticationMessage,
} from "../../src/svr/protocol.js";

import { cfg, frame, operation, signer, path } from "./svrFixtures.js";
describe("SVR configuration and protocol", () => {
  it.each([1, 2, 3])(
    "decodes actual historical cbXRP report %s (reconstructed notification, not gateway capture)",
    (id) => {
      const fixture = JSON.parse(
        fs.readFileSync(`apps/client/test/fixtures/svr-history-${id}.json`, "utf8"),
      );
      expect(fixture.notCapturedGatewayTraffic).toBe(true);
      expect(parseAuction(fixture.notification)?.medianPrice).toBe(
        [147190561n, 146443000n, 145620072n][id - 1],
      );
      expect(parseAuction(fixture.notification)?.aggregator).toBe(B.aggregator);
    },
  );
  it("matches the live verification contract hash captured in read-only parity check", () => {
    expect(
      hashTypedData({
        domain: SVR_DOMAIN,
        types: solverTypes,
        primaryType: "SolverOperation",
        message: operation(),
      }),
    ).toBe("0x314c09920d76116ab711e33e296a13c25417e3b28ce5bdca98e7a076be45a43c");
  });

  it("defaults observe and ignores legacy key", () => {
    expect(svrConfig({ PRIVATE_KEY: "must-not-read" }).mode).toBe("observe");
  });
  it("requires separate configuration for shadow", () => {
    expect(() => svrConfig({ SVR_MODE: "shadow" })).toThrow("separately deployed");
  });
  it("live cannot be activated by mode alone", () => {
    expect(() =>
      svrConfig({
        SVR_MODE: "live",
        SVR_SOLVER_ADDRESS: signer,
        SVR_SIGNER_ADDRESS: signer,
        SVR_COLLATERAL_TO_LOAN_PATH: path(B.collateral, B.usdc),
        SVR_LOAN_TO_WETH_PATH: path(B.usdc, B.weth),
      }),
    ).toThrow("not authorized");
  });
  it.each(["-1", "0", "NaN"])("rejects repay cap %s", (v) => {
    expect(() => svrConfig({ SVR_MAX_REPAY_USDC: v })).toThrow();
  });
  it("rejects reversed route", () => {
    expect(() => svrConfig({ SVR_COLLATERAL_TO_LOAN_PATH: path(B.usdc, B.collateral) })).toThrow(
      "endpoints",
    );
  });
  it("rejects insecure gateway and excessive bid fraction", () => {
    expect(() => svrConfig({ SVR_GATEWAY_URL: "ws://localhost" })).toThrow();
    expect(() => svrConfig({ SVR_BID_BPS: "10000" })).toThrow();
  });
  it("accepts a fully consistent auction", () => {
    const a = parseAuction(frame(), 123)!;
    expect(a.receivedAt).toBe(123);
    expect(a.medianPrice).toBe(146443000n);
    expect(a.deadline).toBe(110n);
  });
  it.each(["chainId", "to", "control", "dapp"])("filters wrong %s", (field) => {
    const raw = frame();
    (raw.partial_user_operation as Record<string, string | object>)[field] =
      field === "chainId" ? "0x1" : zeroAddress;
    expect(parseAuction(raw)).toBeUndefined();
  });
  it("filters other feed", () => {
    const f = frame();
    f.partial_user_operation.hints.aggregator = zeroAddress;
    expect(parseAuction(f)).toBeUndefined();
  });
  it("rejects changed median", () => {
    const f = frame();
    f.partial_user_operation.hints.medianPrice = "0x1";
    expect(() => parseAuction(f)).toThrow("median");
  });
  it("rejects unsorted raw report", () => {
    const f = frame();
    f.partial_user_operation.hints.rawReport = encodeAbiParameters(reportAbi, [
      1,
      zeroHash,
      [3n, 1n, 2n],
      1n,
    ]);
    expect(() => parseAuction(f)).toThrow();
  });
  it("rejects report inconsistent with signed transmit", () => {
    const f = frame();
    f.partial_user_operation.hints.rawReport = encodeAbiParameters(reportAbi, [
      2,
      zeroHash,
      [146443000n],
      1n,
    ]);
    expect(() => parseAuction(f)).toThrow("Forward report");
  });
  it("rejects wrong forwarded target", () => {
    const f = frame();
    const call = decodeFunctionData({
      abi: forwardAbi,
      data: f.partial_user_operation.hints.forwardData,
    });
    f.partial_user_operation.hints.forwardData = encodeFunctionData({
      abi: forwardAbi,
      functionName: "forward",
      args: [zeroAddress, call.args[1]],
    });
    expect(() => parseAuction(f)).toThrow("Forward target");
  });
  it("rejects malformed quantities and huge uint", () => {
    for (const v of ["1", "-1", "0x" + "f".repeat(65)]) {
      const f = frame();
      f.partial_user_operation.gas = v as `0x${string}`;
      expect(() => parseAuction(f)).toThrow();
    }
  });
  it("serializes quantities to hex without signature/type mixing", () => {
    const op = operation();
    expect(wireOperation(op, "0xaabb")).toMatchObject({
      gas: "0xf4240",
      bidAmount: "0x64",
      signature: "0xaabb",
    });
  });
  it("uses verification EIP712 domain; query auth is a different payload", () => {
    const op = operation();
    const correct = hashTypedData({
      domain: SVR_DOMAIN,
      types: solverTypes,
      primaryType: "SolverOperation",
      message: op,
    });
    expect(correct).not.toBe(
      hashTypedData({
        domain: { ...SVR_DOMAIN, verifyingContract: B.atlas },
        types: solverTypes,
        primaryType: "SolverOperation",
        message: op,
      }),
    );
    expect(correct).not.toBe(
      keccak256(stringToHex(queryAuthenticationMessage(parseAuction(frame())!, signer))),
    );
  });
  it("matches compiled Solidity execute selector", () => {
    const abi = JSON.parse(fs.readFileSync("contracts/atlas/MorphoAtlasSolver.abi.json", "utf8"));
    const plan = {
      marketParams: {
        loanToken: B.usdc,
        collateralToken: B.collateral,
        oracle: B.oracle,
        irm: B.irm,
        lltv: B.lltv,
      },
      borrower: signer,
      seizedAssets: 1n,
      maxRepaidAssets: 1n,
      collateralToLoanPath: cfg().collateralToLoanPath!,
      loanToWethPath: cfg().loanToWethPath!,
      minLoanOut: 2n,
      minNativeOut: 1n,
      deadlineBlock: 110n,
    };
    const data = encodeFunctionData({ abi: solverAbi, functionName: "execute", args: [plan] });
    expect(data.slice(0, 10)).toBe("0xe4cb7a43");
    expect(encodeFunctionData({ abi, functionName: "execute", args: [plan] })).toBe(data);
  });
  it("does not leak RPC URLs or signatures from errors", () => {
    expect(safeError(new Error("https://rpc.example/secret-token"))).toBe("Error");
    expect(safeError(new Error("0x" + "a".repeat(130)))).toBe("Error");
    expect(safeError(new Error("auction-too-old"))).toBe("auction-too-old");
  });
});
