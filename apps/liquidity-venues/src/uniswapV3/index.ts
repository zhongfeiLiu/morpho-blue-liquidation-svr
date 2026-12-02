import {
  BASE_CHAIN_ID,
  chainConfigs,
  DEFAULT_FACTORY_ADDRESS,
  FEE_TIERS,
  MAX_SQRT_RATIO,
  MIN_SQRT_RATIO,
  specificFactoryAddresses,
  uniswapV3QuoterV2Addresses,
  uniswapV3SwapRouter02Addresses,
} from "@morpho-blue-liquidation-bot/config";
import { executorAbi, type ExecutorEncoder } from "executooor-viem";
import {
  type Address,
  decodeFunctionResult,
  encodeAbiParameters,
  encodeFunctionData,
  erc20Abi,
  fromHex,
  type Hex,
  multicall3Abi,
  zeroAddress,
} from "viem";
import { readContract, simulateBlocks } from "viem/actions";

import {
  uniswapV3FactoryAbi,
  uniswapV3PoolAbi,
  uniswapV3QuoterV2Abi,
  uniswapV3SwapRouter02Abi,
} from "../abis/uniswapV3";
import type { LiquidityVenue } from "../liquidityVenue";
import type { ToConvert } from "../types";

// These loose quote floors are disaster guardrails against broken pools,
// quotes, or route encoding. The trailing atomic profit floor, not these
// values, is the economic constraint that guarantees a successful liquidation
// remains profitable.
const MULTIHOP_MIN_QUOTE_BPS = 9_000n;
const DIRECT_MIN_QUOTE_BPS = 9_000n;
const BPS = 10_000n;
const WRAPPED_ROUTE_MIN_ADVANTAGE_BPS = 1n;
// A single empty/thin route can burn an aggregate3 batch's entire gas budget.
// Base isolates each quote; the current four fee tiers produce at most 20 calls.
const BASE_QUOTE_GAS_LIMIT = 1_000_000n;

export interface UniswapV3PoolDescriptor {
  pool: Address;
  fee: number;
}

export interface DirectRouteQuote extends UniswapV3PoolDescriptor {
  kind: "direct";
  amountOut: bigint;
}

type DirectRouteCandidate = Omit<DirectRouteQuote, "amountOut">;

export interface WrappedNativeRouteCandidate {
  kind: "wrapped-native";
  pools: readonly [Address, Address];
  fees: readonly [number, number];
  intermediate: Address;
  path: Hex;
}

export type WrappedNativeRouteQuote = WrappedNativeRouteCandidate & { amountOut: bigint };
export type UniswapV3RouteQuote = DirectRouteQuote | WrappedNativeRouteQuote;
type UniswapV3RouteCandidate = DirectRouteCandidate | WrappedNativeRouteCandidate;

export function selectBestPoolQuote<T extends { amountOut: bigint }>(quotes: readonly T[]) {
  return quotes.reduce<T | undefined>(
    (best, quote) => (!best || quote.amountOut > best.amountOut ? quote : best),
    undefined,
  );
}

/**
 * A router hop costs more gas than a raw direct pool swap. Prefer it only when
 * its quoted output beats the best direct pool by at least one basis point.
 */
export function selectPreferredRouteQuote(
  quotes: readonly UniswapV3RouteQuote[],
): UniswapV3RouteQuote | undefined {
  const bestDirect = selectBestPoolQuote(quotes.filter((quote) => quote.kind === "direct"));
  const bestWrapped = selectBestPoolQuote(
    quotes.filter((quote) => quote.kind === "wrapped-native"),
  );

  if (!bestWrapped) return bestDirect;
  if (!bestDirect) return bestWrapped;
  return bestWrapped.amountOut * BPS >=
    bestDirect.amountOut * (BPS + WRAPPED_ROUTE_MIN_ADVANTAGE_BPS)
    ? bestWrapped
    : bestDirect;
}

/** Encodes the canonical token(20)-fee(3)-token path consumed by V3 periphery. */
export function encodeUniswapV3Path(tokens: readonly Address[], fees: readonly number[]): Hex {
  if (tokens.length !== fees.length + 1 || fees.length === 0) {
    throw new Error("A Uniswap V3 path needs exactly one more token than fee tiers");
  }

  let encoded = tokens[0]!.slice(2);
  for (let index = 0; index < fees.length; index++) {
    const fee = fees[index]!;
    if (!Number.isSafeInteger(fee) || fee < 0 || fee > 0xffffff) {
      throw new Error(`Invalid Uniswap V3 fee tier: ${fee}`);
    }
    encoded += fee.toString(16).padStart(6, "0");
    encoded += tokens[index + 1]!.slice(2);
  }
  return `0x${encoded}`;
}

