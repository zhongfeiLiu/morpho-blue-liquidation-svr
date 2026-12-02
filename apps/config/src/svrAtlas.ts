import { getAddress, isAddress, isHex, parseEther, parseUnits, type Address, type Hex } from "viem";

// Standalone subpath: importing this module NEVER loads dotenv or the legacy wallet.
const SVR_COMMON = {
  chainId: 8453,
  atlas: getAddress("0x583dcfef0d240dc80753f0f0b26513fee27d9b77"),
  control: getAddress("0xa5e1a36938769cbd5a26f5e19d8fcb379f597c83"),
  morpho: getAddress("0xbbbbbbbbbb9cc5e90e3b3af64bdaf62c37eeffcb"),
  weth: getAddress("0x4200000000000000000000000000000000000006"),
  usdc: getAddress("0x833589fcd6edb6e08f4c7c32d4f71b54bda02913"),
  router: getAddress("0x2626664c2603336e57b271c5c0b26f421741e481"),
  quoter: getAddress("0x3d4e44eb1374240ce5f1b871ab261cd16335b76a"),
  gateway: "wss://svr-bid-endpoint.chain.link/ws/solver",
  rpc: "https://mainnet.base.org",
  api: "https://api.morpho.org/graphql",
} as const;
/**
 * Explicitly audited single-feed USDC-loan market mappings; never infer markets from symbols.
 * Each was read from Base on 2026-11-04: Morpho idToMarketParams(marketId) matches the fields,
 * the oracle's BASE_FEED_1 is `feed`, every other feed/vault slot is zero, the feed's
 * aggregator is `aggregator`, and oracle.price() == latestAnswer * SCALE_FACTOR == `oracleScale`.
 * The runtime snapshot re-checks all of this on chain before any forecast.
 * WETH/USDC is deliberately absent: its oracle also has a USDC/USD quote feed and the deployed
 * solver contract rejects WETH collateral.
 */
