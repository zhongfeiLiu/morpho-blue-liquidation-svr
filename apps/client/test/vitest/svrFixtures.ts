import {
  SVR_BASE as B,
  svrConfig,
  type SvrConfig,
} from "@morpho-blue-liquidation-bot/config/svrAtlas";
import {
  encodeAbiParameters,
  encodeFunctionData,
  toHex,
  zeroAddress,
  zeroHash,
  type Hex,
  type Address,
} from "viem";

import {
  forwardAbi,
  reportAbi,
  transmitAbi,
  type SolverOperation,
} from "../../src/svr/protocol.js";
import type { Prepared } from "../../src/svr/strategy.js";
export const signer: Address = "0x1111111111111111111111111111111111111111";
export const solver: Address = "0x2222222222222222222222222222222222222222";
export const path = (from: string, to: string) => `${from}0001f4${to.slice(2)}` as Hex;
export const cfg = (mode: SvrConfig["mode"] = "shadow"): SvrConfig => ({
  ...svrConfig({
    SVR_MODE: "shadow",
    SVR_SOLVER_ADDRESS: solver,
    SVR_SIGNER_ADDRESS: signer,
    SVR_COLLATERAL_TO_LOAN_PATH: path(B.collateral, B.usdc),
    SVR_LOAN_TO_WETH_PATH: path(B.usdc, B.weth),
  }),
  mode,
  killSwitchFile: "/tmp/svr-test-do-not-create-STOP",
});
export function frame(id = "auction-1", median = 146443000n) {
  return frameFor(B, id, median);
}
/** Same notification shape for an explicitly supplied market profile (per-market process tests). */
export function frameFor(
  b: { chainId: number; atlas: Address; control: Address; aggregator: Address },
  id = "auction-1",
  median = 146443000n,
) {
  const B = b;
  const report = encodeAbiParameters(reportAbi, [
    1700000000,
    zeroHash,
    [median - 1n, median, median + 1n],
    1n,
  ]);
  const transmission = encodeFunctionData({
    abi: transmitAbi,
    functionName: "transmitSecondary",
    args: [[zeroHash, zeroHash, zeroHash], report, [zeroHash], [zeroHash], zeroHash],
  });
  return {
    auction_id: id,
    partial_user_operation: {
      chainId: toHex(B.chainId),
      to: B.atlas,
      control: B.control,
      dapp: B.control,
      deadline: toHex(110n),
      gas: toHex(200000n),
      maxFeePerGas: toHex(1000000n),
      userOpHash: zeroHash,
      hints: {
        aggregator: B.aggregator,
        medianPrice: toHex(median),
        rawReport: report,
        forwardData: encodeFunctionData({
          abi: forwardAbi,
          functionName: "forward",
          args: [B.aggregator, transmission],
        }),
      },
    },
  };
}
export const prepared = (): Prepared => ({
  blockNumber: 100n,
  blockHash: zeroHash,
  blockTimestamp: BigInt(Math.floor(Date.now() / 1000)),
  borrower: signer,
  data: "0x1234",
  expectedNative: 1000000000000000n,
  bid: 100000000000000n,
  gasReserve: 100000000000000n,
  minNet: 800000000000000n,
  forecastOnly: true,
});
export const operation = (): SolverOperation => ({
  from: signer,
  to: B.atlas,
  value: 0n,
  gas: 1000000n,
  maxFeePerGas: 1000000n,
  deadline: 110n,
  solver,
  control: B.control,
  userOpHash: zeroHash,
  bidToken: zeroAddress,
  bidAmount: 100n,
  data: "0x1234",
});
