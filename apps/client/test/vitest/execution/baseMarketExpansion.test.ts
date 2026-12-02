import { MARKETS_FETCHING_COOLDOWN_PERIOD } from "@morpho-blue-liquidation-bot/config";
import { MorphoApiDataProvider } from "@morpho-blue-liquidation-bot/data-providers";
import {
  Erc20Wrapper,
  Erc4626,
  UniswapV3Venue,
} from "@morpho-blue-liquidation-bot/liquidity-venues";
import type { Pricer } from "@morpho-blue-liquidation-bot/pricers";
import { AccrualPosition, MarketUtils, type MarketId } from "@morpho-org/blue-sdk";
import { blueOracleAbi, fetchMarket } from "@morpho-org/blue-sdk-viem";
import {
  createAnvilTestClient,
  spawnAnvil,
  testAccount,
  type AnvilTestClient,
} from "@morpho-org/test";
import { bytecode, executorAbi, ExecutorEncoder } from "executooor-viem";
import nock from "nock";
import {
  erc20Abi,
  formatUnits,
  http,
  parseEventLogs,
  parseUnits,
  type Address,
  type Hex,
} from "viem";
import { readContract } from "viem/actions";
import { base } from "viem/chains";
import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";

import { morphoBlueAbi } from "../../../src/abis/morpho/morphoBlue.js";
import { LiquidationBot } from "../../../src/bot.js";
import { MarketsFetchingCooldownMechanism } from "../../../src/utils/cooldownMechanisms.js";
import { MORPHO, USDC_BASE, borrower } from "../../constants.js";
import { setupPosition } from "../../helpers.js";
import { baseForkParameters, type ExecutorEncoderTestContext } from "../../setup.js";

// This suite must never import a wallet or RPC credentials from a developer .env,
// even when it is run outside the dedicated dotenv-free acceptance runner.
vi.mock("dotenv", () => ({
  default: { config: () => ({ parsed: {} }) },
  config: () => ({ parsed: {} }),
}));

const WETH_BASE = "0x4200000000000000000000000000000000000006" as Address;
const FIXTURE_WETH_USD = 2_500;
const USDC_DECIMALS = 6;
const MARKETS = [
  {
    name: "cbDOGE/USDC",
    id: "0x73527ddd796e6d4f48387adaae36f6f3d49d606d7f2a15eb0c931416a58875d8",
    collateral: "0xcbD06E5A2B0C65597161de254AA074E489dEb510",
    decimals: 8,
    lltv: 625_000_000_000_000_000n,
  },
  {
    name: "KTA/USDC",
    id: "0x6b52694164c1c86d6e834b05b8d35eb5d178ca2587a059143ac8b159a4dcf225",
    collateral: "0xc0634090F2Fe6c6d75e61Be2b949464aBB498973",
    decimals: 18,
    lltv: 770_000_000_000_000_000n,
  },
] as const;

function testLimit(name: string, fallback: number, allowZero = false) {
  const raw = process.env[name];
  const value = raw === undefined ? fallback : Number(raw);
  if (raw?.trim() === "" || !Number.isFinite(value) || (allowZero ? value < 0 : value <= 0)) {
    throw new Error(`${name} must be a finite ${allowZero ? "non-negative" : "positive"} number`);
  }
  return value;
}

// These defaults mirror the non-secret operational limits observed 2026-09-14.
// They are NOT loaded from the running service or the project's .env.
const limits = {
  maxRepayUsd: testLimit("BASE_EXPANSION_MAX_REPAY_USD", 2_500),
  minNetProfitUsd: testLimit("BASE_EXPANSION_MIN_NET_PROFIT_USD", 0, true),
  maxGasUsd: testLimit("BASE_EXPANSION_MAX_GAS_USD", 2),
};
const cbDogeMaxRepayUsd = testLimit(
  "BASE_EXPANSION_CBDOGE_MAX_REPAY_USD",
  Math.min(10, limits.maxRepayUsd),
);
if (cbDogeMaxRepayUsd > limits.maxRepayUsd) {
  throw new Error("BASE_EXPANSION_CBDOGE_MAX_REPAY_USD cannot exceed the global test repay cap");
}
const rawBorrow = process.env.BASE_EXPANSION_BORROW_USDC ?? "100";
if (!/^\d+(?:\.\d{1,6})?$/.test(rawBorrow) || Number(rawBorrow) <= 0) {
  throw new Error("BASE_EXPANSION_BORROW_USDC must be positive with at most 6 decimal places");
}
const borrowAmount = parseUnits(rawBorrow, USDC_DECIMALS);

