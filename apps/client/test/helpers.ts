import type {
  DataProvider,
  LiquidatablePositionsResult,
} from "@morpho-blue-liquidation-bot/data-providers";
import { OneInch } from "@morpho-blue-liquidation-bot/liquidity-venues";
import {
  type AccrualPosition,
  type IMarketParams,
  MarketUtils,
  type PreLiquidationPosition,
} from "@morpho-org/blue-sdk";
import type { AnvilTestClient } from "@morpho-org/test";
import { ExecutorEncoder, executorAbi } from "executooor-viem";
import nock from "nock";
import {
  type Account,
  type Address,
  type BlockTag,
  type Chain,
  type Client,
  encodePacked,
  fromHex,
  type Hex,
  keccak256,
  maxUint128,
  maxUint256,
  toHex,
  type Transport,
} from "viem";
import { getStorageAt, readContract } from "viem/actions";
import { vi } from "vitest";

import { morphoBlueAbi } from "../src/abis/morpho/morphoBlue";
import type { LiquidationBot } from "../src/bot";
import type { LiquidationEncoder } from "../src/utils/LiquidationEncoder";

import { BORROW_SHARES_AND_COLLATERAL_OFFSET, borrower, MORPHO, POSITION_SLOT } from "./constants";

/// Mock data provider

export class MockDataProvider implements DataProvider {
  private liquidatablePositions: AccrualPosition[] = [];
  private preLiquidatablePositions: PreLiquidationPosition[] = [];

  setLiquidatablePositions(positions: AccrualPosition[]) {
    this.liquidatablePositions = positions;
  }

  setPreLiquidatablePositions(positions: PreLiquidationPosition[]) {
    this.preLiquidatablePositions = positions;
  }

  async fetchMarkets(
    _client: Client<Transport, Chain, Account>,
    _vaults: Address[],
  ): Promise<Hex[]> {
    return [];
  }

  async fetchLiquidatablePositions(
    _client: Client<Transport, Chain, Account>,
    _marketIds: Hex[],
  ): Promise<LiquidatablePositionsResult> {
    return {
      liquidatablePositions: this.liquidatablePositions,
      preLiquidatablePositions: this.preLiquidatablePositions,
    };
  }
}

/// test liquidity Venues

export class OneInchTest extends OneInch {
  private readonly supportedNetworks: number[];

  constructor(supportedNetworks: number[]) {
    super();
    this.supportedNetworks = supportedNetworks;
  }

  supportsRoute(encoder: ExecutorEncoder, _src: Address, _dst: Address) {
    return this.supportedNetworks.includes(encoder.client.chain.id);
  }
}

interface ForkProfitMetrics {
  grossProfitUsd: number;
  estimatedGasUsd: number;
  netProfitUsd: number;
}

type ForkTxOutcome =
  | { kind: "skipped"; reason: string; metrics?: ForkProfitMetrics }
  | { kind: "dry-run"; metrics: ForkProfitMetrics }
  | { kind: "submitted"; metrics: ForkProfitMetrics; transactionId: Hex };

type ForkLiquidationCallsBuilder = (
  seizedAssets: bigint,
  minGrossProfitAssets: bigint,
) => Promise<Hex[] | undefined>;

type ForkHandleTx = (
  encoder: LiquidationEncoder<AnvilTestClient>,
  calls: Hex[],
  marketParams: IMarketParams,
  blockTag?: BlockTag,
  rebuildCalls?: ForkLiquidationCallsBuilder,
  initialSeizedAssets?: bigint,
  initialProfitFloorAssets?: bigint,
) => Promise<ForkTxOutcome>;

/**
 * Mainnet broadcasting is deliberately disabled by the Base-only production
 * delivery path. Historical mainnet forks still need to execute the exact calls
 * that passed production simulation and dynamic-floor convergence, so deliver
 * only a successful dry-run directly to the disposable Anvil executor.
 */
