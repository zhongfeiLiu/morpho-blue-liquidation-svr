import type { Address } from "viem";
import { arbitrum, base, katana, mainnet, tempo, unichain, worldchain } from "viem/chains";

import { hyperevm, monad } from "../chains";

export const MIN_SQRT_RATIO = 4295128739n;
export const MAX_SQRT_RATIO = 1461446703485210103287273052203988822378723970342n;

export const DEFAULT_FACTORY_ADDRESS = "0x1F98431c8aD98523631AE4a59f267346ea31F984" as Address;

export const specificFactoryAddresses: Record<number, Address> = {
  [base.id]: "0x33128a8fC17869897dcE68Ed026d694621f6FDfD",
  [unichain.id]: "0x1F98400000000000000000000000000000000003",
  [katana.id]: "0x203e8740894c8955cB8950759876d7E7E45E04c1",
  [worldchain.id]: "0x7a5028BDa40e7B173C278C5342087826455ea25a",
  [hyperevm.id]: "0xB1c0fa0B789320044A6F623cFe5eBda9562602E3",
  [monad.id]: "0x204faca1764b154221e35c0d20abb3c525710498",
  [arbitrum.id]: "0x1F98431c8aD98523631AE4a59f267346ea31F984",
  [tempo.id]: "0x24a3d4757e338090a8b89789028c9e58e04611fd6",
};

// Base has active 1 bp pools and a historical profitable liquidation used the
// WETH/USDC fee=100 pool. Omitting it makes route discovery structurally blind.
export const FEE_TIERS = [100, 500, 3000, 10000];

/** Official Uniswap QuoterV2 deployments used for amount-aware pool selection. */
export const uniswapV3QuoterV2Addresses: Partial<Record<number, Address>> = {
  [mainnet.id]: "0x61fFE014bA17989E743c5F6cB21bF9697530B21e",
  [base.id]: "0x3d4e44Eb1374240CE5F1B871ab261CD16335B76a",
};

/**
 * Official SwapRouter02 deployments. Two-hop routes use the router instead of
 * two independent pool calls: the second pool must consume the *actual* output
 * of the first pool, which is not known when the executor calldata is built.
 */
export const uniswapV3SwapRouter02Addresses: Partial<Record<number, Address>> = {
  [mainnet.id]: "0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45",
  [base.id]: "0x2626664c2603336E57B271c5C0b26F421741e481",
};