function testWei(name: string, fallback: bigint) {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  if (!/^[1-9]\d*$/.test(raw)) throw new Error(`${name} must be a positive integer in wei`);
  return BigInt(raw);
}

// Frozen public read-only observation, not an assertion about future gas prices.
// eth_getBlockByNumber/latest, eth_maxPriorityFeePerGas and eth_gasPrice returned
// 5,000,000 / 1,000,000 / 6,000,000 wei respectively. The previous fixture let
// Anvil suggest a 1 gwei tip, ~1000x this Base sample, and omitted production
// competitive-fee bounds. Do not mock simulation, fee-oracle reads or settlement.
const feeObservation = {
  observedAtUtc: "2026-09-15T01:52:11.377Z",
  endpoint: "https://mainnet.base.org",
  blockHash: "0x7c740c7799d45f2a234244ed059ef635f5ce7d8e72627713cdbc0c423d5ee224",
  baseFeePerGasWei: "5000000",
  suggestedPriorityFeePerGasWei: "1000000",
  gasPriceWei: "6000000",
};
const sampledBaseFee = testWei("BASE_EXPANSION_BASE_FEE_WEI", 5_000_000n);
const sampledPriorityFee = testWei("BASE_EXPANSION_PRIORITY_FEE_WEI", 1_000_000n);
const competitiveFeePolicy = {
  priorityFeeMultiplier: 2,
  minPriorityFeeGwei: 0.0005,
  maxPriorityFeeGwei: 0.25,
} as const;
// Only the local client's fee *recommendation* is fixed to the public sample.
// Transaction fees remain real EIP-1559 fields, enforced by disposable Anvil.
const fixtureChain = {
  ...base,
  fees: { ...base.fees, maxPriorityFeePerGas: sampledPriorityFee },
};
const SCENARIOS = [
  { market: MARKETS[0], kind: "settlement", borrowAmount, baseFee: sampledBaseFee },
  { market: MARKETS[1], kind: "settlement", borrowAmount, baseFee: sampledBaseFee },
  // Keep the same position, $10 repayment cap and production gas ceiling. Only
  // L2 base fee changes: a genuine fee-risk rejection, not a mocked failure.
  { market: MARKETS[0], kind: "high-fee-skip", borrowAmount, baseFee: 10_000_000_000n },
  // Preserve yesterday's actual failed assumptions as an explicitly negative
  // regression: Anvil's 1 gwei tip, zero L2 base fee, and old constructor fee
  // defaults. These are NOT the current daemon's competitive-fee settings.
  { market: MARKETS[0], kind: "legacy-anvil-high-tip-skip", borrowAmount, baseFee: 0n },
  // Positive but sub-cent liquidation proceeds cannot finance the real fee
  // estimate. This is an artificial dust position, not a historical replay.
  {
    market: MARKETS[1],
    kind: "dust-skip",
    borrowAmount: parseUnits("0.001", USDC_DECIMALS),
    baseFee: sampledBaseFee,
  },
] as const;

