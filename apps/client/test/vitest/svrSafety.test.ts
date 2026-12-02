import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { SVR_BASE as B, SVR_DOMAIN } from "@morpho-blue-liquidation-bot/config/svrAtlas";
import {
  keccak256,
  hashTypedData,
  createPublicClient,
  custom,
  encodeAbiParameters,
  encodeFunctionResult,
  multicall3Abi,
  type Hex,
} from "viem";
import { base } from "viem/chains";
import { afterEach, describe, it, expect, vi } from "vitest";

import { solverTypes } from "../../src/svr/protocol.js";
import {
  RiskJournal,
  checkAcceptance,
  configFingerprint,
  preflight,
  verifyPayload,
  verifyPayloadAndBond,
} from "../../src/svr/safety.js";
import type { SvrClient } from "../../src/svr/strategy.js";

import { cfg, operation } from "./svrFixtures.js";
const dirs: string[] = [];
function tmp() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "svr-test-"));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  vi.restoreAllMocks();
});
describe("Atlas safety checks", () => {
  it("uses deployed lowercase atlas getter and validates immutable market/routes", async () => {
    const c = cfg(),
      client = {
        getChainId: vi.fn(async () => 8453),
        getCode: vi.fn(async () => "0x1234"),
        multicall: vi
          .fn()
          .mockResolvedValueOnce([
            SVR_DOMAIN.verifyingContract,
            [
              "0x0f",
              SVR_DOMAIN.name,
              SVR_DOMAIN.version,
              8453n,
              SVR_DOMAIN.verifyingContract,
              "0x" + "0".repeat(64),
              [],
            ],
            1500000,
          ])
          .mockResolvedValueOnce([
            c.signer,
            B.atlas,
            B.weth,
            B.morpho,
            B.router,
            B.marketId,
            keccak256(c.collateralToLoanPath!),
            keccak256(c.loanToWethPath!),
            c.maxRepayAssets,
            c.maxBidWei,
            c.minNetProfitWei,
            c.maxSeizedAssets,
          ]),
      };
    await expect(preflight(c, client as unknown as SvrClient)).resolves.toMatchObject({
      domainVerified: true,
    });
    expect(
      client.multicall.mock.calls[1]![0].contracts.map(
        (x: { functionName: string }) => x.functionName,
      ),
    ).toContain("atlas");
  });
  it("rejects a wrong network before other calls", async () => {
    await expect(
      preflight(cfg(), { getChainId: async () => 1 } as unknown as SvrClient),
    ).rejects.toThrow("Wrong SVR chain");
  });
  it("rejects wrong EIP712 version", async () => {
    const client = {
      getChainId: async () => 8453,
      multicall: async () => [
        SVR_DOMAIN.verifyingContract,
        ["0x0f", SVR_DOMAIN.name, "1.0.0", 8453n, SVR_DOMAIN.verifyingContract, "0x", []],
        1500000,
      ],
    };
    await expect(preflight(cfg(), client as unknown as SvrClient)).rejects.toThrow(
      "domain mismatch",
    );
  });
  it("requires local EIP712 hash to match onchain verification", async () => {
    const op = operation(),
      hash = hashTypedData({
        domain: SVR_DOMAIN,
        types: solverTypes,
        primaryType: "SolverOperation",
        message: op,
      });
    await expect(
      verifyPayload({ readContract: async () => hash } as unknown as SvrClient, op),
    ).resolves.toBe(hash);
    await expect(
      verifyPayload({ readContract: async () => "0x00" } as unknown as SvrClient, op),
    ).rejects.toThrow("hash mismatch");
  });
  it("combines the complete payload hash and exact sender bond in one strict multicall", async () => {
    const op = operation();
    const hash = hashTypedData({
      domain: SVR_DOMAIN,
      types: solverTypes,
      primaryType: "SolverOperation",
      message: op,
    });
    const multicall = vi.fn(async () => [hash, 123n]);
    expect(await verifyPayloadAndBond({ multicall } as unknown as SvrClient, op)).toBe(123n);
    expect(multicall).toHaveBeenCalledWith(
      expect.objectContaining({
        allowFailure: false,
        batchSize: 32768,
        contracts: [
          expect.objectContaining({
            address: SVR_DOMAIN.verifyingContract,
            functionName: "getSolverPayload",
            args: [{ ...op, signature: "0x" }],
          }),
          expect.objectContaining({
            address: B.atlas,
            functionName: "balanceOfBonded",
            args: [op.from],
          }),
        ],
      }),
    );
    expect(multicall).toHaveBeenCalledOnce();
  });
  it("keeps a >1024-byte full operation and bond in one actual viem eth_call", async () => {
    const op = { ...operation(), data: ("0x" + "ab".repeat(4096)) as Hex };
    const hash = hashTypedData({
      domain: SVR_DOMAIN,
      types: solverTypes,
      primaryType: "SolverOperation",
      message: op,
    });
    const request = vi.fn(async ({ method }: { method: string }) => {
      expect(method).toBe("eth_call");
      return encodeFunctionResult({
        abi: multicall3Abi,
        functionName: "aggregate3",
        result: [
          { success: true, returnData: encodeAbiParameters([{ type: "bytes32" }], [hash]) },
          { success: true, returnData: encodeAbiParameters([{ type: "uint256" }], [123n]) },
        ],
      });
    });
    const client = createPublicClient({
      chain: base,
      transport: custom({ request }, { retryCount: 0 }),
    });
    expect(await verifyPayloadAndBond(client as unknown as SvrClient, op)).toBe(123n);
    expect(request).toHaveBeenCalledOnce();
  });
  it.each(["data", "bidAmount", "deadline"])(
    "combined verification rejects a changed %s instead of inheriting the prior operation hash",
    async (field) => {
      const op = operation();
      const hash = hashTypedData({
        domain: SVR_DOMAIN,
        types: solverTypes,
        primaryType: "SolverOperation",
        message: op,
      });
      const changed = {
        ...op,
        [field]: field === "data" ? "0xabcd" : op[field as "bidAmount" | "deadline"] + 1n,
      };
      await expect(
        verifyPayloadAndBond(
          { multicall: async () => [hash, 123n] } as unknown as SvrClient,
          changed,
        ),
      ).rejects.toThrow("hash mismatch");
    },
  );
  it.each([undefined, -1n])(
    "combined verification refuses malformed bonded balance %s",
    async (balance) => {
      const op = operation();
      const hash = hashTypedData({
        domain: SVR_DOMAIN,
        types: solverTypes,
        primaryType: "SolverOperation",
        message: op,
      });
      await expect(
        verifyPayloadAndBond(
          { multicall: async () => [hash, balance] } as unknown as SvrClient,
          op,
        ),
      ).rejects.toThrow("invalid-bonded-balance");
    },
  );
  it("does not fall back or treat an aggregate RPC failure as a verified zero-gas operation", async () => {
    const multicall = vi.fn(async () => {
      throw Error("aggregate-failed");
    });
    await expect(
      verifyPayloadAndBond({ multicall } as unknown as SvrClient, operation()),
    ).rejects.toThrow("aggregate-failed");
    expect(multicall).toHaveBeenCalledOnce();
  });
  it("risk reservation survives restart and rejects duplicate auction", () => {
    const file = path.join(tmp(), "risk.jsonl");
    new RiskJournal(file, 100n).reserve("a", 50n, 10n, 100n);
    expect(() => {
      new RiskJournal(file, 100n).reserve("a", 1n, 1n, 100n);
    }).toThrow("already-reserved");
    expect(() => {
      new RiskJournal(file, 100n).reserve("b", 51n, 1n, 100n);
    }).toThrow("daily-risk");
  });
  it("reserves bonded gas across concurrent auction IDs", () => {
    const j = new RiskJournal(path.join(tmp(), "risk"), 1000n);
    j.reserve("a", 100n, 10n, 15n);
    expect(() => {
      j.reserve("b", 100n, 10n, 15n);
    }).toThrow("bonded-gas");
  });
  it("malformed journal fails closed", () => {
    const file = path.join(tmp(), "risk");
    fs.writeFileSync(file, "broken\n");
    expect(() => {
      new RiskJournal(file, 100n).reserve("a", 1n, 1n, 100n);
    }).toThrow();
  });
  it("does not accept shadow/forecast as full Atlas replay", () => {
    const c = cfg("live"),
      dir = tmp();
    c.acceptanceFile = path.join(dir, "acceptance.json");
    const code = "0x1234",
      r = {
        kind: "historical-fixture-arithmetic-replay",
        solver: c.solver,
        solverCodeHash: keccak256(code),
        passed: true,
        forecastOnly: true,
        cases: [{ solverSuccess: true, inventoryPreserved: true, netProfitPositive: true }],
      };
    const body = JSON.stringify(r);
    fs.writeFileSync(path.join(dir, "replay.json"), body);
    fs.writeFileSync(
      c.acceptanceFile,
      JSON.stringify({
        schema: 1,
        authorized: true,
        fullAtlasReplayPassed: true,
        chainId: 8453,
        configFingerprint: configFingerprint(c),
        solverCodeHash: keccak256(code),
        solver: c.solver,
        expiresAt: Date.now() + 10000,
        replayEvidenceFile: "replay.json",
        replayEvidenceSha256: createHash("sha256").update(body).digest("hex"),
      }),
    );
    expect(() => {
      checkAcceptance(c, code);
    }).toThrow("Forecast/mocks");
  });
  it("binds acceptance to config and expiry", () => {
    const c = cfg("live");
    c.acceptanceFile = path.join(tmp(), "acceptance.json");
    fs.writeFileSync(
      c.acceptanceFile,
      JSON.stringify({
        schema: 1,
        authorized: true,
        fullAtlasReplayPassed: true,
        chainId: 8453,
        configFingerprint: "wrong",
        solverCodeHash: keccak256("0x1234"),
        solver: c.solver,
        expiresAt: Date.now() - 1,
      }),
    );
    expect(() => {
      checkAcceptance(c, "0x1234");
    }).toThrow("stale or different");
  });
  it("ignores RPC secrets in fingerprint but binds bid caps", () => {
    const c = cfg();
    expect(configFingerprint({ ...c, rpcUrl: "https://secret/key" })).toBe(configFingerprint(c));
    expect(configFingerprint({ ...c, snapshotRpcUrl: "https://secondary.invalid" })).toBe(
      configFingerprint(c),
    );
    expect(configFingerprint({ ...c, maxBidWei: 1n })).not.toBe(configFingerprint(c));
  });
  it("binds daily timezone, daily limit and per-auction risk to acceptance fingerprint", () => {
    const c = cfg();
    for (const change of [
      { riskDayTimeZone: "UTC" },
      { dailyRiskWei: c.dailyRiskWei - 1n },
      { maxAuctionRiskWei: c.maxAuctionRiskWei - 1n },
      { maxGasReserveWei: c.maxGasReserveWei - 1n },
    ])
      expect(configFingerprint({ ...c, ...change })).not.toBe(configFingerprint(c));
  });
});

