import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import {
  SVR_BASE as B,
  SVR_DOMAIN,
  SVR_RISK_DEFAULTS,
  SVR_RUNTIME,
  SVR_SESSION_LIMITS,
  type SvrConfig,
  type SvrTrial,
} from "@morpho-blue-liquidation-bot/config/svrAtlas";
import { getAddress, hashTypedData, keccak256, parseAbi, type Hex, type Address } from "viem";

import { solverTypes, type SolverOperation } from "./protocol.js";
import type { SvrClient } from "./strategy.js";
import { verifyBoundedTrialAcceptance } from "./verifyBoundedTrialAcceptance.js";
export const verificationAbi = parseAbi([
  "function getSolverPayload((address from,address to,uint256 value,uint256 gas,uint256 maxFeePerGas,uint256 deadline,address solver,address control,bytes32 userOpHash,address bidToken,uint256 bidAmount,bytes data,bytes signature) solverOp) view returns(bytes32)",
  "function eip712Domain() view returns(bytes1,string,string,uint256,address,bytes32,uint256[])",
]);
const atlasAbi = parseAbi([
  "function VERIFICATION() view returns(address)",
  "function balanceOfBonded(address) view returns(uint256)",
]);
const controlAbi = parseAbi(["function getSolverGasLimit() view returns(uint32)"]);
const solverGetters = parseAbi([
  "function owner() view returns(address)",
  "function atlas() view returns(address)",
  "function WETH_ADDRESS() view returns(address)",
  "function MORPHO() view returns(address)",
  "function ROUTER() view returns(address)",
  "function MARKET_ID() view returns(bytes32)",
  "function COLLATERAL_PATH_HASH() view returns(bytes32)",
  "function PROFIT_PATH_HASH() view returns(bytes32)",
  "function MAX_REPAID_ASSETS() view returns(uint256)",
  "function MAX_BID_WEI() view returns(uint256)",
  "function MIN_PROFIT_WEI() view returns(uint256)",
  "function MAX_SEIZED_ASSETS() view returns(uint256)",
]);
export const json = (x: unknown) =>
  JSON.stringify(x, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
export function configFingerprint(cfg: SvrConfig) {
  const {
    rpcUrl,
    snapshotRpcUrl,
    gatewayUrl,
    apiUrl,
    outputDir,
    acceptanceFile,
    killSwitchFile,
    durationMs,
    ...limits
  } = cfg;
  return createHash("sha256")
    .update(json({ limits, network: B, domain: SVR_DOMAIN }))
    .digest("hex");
}
/** Startup-only coverage check, not a rolling seven-day requirement for each bid. */
export function assertAdmissionRunWindow(cfg: SvrConfig, now = Date.now()) {
  if (!cfg.acceptanceFile) throw new Error("admission-run-window-missing");
  const record = JSON.parse(fs.readFileSync(cfg.acceptanceFile, "utf8"));
  const maxTtl =
    cfg.acceptancePolicy === "bounded-trial"
      ? SVR_SESSION_LIMITS.maxAdmissionTtlMs
      : 24 * 60 * 60 * 1000;
  if (
    !Number.isSafeInteger(now) ||
    !Number.isSafeInteger(cfg.durationMs) ||
    cfg.durationMs < 1000 ||
    cfg.durationMs > SVR_SESSION_LIMITS.maxDurationMs ||
    !Number.isSafeInteger(record.expiresAt) ||
    record.expiresAt < now + cfg.durationMs ||
    record.expiresAt > now + maxTtl
  )
    throw new Error("admission-does-not-cover-configured-run");
}
export function checkAcceptance(cfg: SvrConfig, code: Hex) {
  if (cfg.acceptancePolicy === "bounded-trial") {
    verifyBoundedTrialAcceptance(cfg, code, configFingerprint(cfg));
    return;
  }
  if (cfg.acceptancePolicy !== undefined && cfg.acceptancePolicy !== "full")
    throw new Error("Invalid acceptance policy");
  if (!cfg.acceptanceFile) throw new Error("No full-Atlas acceptance record");
  const a = JSON.parse(fs.readFileSync(cfg.acceptanceFile, "utf8"));
  if (
    a.schema !== 1 ||
    a.authorized !== true ||
    a.fullAtlasReplayPassed !== true ||
    a.chainId !== B.chainId ||
    a.configFingerprint !== configFingerprint(cfg) ||
    a.solverCodeHash !== keccak256(code) ||
    a.solver?.toLowerCase() !== cfg.solver?.toLowerCase() ||
    !Number.isSafeInteger(a.expiresAt) ||
    a.expiresAt < Date.now() ||
    a.expiresAt > Date.now() + 86400000
  )
    throw new Error("Acceptance missing, stale or different deployment/config");
  if (typeof a.replayEvidenceFile !== "string" || typeof a.replayEvidenceSha256 !== "string")
    throw new Error("Missing full Atlas replay evidence");
  const evidence = fs.readFileSync(
    path.resolve(path.dirname(cfg.acceptanceFile), a.replayEvidenceFile),
  );
  if (createHash("sha256").update(evidence).digest("hex") !== a.replayEvidenceSha256)
    throw new Error("Replay evidence hash mismatch");
  const r = JSON.parse(evidence.toString());
  if (
    r.kind !== "full-atlas-fork-replay" ||
    r.solver?.toLowerCase() !== cfg.solver?.toLowerCase() ||
    r.solverCodeHash !== keccak256(code) ||
    r.passed !== true ||
    r.forecastOnly !== false ||
    !Array.isArray(r.cases) ||
    r.cases.length < 1 ||
    r.cases.some(
      (c: { solverSuccess?: boolean; inventoryPreserved?: boolean; netProfitPositive?: boolean }) =>
        !c.solverSuccess || !c.inventoryPreserved || !c.netProfitPositive,
    )
  )
    throw new Error("Forecast/mocks are not full Atlas acceptance");
}
export async function preflight(cfg: SvrConfig, client: SvrClient) {
  if ((await client.getChainId()) !== B.chainId) throw new Error("Wrong SVR chain");
  const [verification, domain, solverGasLimit] = await client.multicall({
    contracts: [
      { address: B.atlas, abi: atlasAbi, functionName: "VERIFICATION" },
      { address: SVR_DOMAIN.verifyingContract, abi: verificationAbi, functionName: "eip712Domain" },
      { address: B.control, abi: controlAbi, functionName: "getSolverGasLimit" },
    ] as const,
    allowFailure: false,
  });
  if (
    getAddress(verification) !== SVR_DOMAIN.verifyingContract ||
    domain[0] !== "0x0f" ||
    domain[1] !== SVR_DOMAIN.name ||
    domain[2] !== SVR_DOMAIN.version ||
    domain[3] !== BigInt(B.chainId) ||
    getAddress(domain[4]) !== SVR_DOMAIN.verifyingContract ||
    domain[6].length
  )
    throw new Error("Atlas EIP712 domain mismatch");
  if (cfg.solverGas > BigInt(solverGasLimit))
    throw new Error("Solver gas exceeds DappControl limit");
  if (cfg.mode === "observe") return { solverGasLimit, domainVerified: true };
  const code = await client.getCode({ address: cfg.solver! });
  if (!code || code === "0x") throw new Error("SVR solver not deployed");
  const getters = [
    "owner",
    "atlas",
    "WETH_ADDRESS",
    "MORPHO",
    "ROUTER",
    "MARKET_ID",
    "COLLATERAL_PATH_HASH",
    "PROFIT_PATH_HASH",
    "MAX_REPAID_ASSETS",
    "MAX_BID_WEI",
    "MIN_PROFIT_WEI",
    "MAX_SEIZED_ASSETS",
  ] as const;
  const values = await client.multicall({
    contracts: getters.map((functionName) => ({
      address: cfg.solver!,
      abi: solverGetters,
      functionName,
    })),
    allowFailure: false,
  });
  const expect = [
    cfg.signer,
    B.atlas,
    B.weth,
    B.morpho,
    B.router,
    B.marketId,
    keccak256(cfg.collateralToLoanPath!),
    keccak256(cfg.loanToWethPath!),
  ];
  for (let i = 0; i < expect.length; i++)
    if (String(values[i]).toLowerCase() !== expect[i]?.toLowerCase())
      throw new Error(`Solver immutable mismatch: ${getters[i]}`);
  if (
    cfg.maxRepayAssets > BigInt(values[8]!) ||
    cfg.maxBidWei > BigInt(values[9]!) ||
    cfg.minNetProfitWei < BigInt(values[10]!) ||
    cfg.maxSeizedAssets > BigInt(values[11]!)
  )
    throw new Error("Solver/config risk limits mismatch");
  if (cfg.mode === "live") checkAcceptance(cfg, code);
  return { solverGasLimit, domainVerified: true, solverCodeHash: keccak256(code) };
}
export async function verifyPayload(client: SvrClient, op: SolverOperation) {
  const local = hashTypedData({
    domain: SVR_DOMAIN,
    types: solverTypes,
    primaryType: "SolverOperation",
    message: op,
  });
  const onchain = await client.readContract({
    address: SVR_DOMAIN.verifyingContract,
    abi: verificationAbi,
    functionName: "getSolverPayload",
    args: [{ ...op, signature: "0x" }],
  });
  if (local !== onchain) throw new Error("Solver EIP712 hash mismatch");
  return local;
}
/** The full operation hash and its sender's bonded balance share one latest-state RPC. */
export async function verifyPayloadAndBond(client: SvrClient, op: SolverOperation) {
  const local = hashTypedData({
    domain: SVR_DOMAIN,
    types: solverTypes,
    primaryType: "SolverOperation",
    message: op,
  });
  const [onchain, balance] = await client.multicall({
    contracts: [
      {
        address: SVR_DOMAIN.verifyingContract,
        abi: verificationAbi,
        functionName: "getSolverPayload",
        args: [{ ...op, signature: "0x" }],
      },
      { address: B.atlas, abi: atlasAbi, functionName: "balanceOfBonded", args: [op.from] },
    ],
    allowFailure: false,
    batchSize: 32768,
  });
  if (local !== onchain) throw new Error("Solver EIP712 hash mismatch");
  if (typeof balance !== "bigint" || balance < 0n) throw new Error("invalid-bonded-balance");
  return balance;
}
export const bondedBalance = (client: SvrClient, owner: Address, blockNumber?: bigint) =>
  client.readContract({
    address: B.atlas,
    abi: atlasAbi,
    functionName: "balanceOfBonded",
    args: [owner],
    ...(blockNumber === undefined ? {} : { blockNumber }),
  });
/** Append-before-sign risk reservations survive restart and unknown RPC outcomes. Single live process required. */
export class RiskJournal {
  constructor(
    private file: string,
    private dailyLimit: bigint,
    private timeZone: string = SVR_RISK_DEFAULTS.dayTimeZone,
    private auctionLimit: bigint = SVR_RISK_DEFAULTS.maxAuctionRiskWei,
    private trial?: SvrTrial,
    private readonly readOnly = false,
  ) {
    if (
      typeof dailyLimit !== "bigint" ||
      typeof auctionLimit !== "bigint" ||
      dailyLimit <= 0n ||
      auctionLimit <= 0n
    )
      throw new Error("invalid-risk-limits");
    if (
      trial &&
      (!/^[a-zA-Z0-9-]{1,100}$/.test(trial.id) ||
        typeof trial.totalRiskWei !== "bigint" ||
        trial.totalRiskWei <= 0n ||
        !Number.isSafeInteger(trial.maxAttempts ?? 1) ||
        (trial.maxAttempts ?? 1) < 0)
    )
      throw new Error("invalid-trial-policy");
    this.timeZone = new Intl.DateTimeFormat("en-CA", { timeZone }).resolvedOptions().timeZone;
    if (!this.readOnly) fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  }
  private readRows(now: number) {
    if (!Number.isSafeInteger(now) || now < 0) throw new Error("invalid-risk-journal-now");
    if (fs.existsSync(this.file) && fs.statSync(this.file).size > SVR_RUNTIME.maxJournalBytes)
      throw new Error("risk-journal-size-limit");
    return fs.existsSync(this.file)
      ? fs
          .readFileSync(this.file, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((l) => parseRiskRow(JSON.parse(l), now))
      : [];
  }
  /** Session risk never resets at midnight and unknown reservations are never refunded. */
  remainingTrialRisk(now = Date.now()): bigint | undefined {
    const rows = this.readRows(now);
    if (!this.trial) return undefined;
    const trialId = this.trial.id;
    const matching = rows.filter((r) => r.trialId === trialId);
    const maxAttempts = this.trial.maxAttempts ?? 1;
    if (maxAttempts > 0 && matching.length >= maxAttempts) return 0n;
    const reserved = matching.reduce((sum, row) => sum + row.amount, 0n);
    return reserved >= this.trial.totalRiskWei ? 0n : this.trial.totalRiskWei - reserved;
  }
  reserve(id: string, amount: bigint, gasReserve: bigint, bonded: bigint, now = Date.now()) {
    if (this.readOnly) throw new Error("read-only-risk-journal");
    if (typeof id !== "string" || !id || !Number.isSafeInteger(now) || now < 0)
      throw new Error("invalid-risk-reservation");
    if (typeof amount !== "bigint" || amount <= 0n || amount > this.auctionLimit)
      throw new Error("per-auction-risk-budget-exhausted");
    if (
      typeof gasReserve !== "bigint" ||
      typeof bonded !== "bigint" ||
      gasReserve < 0n ||
      gasReserve > amount ||
      bonded < 0n
    )
      throw new Error("invalid-risk-reservation");
    const day = riskDay(now, this.timeZone);
    const rows = this.readRows(now);
    if (rows.some((r) => r.id === id)) throw new Error("auction-already-reserved");
    if (this.trial) {
      const trialId = this.trial.id;
      const matching = rows.filter((r) => r.trialId === trialId);
      const maxAttempts = this.trial.maxAttempts ?? 1;
      if (maxAttempts > 0 && matching.length >= maxAttempts)
        throw new Error("trial-attempt-already-reserved");
      const reserved = matching.reduce((sum, row) => sum + row.amount, 0n);
      if (reserved + amount > this.trial.totalRiskWei)
        throw new Error("trial-risk-budget-exhausted");
    }

    // Preserve the current original-day constraint for relevant UTC legacy or
    // different-zone rows. Each such bucket counts ALL rows, including new ones,
    // so crossing the new midnight cannot reuse risk reserved in the old bucket.
    const buckets = new Map([[this.timeZone, day]]);
    for (const row of rows) {
      if (
        row.timeZone !== this.timeZone &&
        (row.day === riskDay(now, row.timeZone) || riskDay(row.reservedAt, this.timeZone) === day)
      ) {
        buckets.set(row.timeZone, riskDay(now, row.timeZone));
      }
    }
    let gasTotal = 0n;
    for (const [zone, bucketDay] of buckets) {
      const total = rows.reduce(
        (sum, row) => sum + (riskDay(row.reservedAt, zone) === bucketDay ? row.amount : 0n),
        0n,
      );
      if (total + amount > this.dailyLimit) throw new Error("daily-risk-budget-exhausted");
    }
    for (const row of rows) {
      if ([...buckets].some(([zone, bucketDay]) => riskDay(row.reservedAt, zone) === bucketDay))
        gasTotal += row.gasReserve;
    }
    if (gasTotal + gasReserve > bonded) throw new Error("bonded-gas-reservations-exhausted");
    const fd = fs.openSync(this.file, "a", 0o600);
    try {
      fs.writeSync(
        fd,
        json({
          schema: 2,
          timeZone: this.timeZone,
          day,
          id,
          amount,
          gasReserve,
          reservedAt: now,
          trialId: this.trial?.id,
        }) + "\n",
      );
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  }
}

function riskDay(timestamp: number, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(timestamp);
  const part = (type: string) => parts.find((p) => p.type === type)?.value;
  return `${part("year")}-${part("month")}-${part("day")}`;
}

function parseRiskRow(value: unknown, now: number) {
  if (!value || typeof value !== "object") throw new Error("invalid-risk-journal-row");
  const r = value as Record<string, unknown>;
  const legacy = r.schema === undefined && r.timeZone === undefined;
  if (!legacy && (r.schema !== 2 || typeof r.timeZone !== "string"))
    throw new Error("invalid-risk-journal-schema");
  const timeZone = legacy
    ? "UTC"
    : new Intl.DateTimeFormat("en-CA", { timeZone: r.timeZone as string }).resolvedOptions()
        .timeZone;
  if (
    typeof r.id !== "string" ||
    !r.id ||
    !Number.isSafeInteger(r.reservedAt) ||
    (r.reservedAt as number) < 0 ||
    (r.reservedAt as number) > now ||
    r.day !== riskDay(r.reservedAt as number, timeZone)
  )
    throw new Error("invalid-risk-journal-time-or-id");
  const unsigned = (value: unknown) => {
    if (typeof value !== "string" || !/^(0|[1-9][0-9]*)$/.test(value))
      throw new Error("invalid-risk-journal-amount");
    return BigInt(value);
  };
  const amount = unsigned(r.amount);
  const gasReserve = unsigned(r.gasReserve ?? (legacy ? r.amount : undefined));
  if (amount <= 0n || gasReserve > amount) throw new Error("invalid-risk-journal-amount");
  if (
    r.trialId !== undefined &&
    (typeof r.trialId !== "string" || !/^[a-zA-Z0-9-]{1,100}$/.test(r.trialId))
  )
    throw new Error("invalid-risk-journal-trial");
  return {
    id: r.id,
    day: r.day,
    timeZone,
    reservedAt: r.reservedAt as number,
    amount,
    gasReserve,
    trialId: r.trialId,
  };
}