async function assertDisposableBaseFork(client: AnvilTestClient<typeof base>) {
  // Inspect the actual client transport, not RPC_URL_8453 (the read-only upstream).
  // Unknown/uninspectable transports fail closed before any deployment or fixture write.
  const transport = client.transport as { type?: string; url?: unknown };
  if (transport.type !== "http" || typeof transport.url !== "string") {
    throw new Error("Market expansion acceptance requires an inspectable HTTP loopback transport");
  }
  const url = new URL(transport.url);
  if (
    url.protocol !== "http:" ||
    !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ||
    !url.port ||
    url.username ||
    url.password
  ) {
    throw new Error("Refusing market expansion fixture writes outside localhost Anvil");
  }
  if (client.chain.id !== base.id || (await client.getChainId()) !== base.id) {
    throw new Error("Market expansion fixture chain must be Base (8453)");
  }
  const version = await client.request({ method: "web3_clientVersion" });
  if (!/anvil/i.test(version)) throw new Error("Loopback fixture must report an Anvil client");
  if (client.account.address.toLowerCase() !== testAccount().address.toLowerCase()) {
    throw new Error("Only the disposable testAccount may sign in market expansion acceptance");
  }
}

// createViemTest itself changes the timestamp interval before its caller can
// check the endpoint. Own the fixture here: the first RPCs are read-only guards;
// every timestamp/fee/state mutation and deployment occurs only AFTER them.
const expansionTest = test.extend<
  { client: AnvilTestClient<typeof base> } & ExecutorEncoderTestContext<typeof base>
>({
  // Vitest requires an object-pattern argument for fixture dependency discovery.
  // eslint-disable-next-line no-empty-pattern
  client: async ({}, use) => {
    const { rpcUrl, stop } = await spawnAnvil({
      ...baseForkParameters,
      forkChainId: base.id,
      autoImpersonate: true,
      order: "fifo",
      stepsTracing: true,
      pruneHistory: true,
      gasPrice: sampledBaseFee + sampledPriorityFee,
      blockBaseFeePerGas: sampledBaseFee,
    });
    try {
      const client = createAnvilTestClient(http(rpcUrl, { timeout: 30_000 }), {
        ...fixtureChain,
        fees: { ...fixtureChain.fees },
      });
      await assertDisposableBaseFork(client);
      await client.setBlockTimestampInterval({ interval: 1 });
      await use(client);
    } finally {
      stop();
    }
  },
  encoder: async ({ client }, use) => {
    await assertDisposableBaseFork(client);
    const receipt = await client.deployContractWait({
      abi: executorAbi,
      bytecode,
      args: [client.account.address],
    });
    expect(receipt.status).toBe("success");
    await use(new ExecutorEncoder(receipt.contractAddress, client));
  },
});

/**
 * Artificial compatibility fixtures, NOT replays of the historical liquidations.
 * The real market/oracle/token/AMM are forked, but a disposable borrower is funded
 * with 100 USDC of debt by default (0.001 USDC for the explicit dust case) and
 * its collateral record is halved (HF ~0.95).
 * Neither the historical KTA dust trade nor mainnet profitability is established.
 * USDC=1 USD and WETH=2500 USD are TEST valuations; collateral USD is derived from
 * that fork's actual oracle. Local Anvil also does not reproduce sequencer races
 * or guarantee complete OP-stack receipt-fee accounting.
 */