export function enableMainnetForkExecution(bot: LiquidationBot) {
  const internals = bot as unknown as {
    safety: { liveTrading: boolean };
    handleTx: ForkHandleTx;
  };
  const handleTx = internals.handleTx.bind(bot);

  internals.handleTx = async (
    encoder,
    calls,
    marketParams,
    blockTag,
    rebuildCalls,
    initialSeizedAssets,
    initialProfitFloorAssets,
  ) => {
    let finalCalls = calls;
    const captureRebuild: ForkLiquidationCallsBuilder | undefined = rebuildCalls
      ? async (seizedAssets, minGrossProfitAssets) => {
          const rebuilt = await rebuildCalls(seizedAssets, minGrossProfitAssets);
          if (rebuilt !== undefined && rebuilt.length > 0) finalCalls = rebuilt;
          return rebuilt;
        }
      : undefined;

    const liveTrading = internals.safety.liveTrading;
    let outcome: ForkTxOutcome;
    try {
      internals.safety.liveTrading = false;
      outcome = await handleTx(
        encoder,
        calls,
        marketParams,
        blockTag,
        captureRebuild,
        initialSeizedAssets,
        initialProfitFloorAssets,
      );
    } finally {
      internals.safety.liveTrading = liveTrading;
    }

    if (!liveTrading || outcome.kind !== "dry-run") return outcome;

    const transactionId = await encoder.client.writeContract({
      account: encoder.client.account,
      address: encoder.address,
      abi: executorAbi,
      functionName: "exec_606BaXt",
      args: [finalCalls],
    });
    const receipt = await encoder.client.waitForTransactionReceipt({ hash: transactionId });
    if (receipt.status !== "success") {
      throw new Error(`mainnet fork executor transaction ${transactionId} reverted`);
    }

    return { kind: "submitted", metrics: outcome.metrics, transactionId };
  };

  return bot;
}

export async function setupPosition(
  client: AnvilTestClient,
  marketParams: {
    loanToken: Address;
    collateralToken: Address;
    oracle: Address;
    irm: Address;
    lltv: bigint;
  },
  collateralAmount: bigint,
  borrowAmount: bigint,
  chainId = 1,
) {
  const marketId = MarketUtils.getMarketId(marketParams);

  await client.deal({
    erc20: marketParams.collateralToken,
    account: borrower.address,
    amount: collateralAmount,
  });

  await client.approve({
    account: borrower,
    address: marketParams.collateralToken,
    args: [MORPHO, maxUint256],
  });

  await client.writeContract({
    account: borrower,
    address: MORPHO,
    abi: morphoBlueAbi,
    functionName: "supplyCollateral",
    args: [marketParams, collateralAmount, borrower.address, "0x"],
  });

  await client.writeContract({
    account: borrower,
    address: MORPHO,
    abi: morphoBlueAbi,
    functionName: "borrow",
    args: [marketParams, borrowAmount, 0n, borrower.address, borrower.address],
  });

  await overwriteCollateral(client, marketId, borrower.address, collateralAmount / 2n);

  const position = await readContract(client, {
    address: MORPHO,
    abi: morphoBlueAbi,
    functionName: "position",
    args: [marketId, borrower.address],
  });

  nock("https://api.morpho.org")
    .post("/graphql", (body) => {
      // Match the getLiquidatablePositions query
      return (
        body.query?.includes("getLiquidatablePositions") &&
        body.variables?.chainId === chainId &&
        (body.variables?.marketIds === undefined ||
          body.variables?.marketIds?.includes(marketId) ||
          body.variables?.marketIds?.length === 0)
      );
    })
    .reply(200, {
      data: {
        marketPositions: {
          __typename: "PaginatedMarketPositions",
          pageInfo: {
            __typename: "PageInfo",
            count: 1,
            countTotal: 1,
            limit: 100,
            skip: 0,
          },
          items: [
            {
              __typename: "MarketPosition",
              healthFactor: 0.5, // Less than 1 to indicate liquidatable
              user: {
                __typename: "User",
                address: borrower.address,
              },
              market: {
                __typename: "Market",
                uniqueKey: marketId,
                oracle: {
                  __typename: "Oracle",
                  address: marketParams.oracle,
                },
              },
              state: {
                __typename: "MarketPositionState",
                borrowShares: position[1].toString(),
                collateral: position[2].toString(),
                supplyShares: position[0].toString(),
              },
            },
          ],
        },
      },
    });
}

const MAINNET_WETH = "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2" as Address;

