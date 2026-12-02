import { MARKETS_FETCHING_COOLDOWN_PERIOD } from "@morpho-blue-liquidation-bot/config";
import { MorphoApiDataProvider } from "@morpho-blue-liquidation-bot/data-providers";
import {
  Erc20Wrapper,
  Erc4626,
  UniswapV3Venue,
} from "@morpho-blue-liquidation-bot/liquidity-venues";
import type { Pricer } from "@morpho-blue-liquidation-bot/pricers";
import { blueOracleAbi } from "@morpho-org/blue-sdk-viem";
import type { AnvilTestClient } from "@morpho-org/test";
import nock from "nock";
import { createPublicClient, erc20Abi, http, parseUnits, type Address } from "viem";
import { readContract } from "viem/actions";
import { base } from "viem/chains";
import { afterEach, beforeAll, beforeEach, describe, expect, vi } from "vitest";

import { morphoBlueAbi } from "../../../src/abis/morpho/morphoBlue.js";
import { LiquidationBot } from "../../../src/bot.js";
import { MarketsFetchingCooldownMechanism } from "../../../src/utils/cooldownMechanisms.js";
import { MORPHO, USDC_BASE, borrower } from "../../constants.js";
import { setupPosition } from "../../helpers.js";
import { baseEncoderTest, baseForkParameters } from "../../setup.js";

/**
 * Production Base configuration, exercised end to end against a Base fork.
 *
 * The mainnet execution suite validates the generic machinery, but it runs a
 * chain and a venue set the bot never uses in production, and it has to bypass
 * the Base-only delivery path with a test adapter. This spec instead uses the
 * real cbBTC/USDC market, the real Base venue order, and `liveTrading: true`,
 * so the bot signs and broadcasts through its own delivery path exactly as it
 * would on mainnet Base.
 */
const CBBTC = "0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf" as Address;
const WETH_BASE = "0x4200000000000000000000000000000000000006" as Address;
const cbbtcUSDC = "0x9103c3b4e834476c9a62ea009ba2c884ee42e94e6e314a26f04d312434191836";

/** Fixed USD prices keep the hot path off the network; pricing is unit-tested separately. */
const fixedPricer: Pricer = {
  price: (_client, asset) => {
    const table: Record<string, number> = {
      [USDC_BASE.toLowerCase()]: 1,
      [WETH_BASE.toLowerCase()]: 2_500,
      [CBBTC.toLowerCase()]: 100_000,
    };
    return table[asset.toLowerCase()];
  },
};

