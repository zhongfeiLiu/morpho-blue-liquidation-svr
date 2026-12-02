import {
  FEE_TIERS,
  DEFAULT_FACTORY_ADDRESS,
  specificFactoryAddresses,
  USD_REFERENCE,
} from "@morpho-blue-liquidation-bot/config";
import {
  type Account,
  type Address,
  type Chain,
  type Client,
  type Transport,
  erc20Abi,
  formatUnits,
  fromHex,
  getAddress,
  zeroAddress,
} from "viem";
import { readContract } from "viem/actions";

import { uniswapV3FactoryAbi, uniswapV3PoolAbi } from "../abis/uniswapV3";
import type { Pricer } from "../pricer";

const Q96 = 2n ** 96n;
const PRICE_PRECISION_DECIMALS = 18;
const PRICE_PRECISION = 10n ** BigInt(PRICE_PRECISION_DECIMALS);
const MAX_TOKEN_DECIMALS = 36;

export function sqrtPriceX96ToPrice(
  sqrtPriceX96: bigint,
  token0Decimals: number,
  token1Decimals: number,
  invert = false,
) {
  if (
    sqrtPriceX96 <= 0n ||
    !Number.isInteger(token0Decimals) ||
    token0Decimals < 0 ||
    token0Decimals > MAX_TOKEN_DECIMALS ||
    !Number.isInteger(token1Decimals) ||
    token1Decimals < 0 ||
    token1Decimals > MAX_TOKEN_DECIMALS
  ) {
    return undefined;
  }

  // Squaring before division preserves sub-unit pool prices that bigint division would truncate.
  const numerator = sqrtPriceX96 * sqrtPriceX96 * 10n ** BigInt(token0Decimals) * PRICE_PRECISION;
  const denominator = Q96 * Q96 * 10n ** BigInt(token1Decimals);
  const token1PerToken0 = Number(formatUnits(numerator / denominator, PRICE_PRECISION_DECIMALS));
  const price = invert ? 1 / token1PerToken0 : token1PerToken0;

  return Number.isFinite(price) && price > 0 ? price : undefined;
}

export class UniswapV3Pricer implements Pricer {
  private pools: Record<Address, Record<Address, Address[]>> = {};
  private decimals: Record<Address, number> = {};

  async price(client: Client<Transport, Chain, Account>, asset: Address) {
    const usdReference = USD_REFERENCE[client.chain.id];

    if (usdReference === undefined) return;

    const normalizedAsset = getAddress(asset);
    const normalizedUsdReference = getAddress(usdReference);

    /// TODO: allow multiple USD references

    if (normalizedAsset === normalizedUsdReference) return 1;

    const pools =
      this.getCachedPools(normalizedAsset, normalizedUsdReference) ??
      (await this.fetchPools(client, normalizedUsdReference, normalizedAsset));

    if (pools.length === 0) {
      return;
    }

    try {
      const liquidities = await Promise.all(
        pools.map(async (pool) => {
          return {
            pool,
            amount: await readContract(client, {
              address: pool,
              abi: uniswapV3PoolAbi,
              functionName: "liquidity",
            }),
          };
        }),
      );

      const biggestPool = liquidities.reduce(
        (max, liquidity) => (max !== null && liquidity.amount > max.amount ? liquidity : max),
        liquidities[0] ?? null,
      )?.pool;

      if (!biggestPool) {
        throw new Error("No Uniswap pool found");
      }

      const token0 =
        fromHex(normalizedAsset, "bigint") < fromHex(normalizedUsdReference, "bigint")
          ? normalizedAsset
          : normalizedUsdReference;
      const token1 = token0 === normalizedAsset ? normalizedUsdReference : normalizedAsset;

      const [slot0, token0Decimals, token1Decimals] = await Promise.all([
        readContract(client, {
          address: biggestPool,
          abi: uniswapV3PoolAbi,
          functionName: "slot0",
        }),
        this.getDecimals(client, token0),
        this.getDecimals(client, token1),
      ]);

      const sqrtPriceX96 = slot0[0];
      return sqrtPriceX96ToPrice(
        sqrtPriceX96,
        token0Decimals,
        token1Decimals,
        token0 !== normalizedAsset,
      );
    } catch (error) {
      console.log(`Error pricing ${asset} on UniswapV3`);
      console.error(error);
      return;
    }
  }

  private getCachedPools(src: Address, dst: Address) {
    const normalizedSrc = getAddress(src);
    const normalizedDst = getAddress(dst);

    if (this.pools[normalizedSrc]?.[normalizedDst] !== undefined)
      return this.pools[normalizedSrc][normalizedDst];
    if (this.pools[normalizedDst]?.[normalizedSrc] !== undefined)
      return this.pools[normalizedDst][normalizedSrc];
    return undefined;
  }

  private async fetchPools(client: Client<Transport, Chain, Account>, src: Address, dst: Address) {
    const factoryAddress = specificFactoryAddresses[client.chain.id] ?? DEFAULT_FACTORY_ADDRESS;
    const normalizedSrc = getAddress(src);
    const normalizedDst = getAddress(dst);

    try {
      const newPools = (
        await Promise.all(
          FEE_TIERS.map(async (fee) =>
            readContract(client, {
              address: factoryAddress,
              abi: uniswapV3FactoryAbi,
              functionName: "getPool",
              args: [normalizedSrc, normalizedDst, fee],
            }),
          ),
        )
      ).filter((pool) => pool !== zeroAddress);

      if (this.pools[normalizedSrc]?.[normalizedDst] === undefined) {
        this.pools[normalizedSrc] = {
          ...this.pools[normalizedSrc],
          [normalizedDst]: newPools,
        };
      }

      return newPools;
    } catch (error) {
      console.log(
        `Error fetching UniswapV3 pools for src: ${src} and dst: ${dst}. Check if the factory address is correct.`,
      );
      console.error(error);
      return [];
    }
  }

  private async getDecimals(client: Client<Transport, Chain, Account>, asset: Address) {
    const normalizedAsset = getAddress(asset);

    if (this.decimals[normalizedAsset] !== undefined) return this.decimals[normalizedAsset];
    const decimals = await readContract(client, {
      address: normalizedAsset,
      abi: erc20Abi,
      functionName: "decimals",
    });
    this.decimals[normalizedAsset] = decimals;
    return decimals;
  }
}
