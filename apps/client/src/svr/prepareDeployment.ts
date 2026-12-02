import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import {
  SVR_BASE as B,
  SVR_DEPLOYMENT as D,
  svrDeploymentConfig,
} from "@morpho-blue-liquidation-bot/config/svrAtlas";
import {
  encodeAbiParameters,
  encodeDeployData,
  keccak256,
  parseAbiParameters,
  toHex,
  zeroAddress,
  type Abi,
  type Hex,
} from "viem";

import { safeError } from "./logging.js";

interface Artifact {
  abi: Abi;
  bytecode: { object: Hex; linkReferences: Record<string, unknown> };
  metadata: {
    compiler: { version: string };
    settings: {
      evmVersion: string;
      viaIR: boolean;
      optimizer: { enabled: boolean; runs: number };
      compilationTarget: Record<string, string>;
    };
    sources: Record<string, { keccak256: Hex }>;
  };
}
/** Validates a freshly compiled artifact; no RPC, signing, wallet or send interface exists here. */
export function loadDeploymentArtifact(contractDirectory: string): Artifact {
  const dir = fs.realpathSync(contractDirectory);
  const artifact = JSON.parse(fs.readFileSync(path.join(dir, D.artifact), "utf8")) as Artifact;
  const metadata = artifact.metadata;
  if (
    metadata.compiler.version !== D.compiler ||
    metadata.settings.evmVersion !== D.evmVersion ||
    !metadata.settings.viaIR ||
    !metadata.settings.optimizer.enabled ||
    metadata.settings.optimizer.runs !== D.optimizerRuns ||
    JSON.stringify(metadata.settings.compilationTarget) !==
      JSON.stringify({ "src/MorphoAtlasSolver.sol": "MorphoAtlasSolver" })
  )
    throw new Error("unexpected-compiler-or-target");
  if (
    !/^0x(?:[a-fA-F0-9]{2})+$/.test(artifact.bytecode.object) ||
    Object.keys(artifact.bytecode.linkReferences).length
  )
    throw new Error("invalid-or-unlinked-creation-bytecode");
  const abi = JSON.parse(fs.readFileSync(path.join(dir, D.abi), "utf8"));
  if (JSON.stringify(artifact.abi) !== JSON.stringify(abi))
    throw new Error("exported-ABI-artifact-mismatch");
  if (!metadata.sources["src/MorphoAtlasSolver.sol"])
    throw new Error("missing-solver-source-metadata");
  for (const [name, record] of Object.entries(metadata.sources)) {
    const resolved = fs.realpathSync(path.resolve(dir, name));
    if (!resolved.startsWith(dir + path.sep)) throw new Error("source-outside-contract-directory");
    if (keccak256(toHex(fs.readFileSync(resolved))) !== record.keccak256)
      throw new Error("artifact-source-hash-mismatch");
  }
  return artifact;
}
export function prepareDeployment(
  input: ReturnType<typeof svrDeploymentConfig>,
  artifact: Artifact,
) {
  const { config: c, owner, deployer } = input;
  if (owner === zeroAddress || deployer === zeroAddress) throw new Error("zero-owner-or-deployer");
  const limits = {
    maxSeizedAssets: c.maxSeizedAssets,
    maxRepaidAssets: c.maxRepayAssets,
    maxBidWei: c.maxBidWei,
    minProfitWei: c.minNetProfitWei,
  };
  if (Object.values(limits).some((n) => n <= 0n || n >= 1n << 256n))
    throw new Error("constructor-limits-must-be-positive-uint256");
  for (const route of [c.collateralToLoanPath, c.loanToWethPath]) {
    if (!route) continue;
    for (let offset = 42; offset < route.length; offset += 46)
      if (BigInt(`0x${route.slice(offset, offset + 6)}`) === 0n)
        throw new Error("zero-swap-fee-tier");
  }
  const marketParams = {
    loanToken: B.usdc,
    collateralToken: B.collateral,
    oracle: B.oracle,
    irm: B.irm,
    lltv: B.lltv,
  };
  const marketId = keccak256(
    encodeAbiParameters(
      parseAbiParameters(
        "(address loanToken,address collateralToken,address oracle,address irm,uint256 lltv)",
      ),
      [marketParams],
    ),
  );
  if (marketId !== B.marketId) throw new Error("market-profile-hash-mismatch");
  const missing = [
    !owner && "SVR_SIGNER_ADDRESS",
    !c.collateralToLoanPath && "SVR_COLLATERAL_TO_LOAN_PATH",
    !c.loanToWethPath && "SVR_LOAN_TO_WETH_PATH",
  ].filter((x): x is string => !!x);
  const args = [
    B.weth,
    B.atlas,
    owner,
    B.morpho,
    B.router,
    marketParams,
    c.collateralToLoanPath,
    c.loanToWethPath,
    limits,
  ];
  const data = missing.length
    ? undefined
    : encodeDeployData({ abi: artifact.abi, bytecode: artifact.bytecode.object, args });
  return {
    kind: "unsigned-svr-solver-deployment-plan",
    schema: 1,
    status: data ? "unsigned-review-only" : "missing-public-inputs",
    readyToBroadcast: false,
    liveTradingEnabled: false,
    signatureProduced: false,
    broadcast: false,
    missing,
    owner: owner ?? null,
    ownerControlVerified: false,
    deployer: deployer ?? null,
    chainId: B.chainId,
    marketId,
    contracts: { weth: B.weth, atlas: B.atlas, morpho: B.morpho, router: B.router },
    marketParams,
    limits,
    routes: {
      collateralToLoan: c.collateralToLoanPath ?? null,
      loanToWeth: c.loanToWethPath ?? null,
      historicalPresetRequested: input.historicalRoutesRequested,
      currentLiquidityVerified: false,
      collateralPathHash: c.collateralToLoanPath ? keccak256(c.collateralToLoanPath) : null,
      profitPathHash: c.loanToWethPath ? keccak256(c.loanToWethPath) : null,
    },
    compiler: artifact.metadata.compiler.version,
    sourceHashes: Object.fromEntries(
      Object.entries(artifact.metadata.sources).map(([name, source]) => [name, source.keccak256]),
    ),
    creationBytecodeHash: keccak256(artifact.bytecode.object),
    constructorArguments: data ? args : null,
    // Contract creation MUST omit `to`; the zero address would NOT deploy this solver.
    transaction: data
      ? { chainId: toHex(B.chainId), ...(deployer ? { from: deployer } : {}), value: "0x0", data }
      : null,
    unsignedDataHash: data ? keccak256(data) : null,
    blockers: [
      "Owner is immutable; verify control of the exact address before signing.",
      "No current-state deployment simulation, gas estimate or route quote is included.",
      "Production bid/gas/net-profit and inventory-trace acceptance is still incomplete.",
      "Gas fees, nonce and any bonding amount require separate review; no funding transaction is generated.",
      "This file is not a live acceptance record and cannot enable the bot.",
    ],
  };
}
export function main() {
  const input = svrDeploymentConfig();
  const artifact = loadDeploymentArtifact(path.resolve(D.contractDirectory));
  const report = prepareDeployment(input, artifact);
  const dir = path.resolve(input.config.outputDir, "deployment");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `${new Date().toISOString().replaceAll(":", "-")}.unsigned.json`);
  fs.writeFileSync(
    file,
    JSON.stringify(report, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2) + "\n",
    { flag: "wx", mode: 0o600 },
  );
  console.log(
    JSON.stringify({
      file,
      status: report.status,
      missing: report.missing,
      signed: false,
      broadcast: false,
      live: false,
    }),
  );
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    main();
  } catch (error) {
    console.error(JSON.stringify({ error: safeError(error), signed: false, broadcast: false }));
    process.exitCode = 1;
  }
}
