import {
  SVR_BASE,
  SVR_MARKET_PROFILES,
  svrConfig,
  svrMarketKey,
} from "@morpho-blue-liquidation-bot/config/svrAtlas";
import {
  encodeAbiParameters,
  encodeFunctionResult,
  keccak256,
  parseAbiParameters,
  parseUnits,
  zeroAddress,
  zeroHash,
  type Hex,
} from "viem";
import { afterEach, describe, expect, it, vi } from "vitest";

const marketParamsAbi = parseAbiParameters(
  "(address loanToken,address collateralToken,address oracle,address irm,uint256 lltv)",
);
const path = (from: string, fee: string, to: string) => `${from}${fee}${to.slice(2)}` as Hex;
const signer = "0x1111111111111111111111111111111111111111";
const solver = "0x2222222222222222222222222222222222222222";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
  vi.restoreAllMocks();
});

/** Loads a fresh config module (and dependants) for one market, as a per-market process would. */
async function loadFor(market: string) {
  vi.resetModules();
  vi.stubEnv("SVR_MARKET", market);
  const config = await import("@morpho-blue-liquidation-bot/config/svrAtlas");
  return config;
}

describe("SVR market profiles", () => {
  it.each(Object.entries(SVR_MARKET_PROFILES))(
    "%s profile fields hash to its Morpho market id",
    (_key, p) => {
      const id = keccak256(
        encodeAbiParameters(marketParamsAbi, [
          {
            loanToken: SVR_BASE.usdc,
            collateralToken: p.collateral,
            oracle: p.oracle,
            irm: p.irm,
            lltv: p.lltv,
          },
        ]),
      );
      expect(id).toBe(p.marketId);
    },
  );
  it.each(Object.entries(SVR_MARKET_PROFILES))(
    "%s oracle scale matches USDC(6) / collateral decimals / 8-decimal feed",
    (_key, p) => {
      // Morpho ChainlinkOracleV2: 10^(36 + loanDec - collDec - feedDec).
      expect(p.oracleScale).toBe(10n ** BigInt(36 + 6 - p.collateralDecimals - 8));
    },
  );
  it("has no WETH-collateral profile (two-feed oracle, solver rejects WETH collateral)", () => {
    for (const p of Object.values(SVR_MARKET_PROFILES))
      expect(p.collateral.toLowerCase()).not.toBe(SVR_BASE.weth.toLowerCase());
  });
  it("defaults to the original cbXRP profile and keeps its seized cap semantics", () => {
    expect(svrMarketKey({})).toBe("cbXRP");
    expect(SVR_BASE.market).toBe("cbXRP");
    expect(SVR_BASE.marketId).toBe(SVR_MARKET_PROFILES.cbXRP.marketId);
    expect(svrConfig({}).maxSeizedAssets).toBe(parseUnits("10000", 6));
    expect(svrConfig({ SVR_MAX_SEIZED_CBXRP: "1234.5" }).maxSeizedAssets).toBe(
      parseUnits("1234.5", 6),
    );
    expect(svrConfig({ SVR_MAX_SEIZED_COLLATERAL: "7" }).maxSeizedAssets).toBe(parseUnits("7", 6));
  });
  it("rejects unknown markets and configs that disagree with the loaded process market", () => {
    expect(() => svrMarketKey({ SVR_MARKET: "WETH" })).toThrow("Invalid SVR_MARKET");
    expect(() => svrMarketKey({ SVR_MARKET: "toString" })).toThrow("Invalid SVR_MARKET");
    expect(() => svrConfig({ SVR_MARKET: "cbBTC" })).toThrow("differs from process market");
    expect(() => svrConfig({ SVR_MAX_SEIZED_CBXRP: "1", SVR_MAX_SEIZED_COLLATERAL: "2" })).toThrow(
      "Conflicting",
    );
  });

  it("a cbBTC process binds cbBTC addresses, 8-decimal caps and cbBTC-only swap paths", async () => {
    const { SVR_BASE: B, svrConfig: config } = await loadFor("cbBTC");
    expect(B.market).toBe("cbBTC");
    expect(B.marketId).toBe(SVR_MARKET_PROFILES.cbBTC.marketId);
    expect(config({ SVR_MARKET: "cbBTC" }).maxSeizedAssets).toBe(parseUnits("0.5", 8));
    expect(config({ SVR_MARKET: "cbBTC", SVR_MAX_SEIZED_COLLATERAL: "0.2" }).maxSeizedAssets).toBe(
      parseUnits("0.2", 8),
    );
    expect(() => config({ SVR_MARKET: "cbBTC", SVR_MAX_SEIZED_CBXRP: "1" })).toThrow(
      "only applies to the cbXRP market",
    );
    expect(() => config({})).toThrow("differs from process market");
    // cbXRP's route must not validate as a cbBTC collateral route.
    expect(() =>
      config({
        SVR_MARKET: "cbBTC",
        SVR_COLLATERAL_TO_LOAN_PATH: path(SVR_MARKET_PROFILES.cbXRP.collateral, "002710", B.usdc),
      }),
    ).toThrow("endpoints");
    const ok = config({
      SVR_MARKET: "cbBTC",
      SVR_COLLATERAL_TO_LOAN_PATH: path(B.collateral, "0001f4", B.usdc),
    });
    expect(ok.collateralToLoanPath?.slice(2, 42).toLowerCase()).toBe(
      B.collateral.slice(2).toLowerCase(),
    );
  });

  it("a SOL process uses 9 collateral decimals", async () => {
    const { SVR_BASE: B, svrConfig: config } = await loadFor("SOL");
    expect(B.collateralDecimals).toBe(9);
    expect(config({ SVR_MARKET: "SOL" }).maxSeizedAssets).toBe(parseUnits("60", 9));
  });

  it("cbBTC strategy validates price == answer * 1e26 and forecasts with the cbBTC scale", async () => {
    const { SVR_BASE: B, svrConfig: config } = await loadFor("cbBTC");
    const { parseAuction, solverAbi } = await import("../../src/svr/protocol.js");
    const { quotePairAbi } = await import("../../src/svr/quotePair.js");
    const { SvrStrategy } = await import("../../src/svr/strategy.js");
    const { frameFor } = await import("./svrFixtures.js");
    const cfg = {
      ...config({
        SVR_MARKET: "cbBTC",
        SVR_MODE: "shadow",
        SVR_SOLVER_ADDRESS: solver,
        SVR_SIGNER_ADDRESS: signer,
        SVR_COLLATERAL_TO_LOAN_PATH: path(B.collateral, "0001f4", B.usdc),
        SVR_LOAN_TO_WETH_PATH: path(B.usdc, "0001f4", B.weth),
      }),
      killSwitchFile: "/tmp/svr-test-do-not-create-STOP",
    };
    const block = {
      number: 100n,
      hash: zeroHash as Hex,
      timestamp: BigInt(Math.floor(Date.now() / 1000)),
    };
    // BTC at $80,000 (8-decimal feed). Position: 0.01 cbBTC collateral, ~685 USDC debt:
    // healthy at $80k (max borrow 688), liquidatable at the hinted $79k (max borrow 679.4).
    const answer = 8000000000000n;
    let oraclePrice = answer * 10n ** 26n;
    const multicall = vi.fn(async (x: { contracts: { functionName: string }[] }) => [
      [B.usdc, B.collateral, B.oracle, B.irm, B.lltv],
      [
        2000000000000n,
        2000000000000000000n,
        1000000000000n,
        1000000000000000000n,
        block.timestamp,
        0n,
      ],
      B.feed,
      zeroAddress,
      zeroAddress,
      zeroAddress,
      [1n, answer, block.timestamp, block.timestamp, 1n],
      oraclePrice,
      B.aggregator,
      // borrowShares for ~685 USDC debt, 0.01 cbBTC (1e6 sats) collateral.
      ...x.contracts
        .filter((c) => c.functionName === "position")
        .map(() => [0n, 685000000000000n, 1000000n]),
    ]);
    const client = {
      getBlock: vi.fn(async () => block),
      readContract: vi.fn(async () => 0n),
      multicall,
      call: vi.fn(async (request: { code?: string }) => ({
        data: request.code
          ? encodeFunctionResult({
              abi: quotePairAbi,
              functionName: "quotePair",
              result: [760000000n, 1000000000000000n],
            })
          : encodeFunctionResult({
              abi: solverAbi,
              functionName: "execute",
              result: 1500000000000000n,
            }),
      })),
    };
    const strategy = new SvrStrategy(cfg, client as never, vi.fn());
    strategy.candidates = [signer];
    strategy.candidateAt = Date.now();

    // Hinted BTC $79,000: 0.01 BTC * 79,000 * 0.86 = 679.4 < ~700 debt -> liquidatable.
    const auction = parseAuction(frameFor(B, "btc-1", 7900000000000n));
    expect(auction?.aggregator).toBe(B.aggregator);
    const result = await strategy.prepare(auction!);
    expect(result?.borrower).toBe(signer);
    const forecast = vi.mocked(client.call).mock.calls.find(([r]) => !r.code)![0] as unknown as {
      stateOverride: { address: string; code: string }[];
    };
    expect(forecast.stateOverride[0]!.address).toBe(B.oracle);
    expect(forecast.stateOverride[0]!.code).toContain(
      (7900000000000n * 10n ** 26n).toString(16).padStart(64, "0"),
    );

    // The same position is NOT liquidatable at the current $80k price.
    const fresh = new SvrStrategy(cfg, client as never, vi.fn());
    fresh.candidates = [signer];
    fresh.candidateAt = Date.now();
    expect(await fresh.prepare(parseAuction(frameFor(B, "btc-2", answer))!)).toBeUndefined();

    // A cbXRP-style 1e28 scale on the cbBTC oracle is rejected, not silently mis-sized.
    oraclePrice = answer * 10n ** 28n;
    const mismatched = new SvrStrategy(cfg, client as never, vi.fn());
    mismatched.candidates = [signer];
    mismatched.candidateAt = Date.now();
    await expect(
      mismatched.prepare(parseAuction(frameFor(B, "btc-3", 7900000000000n))!),
    ).rejects.toThrow("unsupported-oracle-price-scale");
  });

  it("a cbBTC process ignores cbXRP auctions", async () => {
    const { SVR_BASE: B } = await loadFor("cbBTC");
    const { parseAuction } = await import("../../src/svr/protocol.js");
    const { frameFor } = await import("./svrFixtures.js");
    expect(
      parseAuction(frameFor({ ...B, aggregator: SVR_MARKET_PROFILES.cbXRP.aggregator }, "x", 1n)),
    ).toBeUndefined();
  });
});