/**
 * The Morpho API pricer issues one `chains` handshake plus one `assets` query
 * per distinct asset, and matches the response with `item.address === asset`.
 * A fixed number of one-shot interceptors therefore runs out as soon as the bot
 * prices more assets (or re-prices after its own cache expires) than the mock
 * anticipated — after which the pricer silently reaches the real network,
 * times out, and the liquidation is skipped as "profit or gas USD price is
 * unavailable". Serve every request from one persistent interceptor instead,
 * echoing back the exact address string that was requested so the pricer's
 * case-sensitive match always succeeds.
 */
export function mockMorphoApiPrices(pricesByAddress: Record<string, number>) {
  const table = new Map(
    Object.entries(pricesByAddress).map(([address, price]) => [address.toLowerCase(), price]),
  );

  const queryOf = (body: unknown) =>
    typeof body === "string" ? body : ((body as { query?: string } | null)?.query ?? "");

  nock("https://blue-api.morpho.org")
    .persist()
    // The data provider talks to the same host and path, so claim only the
    // pricer's two query shapes and let every other request fall through to
    // whichever interceptor the test registered for it.
    .post("/graphql", (body: unknown) => {
      const query = queryOf(body);
      return query.includes("chains") || query.includes("assets(");
    })
    .reply(200, (_uri: string, body: unknown) => {
      const query = queryOf(body);
      if (query.includes("chains")) return { data: { chains: [{ id: 1 }] } };

      // Only echo assets the caller actually priced, so a missing entry surfaces
      // as an unavailable price rather than being masked by a placeholder.
      const items = [...query.matchAll(/0x[a-fA-F0-9]{40}/g)]
        .map((match) => match[0] as Address)
        .filter((address) => table.has(address.toLowerCase()))
        .map((address) => ({ address, priceUsd: table.get(address.toLowerCase())! }));

      return { data: { assets: { items } } };
    });
}

export function mockEtherPrice(
  etherPrice: number,
  marketParams: {
    loanToken: Address;
    collateralToken: Address;
    oracle: Address;
    irm: Address;
    lltv: bigint;
  },
) {
  mockMorphoApiPrices({
    [MAINNET_WETH]: etherPrice,
    [marketParams.loanToken]: 1,
    [marketParams.collateralToken]: 1,
  });
}

async function overwriteCollateral(
  client: AnvilTestClient,
  marketId: Hex,
  user: Address,
  amount: bigint,
) {
  const slot = borrowSharesAndCollateralSlot(user, marketId);

  const value = await getStorageAt(client, {
    address: MORPHO,
    slot,
  });

  await client.setStorageAt({
    address: MORPHO,
    index: slot,

    value: modifyCollateralSlot(value!, amount),
  });
}

function borrowSharesAndCollateralSlot(user: Address, marketId: Hex) {
  return padToBytes32(
    toHex(
      fromHex(
        keccak256(
          encodePacked(
            ["bytes32", "bytes32"],
            [
              padToBytes32(user),
              keccak256(encodePacked(["bytes32", "uint256"], [marketId, POSITION_SLOT])),
            ],
          ),
        ),
        "bigint",
      ) + BORROW_SHARES_AND_COLLATERAL_OFFSET,
    ),
  );
}

function padToBytes32(hex: `0x${string}`, bytes = 32): Hex {
  const withoutPrefix = hex.slice(2);
  const padded = withoutPrefix.padStart(2 * bytes, "0");
  return `0x${padded}`;
}

function modifyCollateralSlot(value: Hex, amount: bigint) {
  if (amount > maxUint128) throw new Error("Amount is too large");

  const collateralBytes = padToBytes32(toHex(amount), 16);
  const slotBytes = value.slice(34);

  return `${collateralBytes}${slotBytes}` as Hex;
}

export const syncTimestamp = async (client: AnvilTestClient, timestamp?: bigint) => {
  timestamp ??= (await client.timestamp()) + 60n;

  // Use fake timers to mock Date.now() which Time.timestamp() likely uses
  vi.useFakeTimers({
    now: Number(timestamp) * 1000,
    toFake: ["Date"], // Avoid faking setTimeout, used to delay retries.
  });

  // Also set system time to ensure Time.timestamp() uses the mocked time
  vi.setSystemTime(Number(timestamp) * 1000);

  await client.setNextBlockTimestamp({ timestamp });

  return timestamp;
};