export const SVR_MARKET_PROFILES = {
  cbXRP: {
    marketId: "0xd4a903dc6d949519060c7707f9604fdc9772c046e05c2e3a8fce0bd7196e4109" as Hex,
    oracle: getAddress("0x031b2efc8d70042ac8d9f5c793c4149ec4b60fde"),
    feed: getAddress("0x9f0c1dd78c4cbdf5b9cf923a549a201edc676d34"),
    aggregator: getAddress("0xfa9ebd1fc381c5babb495bb53664ae9b6665e4e4"),
    collateral: getAddress("0xcb585250f852c6c6bf90434ab21a00f02833a4af"),
    irm: getAddress("0x46415998764c29ab2a25cbea6254146d50d22687"),
    lltv: parseUnits("0.625", 18),
    collateralDecimals: 6,
    oracleScale: 10n ** 28n,
    defaultMaxSeized: "10000",
  },
  cbBTC: {
    marketId: "0x9103c3b4e834476c9a62ea009ba2c884ee42e94e6e314a26f04d312434191836" as Hex,
    oracle: getAddress("0x663becd10dae6c4a3dcd89f1d76c1174199639b9"),
    feed: getAddress("0x64c911996d3c6ac71f9b455b1e8e7266bcbd848f"),
    aggregator: getAddress("0xe5ec87a39445b8d5b751b116802a53c5ae7e9df1"),
    collateral: getAddress("0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf"),
    irm: getAddress("0x46415998764c29ab2a25cbea6254146d50d22687"),
    lltv: parseUnits("0.86", 18),
    collateralDecimals: 8,
    oracleScale: 10n ** 26n,
    defaultMaxSeized: "0.5",
  },
  SOL: {
    marketId: "0x7dc02ff6c536b1d49d7fba770438d79f5bd1f1c78884629b7d1aaee19675782b" as Hex,
    oracle: getAddress("0xe9725430f3a72611ac72eddc650625bce4f45dc7"),
    feed: getAddress("0x975043adbb80fc32276cbf9bbcfd4a601a12462d"),
    aggregator: getAddress("0x57b823541ab83ecdcd0b25a23d8fd572764d4ad9"),
    collateral: getAddress("0x311935cd80b76769bf2ecc9d8ab7635b2139cf82"),
    irm: getAddress("0x46415998764c29ab2a25cbea6254146d50d22687"),
    lltv: parseUnits("0.625", 18),
    collateralDecimals: 9,
    oracleScale: 10n ** 25n,
    defaultMaxSeized: "60",
  },
} as const;
export type SvrMarketKey = keyof typeof SVR_MARKET_PROFILES;
/** One process serves exactly one market; SVR_MARKET defaults to the original cbXRP profile. */
export function svrMarketKey(env: NodeJS.ProcessEnv = process.env): SvrMarketKey {
  const key = env.SVR_MARKET ?? "cbXRP";
  if (!Object.hasOwn(SVR_MARKET_PROFILES, key)) throw new Error("Invalid SVR_MARKET");
  return key as SvrMarketKey;
}
const SVR_MARKET_KEY = svrMarketKey();
export const SVR_BASE = {
  ...SVR_COMMON,
  market: SVR_MARKET_KEY,
  ...SVR_MARKET_PROFILES[SVR_MARKET_KEY],
} as const;
// Single bounded run; the grace period is only for manual activation/preflight.
export const SVR_SESSION_LIMITS = {
  maxDurationMs: 7 * 24 * 60 * 60 * 1000,
  admissionStartupGraceMs: 60 * 60 * 1000,
  maxAdmissionTtlMs: (7 * 24 + 1) * 60 * 60 * 1000,
} as const;
const maxAuctionRiskEth = "0.001";
export const SVR_RISK_DEFAULTS = {
  dayTimeZone: "Asia/Singapore",
  maxAuctionRiskEth,
  maxAuctionRiskWei: parseEther(maxAuctionRiskEth),
} as const;
export interface SvrTrial {
  id: string;
  totalRiskWei: bigint;
  allowGasLoss?: boolean;
  /** 0 permits repeated attempts until the durable total risk budget is consumed. */
  maxAttempts?: number;
}
export interface SvrConfig {
  mode: "observe" | "shadow" | "live";
  rpcUrl: string;
  snapshotRpcUrl?: string;
  gatewayUrl: string;
  apiUrl: string;
  solver?: Address;
  signer?: Address;
  collateralToLoanPath?: Hex;
  loanToWethPath?: Hex;
  maxRepayAssets: bigint;
  maxSeizedAssets: bigint;
  minNetProfitWei: bigint;
  maxBidWei: bigint;
  bidBps: bigint;
  slippageBps: bigint;
  solverGas: bigint;
  gasOverhead: bigint;
  gasReserveMultiplierBps: bigint;
  extraGasReserveWei: bigint;
  maxGasReserveWei: bigint;
  maxAuctionAgeMs: number;
  maxBlockAgeMs: number;
  maxCandidates: number;
  candidateRefreshMs: number;
  maxCandidateAgeMs: number;
  /** 0 disables the preparation/settlement concurrency gate; durable risk still applies. */
  maxConcurrentAuctions: number;
  executionProfile?: "quoted" | "bounded-fast";
  rpcTimeoutMs: number;
  reconnectMs: number;
  maxMessageBytes: number;
  durationMs: number;
  outputDir: string;
  stateDir: string;
  acceptanceFile?: string;
  /** Full replay remains the default; bounded trial requires explicit session risk consent. */
  acceptancePolicy?: "full" | "bounded-trial";
  killSwitchFile: string;
  dailyRiskWei: bigint;
  riskDayTimeZone: string;
  maxAuctionRiskWei: bigint;
  /** Durable session risk reservations, even across restarts and midnight. */
  trial?: SvrTrial;
}
function address(value: string | undefined): Address | undefined {
  if (value === undefined || value === "") return undefined;
  if (!isAddress(value)) throw new Error("Invalid SVR address");
  return getAddress(value);
}
function path(value: string | undefined, start: Address, end: Address): Hex | undefined {
  if (!value) return undefined;
  if (!isHex(value) || !/^0x(?:[a-fA-F0-9]{2})+$/.test(value))
    throw new Error("Invalid SVR swap path");
  const bytes = (value.length - 2) / 2;
  if (
    bytes < 43 ||
    (bytes - 20) % 23 ||
    bytes > 89 ||
    value.slice(2, 42).toLowerCase() !== start.slice(2).toLowerCase() ||
    value.slice(-40).toLowerCase() !== end.slice(2).toLowerCase()
  )
    throw new Error("SVR swap path endpoints/hops invalid");
  return value;
}
export function svrConfig(env: NodeJS.ProcessEnv = process.env): SvrConfig {
  const mode = env.SVR_MODE ?? "observe";
  if (!["observe", "shadow", "live"].includes(mode))
    throw new Error("SVR_MODE must be observe, shadow or live");
  const acceptancePolicy = env.SVR_ACCEPTANCE_POLICY ?? "full";
  if (acceptancePolicy !== "full" && acceptancePolicy !== "bounded-trial")
    throw new Error("SVR_ACCEPTANCE_POLICY must be full or bounded-trial");
  const integer = (key: string, fallback: number, min: number, max: number) => {
    const n = env[key] === undefined ? fallback : Number(env[key]);
    if (!Number.isSafeInteger(n) || n < min || n > max) throw new Error(`Invalid ${key}`);
    return n;
  };
  const eth = (key: string, fallback: string) => {
    const n = parseEther(env[key] ?? fallback);
    if (n < 0n) throw new Error(`Invalid ${key}`);
    return n;
  };
  const url = (key: string, fallback: string, protocols: string[]) => {
    const v = env[key] ?? fallback;
    if (!protocols.includes(new URL(v).protocol)) throw new Error(`Invalid ${key} protocol`);
    return v;
  };
  // SVR_BASE is fixed when this module loads; a config for another market would mix profiles.
  if (svrMarketKey(env) !== SVR_BASE.market)
    throw new Error("SVR_MARKET differs from process market");
  if (env.SVR_MAX_SEIZED_CBXRP !== undefined && SVR_BASE.market !== "cbXRP")
    throw new Error("SVR_MAX_SEIZED_CBXRP only applies to the cbXRP market");
  if (
    env.SVR_MAX_SEIZED_CBXRP !== undefined &&
    env.SVR_MAX_SEIZED_COLLATERAL !== undefined &&
    env.SVR_MAX_SEIZED_CBXRP !== env.SVR_MAX_SEIZED_COLLATERAL
  )
    throw new Error("Conflicting SVR seized-collateral limits");
  const outputDir = env.SVR_OUTPUT_DIR ?? "outputs/svr-atlas";
  const riskDayTimeZone = env.SVR_DAILY_RISK_TIME_ZONE ?? SVR_RISK_DEFAULTS.dayTimeZone;
  try {
    // Validate and canonicalize once; the explicit time zone is fingerprinted.
    new Intl.DateTimeFormat("en-CA", { timeZone: riskDayTimeZone }).format(0);
  } catch {
    throw new Error("Invalid SVR_DAILY_RISK_TIME_ZONE");
  }
  const executionProfile = env.SVR_EXECUTION_PROFILE ?? "quoted";
  if (executionProfile !== "quoted" && executionProfile !== "bounded-fast")
    throw new Error("Invalid SVR_EXECUTION_PROFILE");
  const cfg: SvrConfig = {
    executionProfile,
    mode: mode as SvrConfig["mode"],
    rpcUrl: url("SVR_RPC_URL", SVR_BASE.rpc, ["https:", "http:"]),
    snapshotRpcUrl:
      env.SVR_SNAPSHOT_RPC_URL === undefined
        ? undefined
        : url("SVR_SNAPSHOT_RPC_URL", SVR_BASE.rpc, ["https:", "http:"]),
    gatewayUrl: url("SVR_GATEWAY_URL", SVR_BASE.gateway, ["wss:"]),
    apiUrl: url("SVR_API_URL", SVR_BASE.api, ["https:"]),
    solver: address(env.SVR_SOLVER_ADDRESS),
    signer: address(env.SVR_SIGNER_ADDRESS),
    collateralToLoanPath: path(env.SVR_COLLATERAL_TO_LOAN_PATH, SVR_BASE.collateral, SVR_BASE.usdc),
    loanToWethPath: path(env.SVR_LOAN_TO_WETH_PATH, SVR_BASE.usdc, SVR_BASE.weth),
    maxSeizedAssets: parseUnits(
      env.SVR_MAX_SEIZED_COLLATERAL ?? env.SVR_MAX_SEIZED_CBXRP ?? SVR_BASE.defaultMaxSeized,
      SVR_BASE.collateralDecimals,
    ),
    maxRepayAssets: parseUnits(env.SVR_MAX_REPAY_USDC ?? "2500", 6),
    minNetProfitWei: eth("SVR_MIN_NET_PROFIT_ETH", "0.0001"),
    maxBidWei: eth("SVR_MAX_BID_ETH", "0.01"),
    bidBps: BigInt(integer("SVR_BID_BPS", 5000, 1, 9000)),
    slippageBps: BigInt(integer("SVR_SLIPPAGE_BPS", 50, 1, 300)),
    solverGas: BigInt(integer("SVR_SOLVER_GAS", 1000000, 100000, 3000000)),
    gasOverhead: BigInt(integer("SVR_GAS_OVERHEAD", 600000, 100000, 3000000)),
    gasReserveMultiplierBps: BigInt(
      integer("SVR_GAS_RESERVE_MULTIPLIER_BPS", 20000, 10000, 100000),
    ),
    extraGasReserveWei: eth("SVR_EXTRA_GAS_RESERVE_ETH", "0.00001"),
    maxGasReserveWei: eth("SVR_MAX_GAS_RESERVE_ETH", "0.001"),
    maxAuctionAgeMs: integer(
      "SVR_MAX_AUCTION_AGE_MS",
      executionProfile === "bounded-fast" ? 1800 : 1500,
      100,
      executionProfile === "bounded-fast" ? 1800 : 5000,
    ),
    maxBlockAgeMs: integer("SVR_MAX_BLOCK_AGE_MS", 6000, 1000, 10000),
    maxCandidates: integer("SVR_MAX_CANDIDATES", 100, 1, 500),
    candidateRefreshMs: integer("SVR_CANDIDATE_REFRESH_MS", 10000, 5000, 60000),
    maxCandidateAgeMs: integer("SVR_MAX_CANDIDATE_AGE_MS", 20000, 5000, 60000),
    maxConcurrentAuctions: integer("SVR_MAX_CONCURRENT", 2, 0, 4),
    rpcTimeoutMs: integer("SVR_RPC_TIMEOUT_MS", 3000, 100, 10000),
    reconnectMs: integer("SVR_RECONNECT_MS", 2000, 1000, 30000),
    maxMessageBytes: integer("SVR_MAX_MESSAGE_BYTES", 1048576, 16384, 4194304),
    durationMs: integer("SVR_DURATION_MS", 60000, 1000, SVR_SESSION_LIMITS.maxDurationMs),
    outputDir,
    stateDir: env.SVR_STATE_DIR ?? ".svr-state",
    acceptanceFile: env.SVR_ACCEPTANCE_FILE,
    acceptancePolicy,
    killSwitchFile: env.SVR_KILL_SWITCH_FILE ?? ".svr-state/STOP",
    dailyRiskWei: eth("SVR_DAILY_RISK_ETH", "0.02"),
    riskDayTimeZone: new Intl.DateTimeFormat("en-CA", {
      timeZone: riskDayTimeZone,
    }).resolvedOptions().timeZone,
    maxAuctionRiskWei: eth("SVR_MAX_AUCTION_RISK_ETH", SVR_RISK_DEFAULTS.maxAuctionRiskEth),
  };
  if (
    env.SVR_TRIAL_ID !== undefined ||
    env.SVR_TRIAL_TOTAL_RISK_ETH !== undefined ||
    env.SVR_TRIAL_ALLOW_GAS_LOSS !== undefined ||
    env.SVR_TRIAL_MAX_ATTEMPTS !== undefined
  ) {
    const id = env.SVR_TRIAL_ID;
    if (!id || !/^[a-zA-Z0-9-]{1,100}$/.test(id) || !env.SVR_TRIAL_TOTAL_RISK_ETH)
      throw new Error("Trial requires an explicit ID and total risk limit");
    const totalRiskWei = eth("SVR_TRIAL_TOTAL_RISK_ETH", "0");
    if (totalRiskWei <= 0n) throw new Error("Trial total risk must be positive");
    if (
      env.SVR_TRIAL_ALLOW_GAS_LOSS !== undefined &&
      !["true", "false"].includes(env.SVR_TRIAL_ALLOW_GAS_LOSS)
    )
      throw new Error("Invalid SVR_TRIAL_ALLOW_GAS_LOSS");
    cfg.trial = {
      id,
      totalRiskWei,
      allowGasLoss: env.SVR_TRIAL_ALLOW_GAS_LOSS === "true",
      maxAttempts: integer("SVR_TRIAL_MAX_ATTEMPTS", 1, 0, 1000),
    };
    // Concurrency is explicit; atomic durable reservations enforce the shared budget.
    // Never silently override SVR_MAX_CONCURRENT in a trial.
    if (cfg.maxAuctionRiskWei > totalRiskWei) cfg.maxAuctionRiskWei = totalRiskWei;
  }
  if (cfg.executionProfile === "bounded-fast" && !cfg.trial?.allowGasLoss)
    throw new Error("bounded-fast requires an explicit total-risk trial with gas loss accepted");
  if (cfg.acceptancePolicy === "bounded-trial" && !cfg.trial)
    throw new Error("Bounded-trial acceptance requires an explicit trial and total risk limit");
  if (cfg.dailyRiskWei <= 0n || cfg.maxAuctionRiskWei <= 0n)
    throw new Error("SVR daily and per-auction risk limits must be positive");
  if (cfg.maxRepayAssets <= 0n || cfg.maxSeizedAssets <= 0n || cfg.minNetProfitWei <= 0n)
    throw new Error("SVR repay and net profit limits must be positive");
  if (
    cfg.mode !== "observe" &&
    (!cfg.solver || !cfg.signer || !cfg.collateralToLoanPath || !cfg.loanToWethPath)
  )
    throw new Error(
      "shadow/live requires a separately deployed solver, signer and verified fixed swap paths",
    );
  if (
    cfg.mode === "live" &&
    (!cfg.acceptanceFile || env.SVR_ENABLE_LIVE !== "I_ACCEPT_ATLAS_BID_AND_GAS_RISK")
  )
    throw new Error("SVR live trading is not authorized");
  return cfg;
}