describe("SGT risk days and conservative legacy accounting", () => {
  const at = (iso: string) => Date.parse(iso);
  function legacy(file: string, reservedAt: number, amount = "60", extra: object = {}) {
    fs.writeFileSync(
      file,
      JSON.stringify({
        day: new Date(reservedAt).toISOString().slice(0, 10),
        id: "legacy",
        amount,
        gasReserve: "1",
        reservedAt,
        ...extra,
      }) + "\n",
    );
  }
  it("records 22:00 SGT as the local date and resets at the next local midnight", () => {
    const file = path.join(tmp(), "risk"),
      j = new RiskJournal(file, 100n);
    j.reserve("22:00", 60n, 1n, 100n, at("2026-10-01T14:00:00Z"));
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toMatchObject({
      schema: 2,
      timeZone: "Asia/Singapore",
      day: "2026-10-01",
    });
    expect(() => {
      j.reserve("before-midnight", 41n, 1n, 100n, at("2026-10-01T15:59:59Z"));
    }).toThrow("daily-risk");
    new RiskJournal(file, 100n).reserve("midnight", 60n, 1n, 100n, at("2026-10-01T16:00:00Z"));
    expect(() => {
      new RiskJournal(file, 100n).reserve("next-22:00", 41n, 1n, 100n, at("2026-10-02T14:00:00Z"));
    }).toThrow("daily-risk");
  });
  it("UTC midnight does not reset the same SGT day", () => {
    const j = new RiskJournal(path.join(tmp(), "risk"), 100n);
    j.reserve("local-midnight", 60n, 1n, 100n, at("2026-10-01T16:00:00Z"));
    expect(() => {
      j.reserve("utc-midnight", 41n, 1n, 100n, at("2026-10-02T00:00:00Z"));
    }).toThrow("daily-risk");
  });
  it("an explicit UTC policy is honored rather than the machine timezone", () => {
    const file = path.join(tmp(), "risk"),
      j = new RiskJournal(file, 100n, "UTC");
    j.reserve("before", 60n, 1n, 100n, at("2026-10-01T23:59:59Z"));
    j.reserve("after", 60n, 1n, 100n, at("2026-10-02T00:00:00Z"));
    expect(
      fs
        .readFileSync(file, "utf8")
        .trim()
        .split("\n")
        .map((r) => JSON.parse(r).day),
    ).toEqual(["2026-10-01", "2026-10-02"]);
  });
  it("does not release legacy UTC risk at the new SGT midnight", () => {
    const file = path.join(tmp(), "risk");
    legacy(file, at("2026-10-01T02:00:00Z"));
    expect(() => {
      new RiskJournal(file, 100n).reserve("new", 41n, 1n, 100n, at("2026-10-01T16:05:00Z"));
    }).toThrow("daily-risk");
  });
  it("does not release legacy risk at UTC midnight when its SGT day is still current", () => {
    const file = path.join(tmp(), "risk");
    legacy(file, at("2026-10-01T18:00:00Z"));
    expect(() => {
      new RiskJournal(file, 100n).reserve("new", 41n, 1n, 100n, at("2026-10-02T00:05:00Z"));
    }).toThrow("daily-risk");
  });
  it("legacy UTC constraint also counts migrated rows from the preceding SGT day", () => {
    const file = path.join(tmp(), "risk");
    legacy(file, at("2026-10-01T02:00:00Z"), "20");
    new RiskJournal(file, 100n).reserve("migrated", 50n, 1n, 100n, at("2026-10-01T14:00:00Z"));
    expect(() => {
      new RiskJournal(file, 100n).reserve(
        "local-next-day",
        31n,
        1n,
        100n,
        at("2026-10-01T16:05:00Z"),
      );
    }).toThrow("daily-risk");
    new RiskJournal(file, 100n).reserve(
      "exact-original-budget",
      30n,
      1n,
      100n,
      at("2026-10-01T16:05:00Z"),
    );
  });
  it("old rows without a gasReserve reserve their full amount for bonded gas", () => {
    const file = path.join(tmp(), "risk");
    legacy(file, at("2026-10-01T14:00:00Z"), "60", { gasReserve: undefined });
    expect(() => {
      new RiskJournal(file, 100n).reserve("new", 1n, 1n, 60n, at("2026-10-01T14:01:00Z"));
    }).toThrow("bonded-gas");
  });
  it.each([
    { reservedAt: undefined },
    { reservedAt: Date.parse("2026-10-02T14:00:00Z") },
    { day: "2026-09-30" },
    { amount: "-1" },
    { schema: 3, timeZone: "UTC" },
    { schema: 2, timeZone: "invalid/timezone" },
  ])("fails closed for uncertain legacy/schema/time evidence: %j", (extra) => {
    const file = path.join(tmp(), "risk");
    legacy(file, at("2026-10-01T14:00:00Z"), "60", extra);
    expect(() => {
      new RiskJournal(file, 100n).reserve("new", 1n, 1n, 100n, at("2026-10-01T14:01:00Z"));
    }).toThrow();
    expect(fs.readFileSync(file, "utf8").trim().split("\n")).toHaveLength(1);
  });
  it("checks an explicit per-auction cap and fsyncs the accepted append", () => {
    const file = path.join(tmp(), "risk"),
      j = new RiskJournal(file, 100n, "Asia/Singapore", 10n);
    expect(() => {
      j.reserve("too-large", 11n, 1n, 100n);
    }).toThrow("per-auction-risk");
    const sync = vi.spyOn(fs, "fsyncSync");
    j.reserve("exact", 10n, 1n, 100n);
    expect(sync).toHaveBeenCalledOnce();
    expect(JSON.parse(fs.readFileSync(file, "utf8")).amount).toBe("10");
  });
});