describe("Base market expansion: artificial compatibility fixtures", () => {
  beforeAll(() => {
    // A fixed head is required so both successes and failures can be reproduced.
    // Do not silently switch to a different head if archive access fails.
    expect(Number.isSafeInteger(baseForkParameters.forkBlockNumber)).toBe(true);
    expect(baseForkParameters.forkBlockNumber).toBeGreaterThan(0);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    nock.cleanAll();
  });

  for (const scenario of SCENARIOS) {
    const { market } = scenario;
    expansionTest.sequential(
      `${market.name}: ${scenario.kind} through production venues and unchanged risk limits`,
      async ({ encoder }) => {
        const { client } = encoder;
        await assertDisposableBaseFork(client);
        const raw = await readContract(client, {
          address: MORPHO,
          abi: morphoBlueAbi,
          functionName: "idToMarketParams",
          args: [market.id],
        });
        const params = {
          loanToken: raw[0],
          collateralToken: raw[1],
          oracle: raw[2],
          irm: raw[3],
          lltv: raw[4],
        };
        expect(MarketUtils.getMarketId(params)).toBe(market.id);
        expect(params.loanToken).toBe(USDC_BASE);
        expect(params.collateralToken).toBe(market.collateral);
        expect(params.lltv).toBe(market.lltv);
        const [oraclePrice, collateralDecimals, loanDecimals] = await Promise.all([
          readContract(client, {
            address: params.oracle,
            abi: blueOracleAbi,
            functionName: "price",
          }),
          readContract(client, {
            address: params.collateralToken,
            abi: erc20Abi,
            functionName: "decimals",
          }),
          readContract(client, {
            address: params.loanToken,
            abi: erc20Abi,
            functionName: "decimals",
          }),
        ]);
        expect(oraclePrice).toBeGreaterThan(0n);
        expect(collateralDecimals).toBe(market.decimals);
        expect(loanDecimals).toBe(USDC_DECIMALS);
        const collateralUsd = Number(
          formatUnits(oraclePrice, 36 + loanDecimals - collateralDecimals),
        );
        expect(Number.isFinite(collateralUsd)).toBe(true);
        expect(collateralUsd).toBeGreaterThan(0);
        const pricer: Pricer = {
          price: (_client, asset) => {
            const prices: Record<string, number> = {
              [USDC_BASE.toLowerCase()]: 1,
              [WETH_BASE.toLowerCase()]: FIXTURE_WETH_USD,
              [params.collateralToken.toLowerCase()]: collateralUsd,
            };
            return prices[asset.toLowerCase()];
          },
        };

        // Set up at HF 1.90. setupPosition halves the collateral record, creating
        // an artificial HF 0.95 position without overwriting the live oracle/AMM.
        const denominator = oraclePrice * params.lltv * 10n;
        const collateralAmount =
          (scenario.borrowAmount * 10n ** 54n * 19n + denominator - 1n) / denominator;
        await setupPosition(
          client as unknown as AnvilTestClient,
          params,
          collateralAmount,
          scenario.borrowAmount,
          base.id,
        );
        const before = await readContract(client, {
          address: MORPHO,
          abi: morphoBlueAbi,
          functionName: "position",
          args: [market.id, borrower.address],
        });
        const forkMarket = await fetchMarket(market.id as MarketId, client, {
          chainId: base.id,
          deployless: false,
        });
        const timestamp = (await client.getBlock()).timestamp;
        const position = new AccrualPosition(
          {
            user: borrower.address,
            supplyShares: before[0],
            borrowShares: before[1],
            collateral: before[2],
          },
          forkMarket.accrueInterest(
            timestamp > forkMarket.lastUpdate ? timestamp : forkMarket.lastUpdate,
          ),
        );
        expect(position.isLiquidatable, "artificial fixture must actually be liquidatable").toBe(
          true,
        );
        const treasuryBefore = await client.balanceOf({ erc20: USDC_BASE });
        const executorBalanceBefore = await client.balanceOf({
          erc20: USDC_BASE,
          owner: encoder.address,
        });
        // cbDOGE liquidity is thin: test the stricter per-market safety cap,
        // not an oversized artificial liquidation under the global ceiling.
        const marketMaxRepayUsd =
          market.name === "cbDOGE/USDC" ? { [market.id]: cbDogeMaxRepayUsd } : undefined;
        const effectiveMaxRepayUsd =
          market.name === "cbDOGE/USDC" ? cbDogeMaxRepayUsd : limits.maxRepayUsd;
        const legacyFees = scenario.kind === "legacy-anvil-high-tip-skip";
        const fixturePriorityFee = legacyFees ? 1_000_000_000n : sampledPriorityFee;
        const feePolicy = legacyFees
          ? { priorityFeeMultiplier: 1, minPriorityFeeGwei: 0, maxPriorityFeeGwei: 100 }
          : competitiveFeePolicy;
        client.chain.fees = {
          ...client.chain.fees,
          maxPriorityFeePerGas: fixturePriorityFee,
        };
        const bot = new LiquidationBot({
          logTag: `Base expansion fixture ${market.name} ${scenario.kind}`,
          chainId: base.id,
          client,
          wNative: WETH_BASE,
          vaultWhitelist: [],
          additionalMarketsWhitelist: [market.id],
          executorAddress: encoder.address,
          treasuryAddress: client.account.address,
          dataProvider: new MorphoApiDataProvider(),
          liquidityVenues: [new Erc20Wrapper(), new Erc4626(), new UniswapV3Venue()],
          pricers: [pricer],
          ...feePolicy,
          safety: {
            ...limits,
            marketMaxRepayUsd,
            // The checked disposable localhost client is the ONLY broadcaster.
            liveTrading: true,
            allowedAssets: [market.collateral, USDC_BASE],
          },
          marketsFetchingCooldownMechanism: new MarketsFetchingCooldownMechanism(
            MARKETS_FETCHING_COOLDOWN_PERIOD,
          ),
        });
        // Install scenario fee state before any warmup may cache a fee quote.
        await assertDisposableBaseFork(client);
        await client.setNextBlockBaseFeePerGas({ baseFeePerGas: scenario.baseFee });
        await client.mine({ blocks: 1 });
        const feeBlock = await client.getBlock();
        expect(feeBlock.baseFeePerGas).toBe(scenario.baseFee);
        // Exercise the same public warmup used at production startup. This
        // fixture is not an end-to-end Flashblocks latency/SLA acceptance test.
        const warmupStarted = performance.now();
        await bot.warmFastPath();
        const warmupMs = Math.round(performance.now() - warmupStarted);
        const nonceBefore = await client.getTransactionCount({
          address: client.account.address,
          blockTag: "pending",
        });
        const log = vi.spyOn(console, "log");
        // Observability only: keep the real signer and sender implementations.
        const sign = vi.spyOn(client.account, "signTransaction");
        await bot.run();
        const lines = log.mock.calls.map((call) => String(call[0]));
        const find = (marker: string) => lines.find((line) => line.includes(marker));
        expect(find("[教学][发现]"), "must discover the artificial position").toBeDefined();
        expect(find("via UniswapV3Venue"), "must use a production Base venue").toBeDefined();
        const resultMetadata = {
          artificialPosition: true,
          historicalReplay: false,
          scenario: scenario.kind,
          market: market.name,
          marketId: market.id,
          forkBlock: baseForkParameters.forkBlockNumber,
          borrowUsdc: formatUnits(scenario.borrowAmount, USDC_DECIMALS),
          limits,
          marketMaxRepayUsd,
          effectiveMaxRepayUsd,
          testPrices: { usdcUsd: 1, wethUsd: FIXTURE_WETH_USD, collateralUsd },
          feeObservation,
          fixtureFees: {
            localBaseFeePerGasWei: scenario.baseFee.toString(),
            suggestedPriorityFeePerGasWei: fixturePriorityFee.toString(),
            competitiveFeePolicy: feePolicy,
            legacyAnvilDefaults: legacyFees,
            l1AndOperatorFees: "Unmodified forked Base GasPriceOracle, not mocked or zeroed",
          },
          warmupMs,
          opStackFeeAccounting:
            "Anvil fixture with frozen fee/valuation assumptions; not evidence of actual mainnet net profit",
        };
        if (scenario.kind !== "settlement") {
          const skip = find("[教学][跳过]");
          expect(skip, "negative fixture must reach an explicit production risk rejection").toMatch(
            /reason=.*(?:gas cost|gas USD|estimated gas|dynamic floor|net profit|profit is not positive)/i,
          );
          expect(
            find("stage=simulation"),
            "must exercise real full-calldata simulation",
          ).toBeDefined();
          expect(find("stage=totalFee"), "must price the real fork fee components").toBeDefined();
          expect(
            find("[教学][模拟]"),
            "a rejected opportunity must not pass profit checks",
          ).toBeUndefined();
          expect(find("[教学][LIVE]"), "a skip is not a settlement").toBeUndefined();
          expect(sign, "risk rejection must happen before local signing").not.toHaveBeenCalled();
          expect(
            await client.getTransactionCount({
              address: client.account.address,
              blockTag: "pending",
            }),
          ).toBe(nonceBefore);
          expect(
            await readContract(client, {
              address: MORPHO,
              abi: morphoBlueAbi,
              functionName: "position",
              args: [market.id, borrower.address],
            }),
          ).toEqual(before);
          expect(await client.balanceOf({ erc20: USDC_BASE })).toBe(treasuryBefore);
          expect(await client.balanceOf({ erc20: USDC_BASE, owner: encoder.address })).toBe(
            executorBalanceBefore,
          );
          const liquidations = await client.getContractEvents({
            address: MORPHO,
            abi: morphoBlueAbi,
            eventName: "Liquidate",
            fromBlock: feeBlock.number,
            toBlock: "latest",
          });
          expect(liquidations, "negative fixture must emit no liquidation event").toHaveLength(0);
          console.log(
            "BASE_EXPANSION_FIXTURE_RESULT",
            JSON.stringify({ ...resultMetadata, acceptance: "safe-skip-only", reason: skip }),
          );
          return;
        }
        expect(find("[教学][模拟]"), "must pass full calldata simulation").toBeDefined();
        expect(find("[Flashblocks][竞价]"), "must price a real EIP-1559 transaction").toBeDefined();
        const submission = find("[教学][LIVE]");
        expect(submission, "no submission means compatibility acceptance FAILED").toBeDefined();
        const hash = /\bid=(0x[0-9a-fA-F]{64})\b/.exec(submission ?? "")?.[1] as Hex | undefined;
        expect(hash, "must capture the bot's own transaction hash").toBeDefined();
        expect(sign, "positive fixture must really sign locally").toHaveBeenCalledOnce();
        if (!hash) throw new Error("No local liquidation transaction was submitted");
        await client.mine({ blocks: 1 });
        const receipt = await client.waitForTransactionReceipt({ hash, timeout: 30_000 });
        expect(receipt.status).toBe("success");
        const liquidations = parseEventLogs({
          abi: morphoBlueAbi,
          eventName: "Liquidate",
          logs: receipt.logs.filter(
            (entry) => entry.address.toLowerCase() === MORPHO.toLowerCase(),
          ),
          strict: true,
        });
        expect(liquidations).toHaveLength(1);
        const event = liquidations[0]!;
        expect(event.args.id).toBe(market.id);
        expect(event.args.borrower.toLowerCase()).toBe(borrower.address.toLowerCase());
        expect(event.args.caller.toLowerCase()).toBe(encoder.address.toLowerCase());
        expect(event.args.repaidAssets).toBeGreaterThan(0n);
        expect(event.args.repaidShares).toBeGreaterThan(0n);
        expect(event.args.seizedAssets).toBeGreaterThan(0n);
        expect(Number(formatUnits(event.args.repaidAssets, loanDecimals))).toBeLessThanOrEqual(
          effectiveMaxRepayUsd,
        );
        const after = await readContract(client, {
          address: MORPHO,
          abi: morphoBlueAbi,
          functionName: "position",
          args: [market.id, borrower.address],
        });
        const treasuryAfter = await client.balanceOf({ erc20: USDC_BASE });
        expect(after[1]).toBeLessThan(before[1]);
        expect(after[2]).toBeLessThan(before[2]);
        expect(treasuryAfter).toBeGreaterThan(treasuryBefore);
        expect(await client.balanceOf({ erc20: USDC_BASE, owner: encoder.address })).toBe(0n);
        console.log(
          "BASE_EXPANSION_FIXTURE_RESULT",
          JSON.stringify({
            ...resultMetadata,
            acceptance: "real-local-settlement",
            transactionHash: hash,
            receiptStatus: receipt.status,
            repaidUsdc: formatUnits(event.args.repaidAssets, loanDecimals),
            treasuryIncreaseUsdc: formatUnits(treasuryAfter - treasuryBefore, loanDecimals),
          }),
        );
      },
    );
  }
});