export function buildWrappedNativeRouteCandidates(
  src: Address,
  intermediate: Address,
  dst: Address,
  firstLegPools: readonly UniswapV3PoolDescriptor[],
  secondLegPools: readonly UniswapV3PoolDescriptor[],
): WrappedNativeRouteCandidate[] {
  return firstLegPools.flatMap((first) =>
    secondLegPools.map((second) => ({
      kind: "wrapped-native" as const,
      pools: [first.pool, second.pool] as const,
      fees: [first.fee, second.fee] as const,
      intermediate,
      path: encodeUniswapV3Path([src, intermediate, dst], [first.fee, second.fee]),
    })),
  );
}

export function encodeSwapRouter02ExactInput(params: {
  path: Hex;
  recipient: Address;
  amountIn: bigint;
  amountOutMinimum: bigint;
}) {
  return encodeFunctionData({
    abi: uniswapV3SwapRouter02Abi,
    functionName: "exactInput",
    args: [params],
  });
}

export class UniswapV3Venue implements LiquidityVenue {
  private pools: Record<Address, Record<Address, Address[]>> = {};
  private poolFees = new Map<string, number>();
  private poolFetches = new Map<string, Promise<Address[]>>();
  // Coalesce only work that is still running on the same pending client. A
  // completed quote is never reused: even a 200 ms TTL spans a Flashblock.
  private selectedRoutes = new Map<
    ExecutorEncoder["client"],
    Map<string, Promise<UniswapV3RouteQuote | undefined>>
  >();

  async supportsRoute(encoder: ExecutorEncoder, src: Address, dst: Address) {
    if (this.sameAddress(src, dst)) return false;

    const directPromise = this.getOrFetchPools(encoder, src, dst);
    const intermediate = this.wrappedNative(encoder);
    const canUseWrappedRoute =
      intermediate !== undefined &&
      !this.sameAddress(src, intermediate) &&
      !this.sameAddress(dst, intermediate) &&
      uniswapV3QuoterV2Addresses[encoder.client.chain.id] !== undefined &&
      uniswapV3SwapRouter02Addresses[encoder.client.chain.id] !== undefined;

    if (!canUseWrappedRoute || intermediate === undefined) {
      return (await directPromise).length > 0;
    }

    // Discover both alternatives even when a direct pool exists. convert() then
    // compares amount-aware quotes rather than structurally preferring direct.
    const [directPools, firstLegPools, secondLegPools] = await Promise.all([
      directPromise,
      this.getOrFetchPools(encoder, src, intermediate),
      this.getOrFetchPools(encoder, intermediate, dst),
    ]);
    return directPools.length > 0 || (firstLegPools.length > 0 && secondLegPools.length > 0);
  }