describe("Base production path", () => {
  beforeAll(async () => {
    if (baseForkParameters.forkBlockNumber === undefined) {
      const upstream = createPublicClient({
        chain: base,
        transport: http(baseForkParameters.forkUrl, { retryCount: 0, timeout: 15_000 }),
      });
      baseForkParameters.forkBlockNumber = Number(await upstream.getBlockNumber());
    }
    expect(Number.isSafeInteger(baseForkParameters.forkBlockNumber)).toBe(true);
    expect(baseForkParameters.forkBlockNumber).toBeGreaterThan(0);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    nock.cleanAll();
  });
  beforeEach(() => {
    nock.cleanAll();
  });

  baseEncoderTest.sequential(
    "liquidates a real cbBTC/USDC position through the Base venue set and broadcasts itself",
    async ({ encoder }) => {
      const { client } = encoder;

      // An unavailable fork must fail this acceptance test, not appear green
      // without ever executing a liquidation or observing settlement.
      const raw = await readContract(client, {
        address: MORPHO,
        abi: morphoBlueAbi,
        functionName: "idToMarketParams",
        args: [cbbtcUSDC],
      });
      const marketParams = {
        loanToken: raw[0],
        collateralToken: raw[1],
        oracle: raw[2],
        irm: raw[3],
        lltv: raw[4],
      };
      expect(marketParams.collateralToken).toBe(CBBTC);
      expect(marketParams.loanToken).toBe(USDC_BASE);

      // Size from the fork oracle: HF starts at 1.90 and becomes 0.95 when
      // setupPosition halves collateral. A fixed 0.05 cbBTC fixture can remain
      // healthy after that mutation when BTC appreciates.
      const price = await readContract(client, {
        address: marketParams.oracle,
        abi: blueOracleAbi,
        functionName: "price",
      });
      expect(price).toBeGreaterThan(0n);
      const borrowAmount = parseUnits("2000", 6);
      const denominator = price * marketParams.lltv * 10n;
      const collateralAmount = (borrowAmount * 10n ** 54n * 19n + denominator - 1n) / denominator;
      // viem types an OP-stack chain's blocks with an extra `deposit` tx variant,
      // so a Base-parameterised client is not assignable to the helper's default
      // `AnvilTestClient`. The runtime shape is identical; this is variance only.
      await setupPosition(
        client as unknown as AnvilTestClient,
        marketParams,
        collateralAmount,
        borrowAmount,
        base.id,
      );

      const positionBefore = await readContract(client, {
        address: MORPHO,
        abi: morphoBlueAbi,
        functionName: "position",
        args: [cbbtcUSDC, borrower.address],
      });
      const treasuryBefore = await readContract(client, {
        address: USDC_BASE,
        abi: erc20Abi,
        functionName: "balanceOf",
        args: [client.account.address],
      });

      const bot = new LiquidationBot({
        logTag: "base test",
        chainId: base.id,
        client,
        wNative: WETH_BASE,
        vaultWhitelist: [],
        additionalMarketsWhitelist: [cbbtcUSDC],
        executorAddress: encoder.address,
        treasuryAddress: client.account.address,
        dataProvider: new MorphoApiDataProvider(),
        // Exactly the production Base venue order.
        liquidityVenues: [new Erc20Wrapper(), new Erc4626(), new UniswapV3Venue()],
        pricers: [fixedPricer],
        safety: {
          // Broadcasts only to this disposable Anvil fork.
          liveTrading: true,
          maxRepayUsd: 1_000_000,
          minNetProfitUsd: 0,
          maxGasUsd: 1_000_000,
          allowedAssets: [CBBTC, USDC_BASE],
        },
        marketsFetchingCooldownMechanism: new MarketsFetchingCooldownMechanism(
          MARKETS_FETCHING_COOLDOWN_PERIOD,
        ),
      });

      const log = vi.spyOn(console, "log");

      await bot.run();

      const lines = log.mock.calls.map((call) => String(call[0]));
      const find = (marker: string) => lines.find((line) => line.includes(marker));

      // Everything below is the bot's own responsibility and must hold on every run.
      expect(find("[教学][发现]"), "should have found the position").toBeDefined();
      expect(find("via UniswapV3Venue"), "should route through the production venue").toBeDefined();

      // The pending simulation must have produced a genuinely profitable plan.
      const simulated = find("[教学][模拟]");
      expect(simulated, "should have simulated the liquidation").toBeDefined();
      const net = Number(/net=\$(-?[\d.]+)/.exec(simulated!)?.[1]);
      expect(net).toBeGreaterThan(0);

      // ...and it must have been signed and accepted through the Base delivery
      // path (fee quote -> nonce -> sign -> sendRawTransaction), not a test shim.
      expect(find("[Flashblocks][竞价]"), "should have priced an EIP-1559 bid").toBeDefined();
      expect(find("[教学][LIVE]"), "should have broadcast the transaction").toBeDefined();

      // Submission ACK alone is not settlement. Mining/read failures must fail
      // acceptance; never return success without the balance/debt assertions.
      await client.mine({ blocks: 1 });

      const positionAfter = await readContract(client, {
        address: MORPHO,
        abi: morphoBlueAbi,
        functionName: "position",
        args: [cbbtcUSDC, borrower.address],
      });
      const treasuryAfter = await readContract(client, {
        address: USDC_BASE,
        abi: erc20Abi,
        functionName: "balanceOf",
        args: [client.account.address],
      });

      expect(treasuryAfter).toBeGreaterThan(treasuryBefore);
      expect(positionAfter[1]).toBeLessThan(positionBefore[1]);
      expect(positionAfter[2]).toBeLessThan(positionBefore[2]);
      const executorLoan = await readContract(client, {
        address: USDC_BASE,
        abi: erc20Abi,
        functionName: "balanceOf",
        args: [encoder.address],
      });
      expect(executorLoan).toBe(0n);
    },
  );
});