export const SVR_DOMAIN = {
  name: "AtlasVerification",
  version: "1.6.4",
  chainId: SVR_BASE.chainId,
  verifyingContract: getAddress("0x6e1886aeca75160baa5610b7c1d3a895198c61cf"),
} as const;

export const SVR_RUNTIME = {
  heartbeatMs: 10000,
  idleTimeoutMs: 60000,
  auctionCacheMs: 600000,
  maxSeenAuctions: 10000,
  quoteCandidates: 3,
  candidateHealthFactor: 1.1,
  pageSize: 100,
  maxJournalBytes: 16777216,
  maxRecordedAuctions: 100,
} as const;

// Long-lived PUBLIC observation is a separate capability from the bid runner.
export const SVR_OBSERVER = {
  heartbeatMs: 10000,
  staleStatusMs: 30000,
  maxLogBytes: 8 * 1024 * 1024,
  retainedLogFiles: 8,
} as const;

// Offline deployment handoff only. Historical routes are never enabled by default.
export const SVR_DEPLOYMENT = {
  contractDirectory: "contracts/atlas",
  artifact: "out/MorphoAtlasSolver.sol/MorphoAtlasSolver.json",
  abi: "MorphoAtlasSolver.abi.json",
  compiler: "0.8.28+commit.7893614a",
  evmVersion: "cancun",
  optimizerRuns: 200,
  historicalCollateralPath:
    "0xcb585250f852c6c6bf90434ab21a00f02833a4af002710833589fcd6edb6e08f4c7c32d4f71b54bda02913" as Hex,
  historicalProfitPath:
    "0x833589fcd6edb6e08f4c7c32d4f71b54bda029130001f44200000000000000000000000000000000000006" as Hex,
} as const;

export function svrDeploymentConfig(env: NodeJS.ProcessEnv = process.env) {
  const useHistoricalRoutes = env.SVR_DEPLOYMENT_USE_HISTORICAL_ROUTES === "true";
  const config = svrConfig({
    ...env,
    SVR_MODE: "observe",
    SVR_COLLATERAL_TO_LOAN_PATH:
      env.SVR_COLLATERAL_TO_LOAN_PATH ||
      (useHistoricalRoutes ? SVR_DEPLOYMENT.historicalCollateralPath : undefined),
    SVR_LOAN_TO_WETH_PATH:
      env.SVR_LOAN_TO_WETH_PATH ||
      (useHistoricalRoutes ? SVR_DEPLOYMENT.historicalProfitPath : undefined),
  });
  return {
    config,
    owner: config.signer,
    deployer: address(env.SVR_DEPLOYER_ADDRESS),
    historicalRoutesRequested: useHistoricalRoutes,
  };
}
