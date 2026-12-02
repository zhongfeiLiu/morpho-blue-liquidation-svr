import {
  chainConfig,
  runtimeFlashblocksConfig,
  runtimeSafetyConfig,
} from "@morpho-blue-liquidation-bot/config";
import { afterEach, describe, expect, it, vi } from "vitest";

const MARKET_ID = `0x${"ab".repeat(32)}`;
const ASSETS =
  "0x1111111111111111111111111111111111111111,0x2222222222222222222222222222222222222222";

describe("runtime safety config", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("defaults to dry-run and conservative USD limits", () => {
    vi.stubEnv("MARKET_IDS_8453", MARKET_ID);
    vi.stubEnv("ALLOWED_ASSETS_8453", ASSETS);
    vi.stubEnv("LIVE_TRADING", "");
    vi.stubEnv("MAX_REPAY_USD", "");
    vi.stubEnv("MIN_NET_PROFIT_USD", "");
    vi.stubEnv("MAX_GAS_USD", "");

    // An unset variable is represented by deleting it rather than an empty value.
    delete process.env.LIVE_TRADING;
    const config = runtimeSafetyConfig(8453);

    expect(config.liveTrading).toBe(false);
    expect(config.maxRepayUsd).toBe(50);
    expect(config.minNetProfitUsd).toBe(0.25);
    expect(config.maxGasUsd).toBe(1);
    expect(config.marketIds).toEqual([MARKET_ID]);
  });

  it("rejects malformed allowlists and ambiguous live values", () => {
    vi.stubEnv("MARKET_IDS_8453", "0x1234");
    vi.stubEnv("ALLOWED_ASSETS_8453", ASSETS);
    expect(() => runtimeSafetyConfig(8453)).toThrow("Invalid market ID");

    vi.stubEnv("MARKET_IDS_8453", MARKET_ID);
    vi.stubEnv("LIVE_TRADING", "TRUE");
    expect(() => runtimeSafetyConfig(8453)).toThrow("LIVE_TRADING");

    vi.stubEnv("LIVE_TRADING", "false");
    vi.stubEnv(
      "ALLOWED_ASSETS_8453",
      "0x1111111111111111111111111111111111111111,0x1111111111111111111111111111111111111111",
    );
    expect(() => runtimeSafetyConfig(8453)).toThrow("at least two assets");
  });

  it("accepts an explicit zero net-profit target but rejects a negative one", () => {
    vi.stubEnv("MARKET_IDS_8453", MARKET_ID);
    vi.stubEnv("ALLOWED_ASSETS_8453", ASSETS);
    vi.stubEnv("LIVE_TRADING", "false");
    vi.stubEnv("MAX_REPAY_USD", "2500");
    vi.stubEnv("MAX_GAS_USD", "2");
    vi.stubEnv("MIN_NET_PROFIT_USD", "0");

    expect(runtimeSafetyConfig(8453).minNetProfitUsd).toBe(0);

    vi.stubEnv("MIN_NET_PROFIT_USD", "-0.000001");
    expect(() => runtimeSafetyConfig(8453)).toThrow("MIN_NET_PROFIT_USD");
  });

  it("rejects a punctuation-only market allowlist instead of starting an empty scanner", () => {
    vi.stubEnv("LIVE_TRADING", "false");
    vi.stubEnv("ALLOWED_ASSETS_8453", ASSETS);
    vi.stubEnv("MARKET_IDS_8453", ", ,");
    expect(() => runtimeSafetyConfig(8453)).toThrow("explicit comma-separated allowlist");
  });

  it("deduplicates market IDs after hex case normalization", () => {
    vi.stubEnv("LIVE_TRADING", "false");
    vi.stubEnv("ALLOWED_ASSETS_8453", ASSETS);
    vi.stubEnv("MARKET_IDS_8453", `${MARKET_ID},0x${"AB".repeat(32)}`);
    expect(runtimeSafetyConfig(8453).marketIds).toEqual([MARKET_ID]);
  });

  it("keeps Flashblocks opt-in and validates competitive runtime limits", () => {
    delete process.env.FLASHBLOCKS_ENABLED;
    delete process.env.FLASHBLOCKS_WS_URL_8453;
    expect(runtimeFlashblocksConfig(8453).enabled).toBe(false);

    vi.stubEnv("FLASHBLOCKS_ENABLED", "true");
    expect(() => runtimeFlashblocksConfig(8453)).toThrow("FLASHBLOCKS_WS_URL_8453");

    vi.stubEnv("FLASHBLOCKS_WS_URL_8453", "wss://example.test/base");
    vi.stubEnv("FLASHBLOCKS_CANDIDATE_MAX_HF", "1.08");
    vi.stubEnv("FLASHBLOCKS_MAX_CANDIDATES", "25");
    vi.stubEnv("FLASHBLOCKS_MIN_SCAN_INTERVAL_MS", "500");
    vi.stubEnv("FLASHBLOCKS_WSS_SUBSCRIPTION", "pendingLogs");
    vi.stubEnv("FLASHBLOCKS_IDLE_SCAN_INTERVAL_MS", "5000");
    vi.stubEnv("FLASHBLOCKS_ARMED_SCAN_INTERVAL_MS", "250");
    vi.stubEnv("FLASHBLOCKS_ARMED_MAX_HF", "1.03");
    vi.stubEnv("FLASHBLOCKS_ARMED_DURATION_MS", "30000");
    vi.stubEnv("BROADCAST_RPC_URLS_8453", "https://rpc-one.example,https://rpc-two.example");
    const config = runtimeFlashblocksConfig(8453);

    expect(config.enabled).toBe(true);
    expect(config.candidateMaxHealthFactor).toBe(1.08);
    expect(config.maxCandidates).toBe(25);
    expect(config.minScanIntervalMs).toBe(500);
    expect(config.wsSubscription).toBe("pendingLogs");
    expect(config.pendingRpcUrl).toBe("https://example.test/base");
    expect(config.idleScanIntervalMs).toBe(5000);
    expect(config.armedScanIntervalMs).toBe(250);
    expect(config.armedMaxHealthFactor).toBe(1.03);
    expect(config.broadcastRpcUrls).toHaveLength(2);
  });
});

