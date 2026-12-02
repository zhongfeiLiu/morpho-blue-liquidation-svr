import { MorphoApiDataProvider } from "@morpho-blue-liquidation-bot/data-providers";
import {
  Erc20Wrapper,
  Erc4626,
  UniswapV3Venue,
} from "@morpho-blue-liquidation-bot/liquidity-venues";
import type { Pricer } from "@morpho-blue-liquidation-bot/pricers";
import { AccrualPosition, type MarketId } from "@morpho-org/blue-sdk";
import { blueOracleAbi, fetchMarket } from "@morpho-org/blue-sdk-viem";
import {
  createAnvilTestClient,
  spawnAnvil,
  testAccount,
  type AnvilTestClient,
} from "@morpho-org/test";
import { bytecode, executorAbi, ExecutorEncoder } from "executooor-viem";
import nock from "nock";
import { erc20Abi, formatUnits, http, parseEventLogs, parseUnits, type Hex } from "viem";
import { base } from "viem/chains";
import { afterEach, describe, expect, test, vi } from "vitest";

import { morphoBlueAbi } from "../../../src/abis/morpho/morphoBlue.js";
import { LiquidationBot } from "../../../src/bot.js";
import { MarketsFetchingCooldownMechanism } from "../../../src/utils/cooldownMechanisms.js";
import { ExecutionLease } from "../../../src/utils/executionLease.js";
import * as pendingFreshness from "../../../src/utils/pendingFreshness.js";
import { createRpcFetchWithBodyDeadline } from "../../../src/utils/rpcFetchDeadline.js";
import { MORPHO, USDC_BASE, borrower } from "../../constants.js";
import { setupPosition } from "../../helpers.js";

vi.mock("dotenv", () => ({
  default: { config: () => ({ parsed: {} }) },
  config: () => ({ parsed: {} }),
}));
const WETH = "0x4200000000000000000000000000000000000006";
const MARKETS = [
  {
    name: "WETH/USDC",
    id: "0x8793cf302b8ffd655ab97bd1c695dbd967807e8367a65cb2f4edaf1380ba1bda",
    collateral: WETH,
    cap: 250_000,
  },
  {
    name: "cbBTC/USDC",
    id: "0x9103c3b4e834476c9a62ea009ba2c884ee42e94e6e314a26f04d312434191836",
    collateral: "0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf",
    cap: 250_000,
  },
  {
    name: "cbXRP/USDC",
    id: "0xd4a903dc6d949519060c7707f9604fdc9772c046e05c2e3a8fce0bd7196e4109",
    collateral: "0xcb585250f852C6c6bf90434AB21A00f02833a4af",
    cap: 5_000,
  },
  {
    name: "SOL/USDC",
    id: "0x7dc02ff6c536b1d49d7fba770438d79f5bd1f1c78884629b7d1aaee19675782b",
    collateral: "0x311935Cd80B76769bF2ecC9D8Ab7635b2139cf82",
    cap: 15_000,
  },
] as const;
const forkBlock = Number(process.env.RELEASE_FORK_BLOCK);
const upstream = process.env.RELEASE_FORK_UPSTREAM;
const sampledBaseFee = BigInt(process.env.RELEASE_BASE_FEE_WEI ?? "5000000");
const sampledTip = BigInt(process.env.RELEASE_TIP_WEI ?? "1000000");
const blockTag = process.env.RELEASE_BLOCK_TAG === "latest" ? "latest" : "pending";

async function assertLocal(client: AnvilTestClient<typeof base>, expectedUrl: string) {
  const transport = client.transport as { type?: string; url?: string };
  if (transport.type !== "http" || transport.url !== expectedUrl) throw Error("Unowned transport");
  const url = new URL(expectedUrl);
  if (url.protocol !== "http:" || !["localhost", "127.0.0.1"].includes(url.hostname) || !url.port)
    throw Error("Only disposable loopback Anvil may receive writes");
  if (
    (await client.getChainId()) !== 8453 ||
    !/anvil/i.test(await client.request({ method: "web3_clientVersion" }))
  )
    throw Error("Not a Base Anvil fork");
  if (client.account.address !== testAccount().address)
    throw Error("Only public test account allowed");
}