  async convert(encoder: ExecutorEncoder, toConvert: ToConvert) {
    const { src, dst, srcAmount } = toConvert;
    const directPools = this.getCachedPools(src, dst);
    const intermediate = this.wrappedNative(encoder);
    const firstLegPools = intermediate ? this.getCachedPools(src, intermediate) : undefined;
    const secondLegPools = intermediate ? this.getCachedPools(intermediate, dst) : undefined;

    if (
      directPools === undefined &&
      (firstLegPools === undefined || secondLegPools === undefined)
    ) {
      return toConvert;
    }

    try {
      const route = await this.selectRoute(
        encoder,
        src,
        dst,
        srcAmount,
        directPools ?? [],
        intermediate,
        firstLegPools ?? [],
        secondLegPools ?? [],
      );

      if (!route) {
        throw new Error("(UniswapV3) No executable Uniswap route found");
      }

      if (route.kind === "direct") {
        const router = uniswapV3SwapRouter02Addresses[encoder.client.chain.id];
        if (route.amountOut > 0n && router) {
          this.encodeDirectRouterSwap(encoder, src, dst, srcAmount, route, router);
        } else {
          this.encodeDirectPoolSwap(encoder, src, dst, srcAmount, route.pool);
        }
      } else {
        this.encodeWrappedNativeSwap(encoder, src, srcAmount, route);
      }

      /// assumed to be the last liquidity venue
      return {
        src: dst,
        dst,
        srcAmount: 0n,
      };
    } catch (error) {
      throw new Error(
        `(UniswapV3) Error swapping: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private encodeDirectPoolSwap(
    encoder: ExecutorEncoder,
    src: Address,
    dst: Address,
    srcAmount: bigint,
    pool: Address,
  ) {
    const zeroForOne = fromHex(src, "bigint") < fromHex(dst, "bigint");
    const encodedContext =
      `0x${0n.toString(16).padStart(24, "0") + zeroAddress.substring(2)}` as const;
    const callbacks = [
      encodeFunctionData({
        abi: executorAbi,
        functionName: "call_g0oyU7o",
        args: [
          src,
          0n,
          encodedContext,
          encodeFunctionData({
            abi: erc20Abi,
            functionName: "transfer",
            args: [pool, srcAmount],
          }),
        ],
      }),
    ];

    encoder.pushCall(
      pool,
      0n,
      encodeFunctionData({
        abi: uniswapV3PoolAbi,
        functionName: "swap",
        args: [
          encoder.address,
          zeroForOne,
          srcAmount,
          zeroForOne ? MIN_SQRT_RATIO + 1n : MAX_SQRT_RATIO - 1n,
          encodeAbiParameters([{ type: "bytes[]" }, { type: "bytes" }], [callbacks, "0x"]),
        ],
      }),
      {
        sender: pool,
        dataIndex: 2n, // uniswapV3SwapCallback(int256,int256,bytes)
      },
    );
  }

  private encodeDirectRouterSwap(
    encoder: ExecutorEncoder,
    src: Address,
    dst: Address,
    srcAmount: bigint,
    route: DirectRouteQuote,
    router: Address,
  ) {
    encoder.erc20Approve(src, router, srcAmount);
    encoder.pushCall(
      router,
      0n,
      encodeSwapRouter02ExactInput({
        path: encodeUniswapV3Path([src, dst], [route.fee]),
        recipient: encoder.address,
        amountIn: srcAmount,
        amountOutMinimum: (route.amountOut * DIRECT_MIN_QUOTE_BPS) / BPS,
      }),
    );
  }

  private encodeWrappedNativeSwap(
    encoder: ExecutorEncoder,
    src: Address,
    srcAmount: bigint,
    route: WrappedNativeRouteQuote,
  ) {
    const router = uniswapV3SwapRouter02Addresses[encoder.client.chain.id];
    if (!router) throw new Error("SwapRouter02 is not configured for this chain");

    // Do not encode a quoted first-hop amount into a second independent pool
    // swap. SwapRouter02's exactInput executes the path atomically and forwards
    // the actual intermediate output internally. The final pending simulation
    // and the caller's atomic profit floor remain the last execution gate.
    encoder.erc20Approve(src, router, srcAmount);
    encoder.pushCall(
      router,
      0n,
      encodeSwapRouter02ExactInput({
        path: route.path,
        recipient: encoder.address,
        amountIn: srcAmount,
        amountOutMinimum: (route.amountOut * MULTIHOP_MIN_QUOTE_BPS) / BPS,
      }),
    );
  }

  private sameAddress(left: Address, right: Address) {
    return left.toLowerCase() === right.toLowerCase();
  }

  private wrappedNative(encoder: ExecutorEncoder) {
    return chainConfigs[encoder.client.chain.id]?.wNative;
  }

  private getCachedPools(src: Address, dst: Address) {
    src = src.toLowerCase() as Address;
    dst = dst.toLowerCase() as Address;
    return this.pools[src]?.[dst] ?? this.pools[dst]?.[src];
  }

  private async getOrFetchPools(encoder: ExecutorEncoder, src: Address, dst: Address) {
    src = src.toLowerCase() as Address;
    dst = dst.toLowerCase() as Address;
    const cached = this.getCachedPools(src, dst);
    if (cached !== undefined) return cached;

    const key = `${encoder.client.chain.id}:${[src, dst].sort().join(":")}`;
    const pending = this.poolFetches.get(key);
    if (pending) return pending;

    // Prewarming and live conversion may discover the same pair concurrently.
    // Share only immutable pool metadata, never a cached pool price or balance.
    const fetch = this.fetchPools(encoder, src, dst);
    this.poolFetches.set(key, fetch);
    try {
      return await fetch;
    } finally {
      this.poolFetches.delete(key);
    }
  }

  private async fetchPools(encoder: ExecutorEncoder, src: Address, dst: Address) {
    const factoryAddress =
      specificFactoryAddresses[encoder.client.chain.id] ?? DEFAULT_FACTORY_ADDRESS;

    try {
      const multicall = encoder.client.chain.contracts?.multicall3?.address;
      let discovered: UniswapV3PoolDescriptor[];
      if (multicall) {
        // One RPC per pair rather than one per fee tier. Factory mappings and
        // pool fees are immutable, so this work can be safely warmed in advance.
        const results = await readContract(encoder.client, {
          address: multicall,
          abi: multicall3Abi,
          functionName: "aggregate3",
          args: [
            FEE_TIERS.map((fee) => ({
              target: factoryAddress,
              allowFailure: false,
              callData: encodeFunctionData({
                abi: uniswapV3FactoryAbi,
                functionName: "getPool",
                args: [src, dst, fee],
              }),
            })),
          ],
        });
        if (results.length !== FEE_TIERS.length) {
          throw new Error("Incomplete pool discovery response");
        }
        discovered = results.map(({ success, returnData }, index) => {
          if (!success) throw new Error("Pool discovery call failed");
          return {
            fee: FEE_TIERS[index]!,
            pool: decodeFunctionResult({
              abi: uniswapV3FactoryAbi,
              functionName: "getPool",
              data: returnData,
            }),
          };
        });
      } else {
        discovered = await Promise.all(
          FEE_TIERS.map(async (fee) => ({
            fee,
            pool: await readContract(encoder.client, {
              address: factoryAddress,
              abi: uniswapV3FactoryAbi,
              functionName: "getPool",
              args: [src, dst, fee],
            }),
          })),
        );
      }
      const newPools = discovered
        .filter(({ pool }) => pool !== zeroAddress)
        .map(({ fee, pool }) => {
          this.poolFees.set(pool.toLowerCase(), fee);
          return pool;
        });

      if (this.pools[src]?.[dst] === undefined) {
        this.pools[src] = { ...this.pools[src], [dst]: newPools };
      }

      return newPools;
    } catch (error) {
      throw new Error(
        `(UniswapV3) Error fetching pools: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private routeKey(src: Address, dst: Address, amount: bigint) {
    return `${src.toLowerCase()}:${dst.toLowerCase()}:${amount}`;
  }

  private descriptors(pools: readonly Address[]): UniswapV3PoolDescriptor[] {
    return pools.flatMap((pool) => {
      const fee = this.poolFees.get(pool.toLowerCase());
      return fee === undefined ? [] : [{ pool, fee }];
    });
  }

  private async selectRoute(
    encoder: ExecutorEncoder,
    src: Address,
    dst: Address,
    amountIn: bigint,
    directPools: Address[],
    intermediate: Address | undefined,
    firstLegPools: Address[],
    secondLegPools: Address[],
  ): Promise<UniswapV3RouteQuote | undefined> {
    const key = this.routeKey(src, dst, amountIn);
    let pendingRoutes = this.selectedRoutes.get(encoder.client);
    const pending = pendingRoutes?.get(key);
    if (pending) return pending;
    if (!pendingRoutes) {
      pendingRoutes = new Map();
      this.selectedRoutes.set(encoder.client, pendingRoutes);
    }
    const selection = this.quoteRoute(
      encoder,
      src,
      dst,
      amountIn,
      directPools,
      intermediate,
      firstLegPools,
      secondLegPools,
    );
    pendingRoutes.set(key, selection);
    try {
      return await selection;
    } finally {
      pendingRoutes.delete(key);
      if (pendingRoutes.size === 0) this.selectedRoutes.delete(encoder.client);
    }
  }

  private async quoteRoute(
    encoder: ExecutorEncoder,
    src: Address,
    dst: Address,
    amountIn: bigint,
    directPools: Address[],
    intermediate: Address | undefined,
    firstLegPools: Address[],
    secondLegPools: Address[],
  ): Promise<UniswapV3RouteQuote | undefined> {
    const directCandidates: DirectRouteCandidate[] = this.descriptors(directPools).map(
      (candidate) => ({ kind: "direct", ...candidate }),
    );
    const wrappedCandidates =
      intermediate &&
      !this.sameAddress(src, intermediate) &&
      !this.sameAddress(dst, intermediate) &&
      uniswapV3SwapRouter02Addresses[encoder.client.chain.id]
        ? buildWrappedNativeRouteCandidates(
            src,
            intermediate,
            dst,
            this.descriptors(firstLegPools),
            this.descriptors(secondLegPools),
          )
        : [];

    const quoter = uniswapV3QuoterV2Addresses[encoder.client.chain.id];
    const multicall = encoder.client.chain.contracts?.multicall3?.address;
    if (quoter) {
      const quoteRequests: {
        candidate: UniswapV3RouteCandidate;
        callData: Hex;
        decode: (returnData: Hex) => bigint;
      }[] = [
        ...directCandidates.map((candidate) => ({
          candidate,
          callData: encodeFunctionData({
            abi: uniswapV3QuoterV2Abi,
            functionName: "quoteExactInputSingle",
            args: [
              {
                tokenIn: src,
                tokenOut: dst,
                amountIn,
                fee: candidate.fee,
                sqrtPriceLimitX96: 0n,
              },
            ],
          }),
          decode: (returnData: Hex) =>
            decodeFunctionResult({
              abi: uniswapV3QuoterV2Abi,
              functionName: "quoteExactInputSingle",
              data: returnData,
            })[0],
        })),
        ...wrappedCandidates.map((candidate) => ({
          candidate,
          callData: encodeFunctionData({
            abi: uniswapV3QuoterV2Abi,
            functionName: "quoteExactInput",
            args: [candidate.path, amountIn],
          }),
          decode: (returnData: Hex) =>
            decodeFunctionResult({
              abi: uniswapV3QuoterV2Abi,
              functionName: "quoteExactInput",
              data: returnData,
            })[0],
        })),
      ];

      let quotes: UniswapV3RouteQuote[] = [];
      let quoteFailure: unknown;
      const gasIsolated = encoder.client.chain.id === BASE_CHAIN_ID;
      if ((gasIsolated || multicall) && quoteRequests.length > 0) {
        try {
          let result: readonly { success: boolean; returnData: Hex }[];
          if (gasIsolated) {
            // Raw calldata keeps decoding isolated too: a malformed successful
            // quote must not prevent other routes from being considered. Do not
            // override block/state: prices must come from this pending snapshot.
            const [block] = await simulateBlocks(encoder.client, {
              blockTag: "pending",
              validation: false,
              blocks: [
                {
                  calls: quoteRequests.map(({ callData }) => ({
                    to: quoter,
                    data: callData,
                    gas: BASE_QUOTE_GAS_LIMIT,
                  })),
                },
              ],
            });
            if (!block || block.calls.length !== quoteRequests.length) {
              throw new Error("Incomplete gas-bounded pending quote response");
            }
            result = block.calls.map((call) => ({
              success: call.status === "success",
              returnData: call.data,
            }));
          } else {
            result = await readContract(encoder.client, {
              address: multicall!,
              abi: multicall3Abi,
              functionName: "aggregate3",
              blockTag: "pending",
              args: [
                quoteRequests.map(({ callData }) => ({
                  target: quoter,
                  allowFailure: true,
                  callData,
                })),
              ],
            });
          }
          quotes = result.flatMap(({ success, returnData }, index) => {
            const request = quoteRequests[index];
            if (!success || !request) return [];
            try {
              const amountOut = request.decode(returnData);
              return amountOut > 0n ? [{ ...request.candidate, amountOut }] : [];
            } catch {
              return [];
            }
          });
        } catch (error) {
          quoteFailure = error;
          // Never send N individual hot-path RPC calls after a batch failure.
          // Base fails closed below instead of moving the unbounded quote's
          // expensive pool traversal into a later raw-swap simulation.
        }
      }

      const selected = selectPreferredRouteQuote(quotes);
      if (selected) {
        return selected;
      }
      if (gasIsolated) {
        throw new Error(
          "No valid gas-bounded pending Base quote" +
            (quoteFailure instanceof Error ? `: ${quoteFailure.message}` : ""),
        );
      }

      console.warn(
        "(UniswapV3) QuoterV2 is configured but no valid quote is available; degrading to an unpriced raw-pool route",
      );
    }

    // Missing quotes retain the legacy direct-pool liquidity fallback. A
    // two-hop route is never guessed: it requires both an exact amount-aware
    // quote and a configured router.
    const liquidities = await Promise.all(
      directCandidates.map(async (candidate) => ({
        candidate,
        amount: await readContract(encoder.client, {
          address: candidate.pool,
          abi: uniswapV3PoolAbi,
          functionName: "liquidity",
        }),
      })),
    );
    const selectedFallback = liquidities.reduce<
      { candidate: DirectRouteCandidate; amount: bigint } | undefined
    >((best, liquidity) => (!best || liquidity.amount > best.amount ? liquidity : best), undefined);
    if (!selectedFallback) return undefined;

    const route: DirectRouteQuote = {
      ...selectedFallback.candidate,
      amountOut: 0n,
    };
    return route;
  }
}