describe("explicit direct fast-path policy", () => {
  afterEach(() => vi.unstubAllEnvs());
  function setup() {
    vi.stubEnv("MARKET_IDS_8453", MARKET_ID);
    vi.stubEnv("ALLOWED_ASSETS_8453", ASSETS);
    vi.stubEnv("LIQUIDATION_EXECUTION_MODE", "direct");
    vi.stubEnv("DIRECT_GAS_LIMIT", "1500000");
    vi.stubEnv("MIN_NET_PROFIT_USD", "0");
    vi.stubEnv("DIRECT_ALLOW_GAS_LOSS", "true");
    vi.stubEnv("DIRECT_FAST_PATH", "true");
    vi.stubEnv(
      "DIRECT_FIXED_PATHS_8453",
      JSON.stringify({
        [MARKET_ID]: `0x${"11".repeat(20)}0001f4${"22".repeat(20)}`,
      }),
    );
  }
  it("does not enable live while explicitly opting into gas-loss fixed-path preparation", () => {
    setup();
    vi.stubEnv("LIVE_TRADING", "false");
    expect(runtimeSafetyConfig(8453)).toMatchObject({
      liveTrading: false,
      directFastPath: true,
      directAllowGasLoss: true,
      minNetProfitUsd: 0,
    });
  });
  it("passes fast-path policy through the real chain config used by the runner", () => {
    setup();
    vi.stubEnv("LIVE_TRADING", "true");
    vi.stubEnv("FLASHBLOCKS_ENABLED", "false");
    vi.stubEnv("LIQUIDATION_REPORTS_ENABLED", "false");
    vi.stubEnv("RPC_URL_8453", "https://example.test");
    vi.stubEnv("EXECUTOR_ADDRESS_8453", "0x1111111111111111111111111111111111111111");
    vi.stubEnv("LIQUIDATION_PRIVATE_KEY_8453", `0x${"0".repeat(63)}1`);
    vi.stubEnv("MAX_GAS_USD", "2");
    const config = chainConfig(8453);
    expect(config.safety).toMatchObject({
      liveTrading: true,
      executionMode: "direct",
      directFastPath: true,
      directAllowGasLoss: true,
      directGasLimit: 1_500_000n,
      maxGasUsd: 2,
      minNetProfitUsd: 0,
      directFixedPaths: {
        [MARKET_ID]: `0x${"11".repeat(20)}0001f4${"22".repeat(20)}`,
      },
    });
  });
  it("requires both gas-loss consent and a fixed path for each market", () => {
    setup();
    vi.stubEnv("DIRECT_ALLOW_GAS_LOSS", "false");
    expect(() => runtimeSafetyConfig(8453)).toThrow("requires");
    vi.stubEnv("DIRECT_ALLOW_GAS_LOSS", "true");
    vi.stubEnv("DIRECT_FIXED_PATHS_8453", "{}");
    expect(() => runtimeSafetyConfig(8453)).toThrow("every market");
  });
  it("rejects malformed paths, extra markets and ambiguous flags", () => {
    setup();
    vi.stubEnv("DIRECT_FIXED_PATHS_8453", JSON.stringify({ [MARKET_ID]: "0x1234" }));
    expect(() => runtimeSafetyConfig(8453)).toThrow("Invalid");
    setup();
    vi.stubEnv("DIRECT_FAST_PATH", "yes");
    expect(() => runtimeSafetyConfig(8453)).toThrow("Invalid");
  });
});