// Artificial positions on real forked markets/oracles/AMMs, NOT historical profit
// replays or a Flashblocks latency/sequencer acceptance test. No real wallet read.
describe("release readiness: current four markets on disposable Base forks", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    nock.cleanAll();
  });
  for (const market of MARKETS) {
    test.sequential(
      `${market.name}: expired lease cannot sign; fresh lease settles locally`,
      async () => {
        expect(Number.isSafeInteger(forkBlock) && forkBlock > 0).toBe(true);
        expect(["https://base-rpc.publicnode.com", "https://mainnet.base.org"]).toContain(upstream);
        const { rpcUrl, stop } = await spawnAnvil({
          forkUrl: upstream,
          forkBlockNumber: forkBlock,
          forkChainId: 8453,
          host: "127.0.0.1",
          autoImpersonate: true,
          order: "fifo",
          stepsTracing: true,
          pruneHistory: true,
          timeout: 30_000,
          gasPrice: sampledBaseFee + sampledTip,
          blockBaseFeePerGas: sampledBaseFee,
        });
        try {
          const client = createAnvilTestClient(
            http(rpcUrl, { timeout: 30_000, fetchFn: createRpcFetchWithBodyDeadline(30_000) }),
            { ...base, fees: { ...base.fees, maxPriorityFeePerGas: sampledTip } },
          );
          await assertLocal(client, rpcUrl);
          await client.setBlockTimestampInterval({ interval: 1 });
          const deploy = await client.deployContractWait({
            abi: executorAbi,
            bytecode,
            args: [client.account.address],
          });
          expect(deploy.status).toBe("success");
          const encoder = new ExecutorEncoder(deploy.contractAddress, client);
          const raw = await client.readContract({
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
          expect(params.loanToken).toBe(USDC_BASE);
          expect(params.collateralToken.toLowerCase()).toBe(market.collateral.toLowerCase());
          const price = await client.readContract({
            address: params.oracle,
            abi: blueOracleAbi,
            functionName: "price",
          });
          const decimals = await client.readContract({
            address: params.collateralToken,
            abi: erc20Abi,
            functionName: "decimals",
          });
          const wethParams = await client.readContract({
            address: MORPHO,
            abi: morphoBlueAbi,
            functionName: "idToMarketParams",
            args: [MARKETS[0].id],
          });
          const wethPrice = await client.readContract({
            address: wethParams[2],
            abi: blueOracleAbi,
            functionName: "price",
          });
          const collateralUsd = Number(formatUnits(price, 36 + 6 - decimals));
          const wethUsd = Number(formatUnits(wethPrice, 24));
          expect(collateralUsd).toBeGreaterThan(0);
          expect(wethUsd).toBeGreaterThan(0);
          const pricer: Pricer = {
            price: (_client, asset) =>
              ({
                [USDC_BASE.toLowerCase()]: 1,
                [WETH.toLowerCase()]: wethUsd,
                [params.collateralToken.toLowerCase()]: collateralUsd,
              })[asset.toLowerCase()],
          };
          const borrowed = parseUnits("1000", 6);
          const denominator = price * params.lltv * 10n;
          const collateral = (borrowed * 10n ** 54n * 19n + denominator - 1n) / denominator;
          await assertLocal(client, rpcUrl);
          await setupPosition(
            client as unknown as AnvilTestClient,
            params,
            collateral,
            borrowed,
            8453,
          );
          await client.setNextBlockBaseFeePerGas({ baseFeePerGas: sampledBaseFee });
          await client.mine({ blocks: 1 });
          const before = await client.readContract({
            address: MORPHO,
            abi: morphoBlueAbi,
            functionName: "position",
            args: [market.id, borrower.address],
          });
          const model = await fetchMarket(market.id as MarketId, client, {
            chainId: 8453,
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
            model.accrueInterest(timestamp > model.lastUpdate ? timestamp : model.lastUpdate),
          );
          expect(position.isLiquidatable).toBe(true);
          const bot = new LiquidationBot({
            marketsFetchingCooldownMechanism: new MarketsFetchingCooldownMechanism(300_000),
            logTag: `Release fixture ${market.name}`,
            chainId: 8453,
            client,
            wNative: WETH,
            vaultWhitelist: [],
            additionalMarketsWhitelist: [market.id],
            executorAddress: encoder.address,
            treasuryAddress: client.account.address,
            dataProvider: new MorphoApiDataProvider(),
            liquidityVenues: [new Erc20Wrapper(), new Erc4626(), new UniswapV3Venue()],
            pricers: [pricer],
            priorityFeeMultiplier: 2,
            minPriorityFeeGwei: 0.0005,
            maxPriorityFeeGwei: 0.25,
            safety: {
              liveTrading: true,
              maxRepayUsd: 250_000,
              marketMaxRepayUsd: { [market.id]: market.cap },
              minNetProfitUsd: 0,
              maxGasUsd: 2,
              allowedAssets: [params.collateralToken, USDC_BASE],
            },
          });
          const warmStart = performance.now();
          await bot.warmFastPath();
          const warmupMs = performance.now() - warmStart;
          if (blockTag === "pending") {
            // A pinned archive fork's clock is old by definition. Advance ONLY
            // this already-checked disposable Anvil, never a public RPC, so the
            // real pending freshness gates can run instead of being mocked off.
            await assertLocal(client, rpcUrl);
            await client.setNextBlockTimestamp({
              timestamp: BigInt(Math.floor(Date.now() / 1000)),
            });
            await client.mine({ blocks: 1 });
          }
          const nonce = await client.getTransactionCount({
            address: client.account.address,
            blockTag: "pending",
          });
          const treasury = await client.balanceOf({ erc20: USDC_BASE });
          const sign = vi.spyOn(client.account, "signTransaction");
          // Observe the real implementation; a one-read fresh result is not
          // normally logged, so log presence is not a valid freshness assertion.
          const freshness = vi.spyOn(pendingFreshness, "readFreshest");
          const log = vi.spyOn(console, "log");
          await expect(
            bot.runPositions([position], blockTag, new ExecutionLease(performance.now() - 1)),
          ).rejects.toThrow(/deadline exceeded/);
          expect(sign).not.toHaveBeenCalled();
          expect(
            await client.getTransactionCount({
              address: client.account.address,
              blockTag: "pending",
            }),
          ).toBe(nonce);
          const lease = new ExecutionLease(performance.now() + 15_000);
          const start = performance.now();
          await bot.runPositions([position], blockTag, lease);
          const elapsedMs = performance.now() - start;
          const lines = log.mock.calls.map((call) => String(call[0]));
          const submission = lines.find((line) => line.includes("[教学][LIVE]"));
          expect(submission, "must submit on local fork, not silently skip").toBeDefined();
          expect(sign).toHaveBeenCalledOnce();
          expect(lease.submissionStarted).toBe(true);
          if (blockTag === "pending") {
            expect(freshness).toHaveBeenCalled();
            for (const result of freshness.mock.results) {
              if (result.type !== "return") throw new Error("Freshness check did not return");
              const snapshot = await result.value;
              expect(snapshot.meta).toBeDefined();
              expect(snapshot.fresh).toBe(true);
            }
          }
          const hash = /\bid=(0x[0-9a-fA-F]{64})\b/.exec(submission ?? "")?.[1] as Hex | undefined;
          if (!hash) throw Error("Missing local transaction hash");
          await client.mine({ blocks: 1 });
          const receipt = await client.waitForTransactionReceipt({ hash, timeout: 30_000 });
          expect(receipt.status).toBe("success");
          const events = parseEventLogs({
            abi: morphoBlueAbi,
            eventName: "Liquidate",
            logs: receipt.logs.filter((e) => e.address.toLowerCase() === MORPHO.toLowerCase()),
            strict: true,
          });
          expect(events).toHaveLength(1);
          const event = events[0]!;
          expect(event.args.id).toBe(market.id);
          expect(event.args.borrower.toLowerCase()).toBe(borrower.address.toLowerCase());
          expect(event.args.caller.toLowerCase()).toBe(encoder.address.toLowerCase());
          expect(event.args.repaidAssets).toBeGreaterThan(0n);
          expect(Number(formatUnits(event.args.repaidAssets, 6))).toBeLessThanOrEqual(market.cap);
          const after = await client.readContract({
            address: MORPHO,
            abi: morphoBlueAbi,
            functionName: "position",
            args: [market.id, borrower.address],
          });
          const treasuryAfter = await client.balanceOf({ erc20: USDC_BASE });
          expect(after[1]).toBeLessThan(before[1]);
          expect(after[2]).toBeLessThan(before[2]);
          expect(treasuryAfter).toBeGreaterThan(treasury);
          expect(await client.balanceOf({ erc20: USDC_BASE, owner: encoder.address })).toBe(0n);
          console.log(
            "RELEASE_FORK_SETTLEMENT",
            JSON.stringify({
              market: market.name,
              marketId: market.id,
              forkBlock,
              artificialPosition: true,
              historicalReplay: false,
              blockTag,
              localClockAlignedForPending: blockTag === "pending",
              publicBroadcast: false,
              leaseMs: 15000,
              elapsedMs,
              warmupMs,
              hash,
              receiptStatus: receipt.status,
              repaidUsdc: formatUnits(event.args.repaidAssets, 6),
              treasuryIncreaseUsdc: formatUnits(treasuryAfter - treasury, 6),
              sampledBaseFee: sampledBaseFee.toString(),
              sampledTip: sampledTip.toString(),
              prices: { usdc: 1, weth: wethUsd, collateral: collateralUsd },
              finalSimulation: lines.find((line) => line.includes("[教学][模拟]")),
            }),
          );
        } finally {
          stop();
        }
      },
      180_000,
    );
  }
});
