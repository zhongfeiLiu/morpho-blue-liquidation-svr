import { SVR_BASE } from "@morpho-blue-liquidation-bot/config/svrAtlas";
import {
  decodeAbiParameters,
  decodeFunctionData,
  getAddress,
  isAddress,
  isHex,
  parseAbi,
  parseAbiParameters,
  toHex,
  type Address,
  type Hex,
} from "viem";
export interface Auction {
  id: string;
  receivedAt: number;
  chainId: bigint;
  to: Address;
  control: Address;
  dapp: Address;
  deadline: bigint;
  gas: bigint;
  maxFeePerGas: bigint;
  userOpHash: Hex;
  aggregator: Address;
  medianPrice: bigint;
  report: Hex;
  forwardData: Hex;
}
export const reportAbi = parseAbiParameters(
  "uint32 observationsTimestamp, bytes32 observers, int192[] observations, int192 juelsPerFeeCoin",
);
export const transmitAbi = parseAbi([
  "function transmitSecondary(bytes32[3] reportContext,bytes report,bytes32[] rs,bytes32[] ss,bytes32 rawVs)",
]);
export const forwardAbi = parseAbi(["function forward(address to,bytes data)"]);
export const solverAbi = parseAbi([
  "function execute(((address loanToken,address collateralToken,address oracle,address irm,uint256 lltv) marketParams,address borrower,uint256 seizedAssets,uint256 maxRepaidAssets,bytes collateralToLoanPath,bytes loanToWethPath,uint256 minLoanOut,uint256 minNativeOut,uint256 deadlineBlock) plan) returns (uint256 nativeProfitBeforeBid)",
]);
export const solverTypes = {
  SolverOperation: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "gas", type: "uint256" },
    { name: "maxFeePerGas", type: "uint256" },
    { name: "deadline", type: "uint256" },
    { name: "solver", type: "address" },
    { name: "control", type: "address" },
    { name: "userOpHash", type: "bytes32" },
    { name: "bidToken", type: "address" },
    { name: "bidAmount", type: "uint256" },
    { name: "data", type: "bytes" },
  ],
} as const;
export interface SolverOperation {
  from: Address;
  to: Address;
  value: bigint;
  gas: bigint;
  maxFeePerGas: bigint;
  deadline: bigint;
  solver: Address;
  control: Address;
  userOpHash: Hex;
  bidToken: Address;
  bidAmount: bigint;
  data: Hex;
}
const obj = (x: unknown): Record<string, unknown> => {
  if (!x || typeof x !== "object" || Array.isArray(x)) throw new Error("Invalid object");
  return x as Record<string, unknown>;
};
const hex = (x: unknown): Hex => {
  if (typeof x !== "string" || !isHex(x) || !/^0x([a-fA-F0-9]{2})*$/.test(x))
    throw new Error("Invalid bytes");
  return x;
};
const addr = (x: unknown): Address => {
  if (typeof x !== "string" || !isAddress(x)) throw new Error("Invalid address");
  return getAddress(x);
};
const uint = (x: unknown): bigint => {
  if (typeof x !== "string" || !/^0x[0-9a-fA-F]+$/.test(x) || x.length > 66)
    throw new Error("Invalid hex quantity");
  const n = BigInt(x);
  if (n >= 1n << 256n) throw new Error("uint256 overflow");
  return n;
};
export function parseAuction(raw: unknown, now = Date.now()): Auction | undefined {
  const n = obj(raw),
    u = obj(n.partial_user_operation);
  if (uint(u.chainId) !== BigInt(SVR_BASE.chainId)) return undefined;
  if (
    addr(u.to) !== SVR_BASE.atlas ||
    addr(u.control) !== SVR_BASE.control ||
    addr(u.dapp) !== SVR_BASE.control
  )
    return undefined;
  const h = obj(u.hints);
  if (addr(h.aggregator) !== SVR_BASE.aggregator) return undefined;
  if (typeof n.auction_id !== "string" || !/^[a-zA-Z0-9-]{1,100}$/.test(n.auction_id))
    throw new Error("Invalid auction ID");
  const report = hex(h.rawReport),
    medianPrice = uint(h.medianPrice),
    forwardData = hex(h.forwardData),
    hash = hex(u.userOpHash);
  if (hash.length !== 66 || medianPrice <= 0n || medianPrice >= 1n << 191n)
    throw new Error("Invalid price/hash");
  const [, , prices] = decodeAbiParameters(reportAbi, report);
  if (
    !prices.length ||
    prices.length > 255 ||
    prices.some((p, i) => p <= 0n || (i > 0 && p < prices[i - 1]!)) ||
    prices[Math.floor(prices.length / 2)] !== medianPrice
  )
    throw new Error("Report median mismatch/unsorted observations");
  const forwarded = decodeFunctionData({ abi: forwardAbi, data: forwardData });
  if (getAddress(forwarded.args[0]) !== SVR_BASE.aggregator)
    throw new Error("Forward target mismatch");
  const transmission = decodeFunctionData({ abi: transmitAbi, data: forwarded.args[1] });
  if (transmission.args[1].toLowerCase() !== report.toLowerCase())
    throw new Error("Forward report mismatch");
  const gas = uint(u.gas),
    maxFeePerGas = uint(u.maxFeePerGas);
  if (!gas || !maxFeePerGas) throw new Error("Invalid gas envelope");
  return {
    id: n.auction_id,
    receivedAt: now,
    chainId: uint(u.chainId),
    to: addr(u.to),
    control: addr(u.control),
    dapp: addr(u.dapp),
    deadline: uint(u.deadline),
    gas,
    maxFeePerGas,
    userOpHash: hash,
    aggregator: addr(h.aggregator),
    medianPrice,
    report,
    forwardData,
  };
}
export function wireOperation(op: SolverOperation, signature: Hex) {
  return Object.fromEntries(
    Object.entries({ ...op, signature }).map(([k, v]) => [k, typeof v === "bigint" ? toHex(v) : v]),
  );
}
// EIP-191 auctionID:userOpHash:from is query-API authentication, NOT SolverOperation.signature.
export function queryAuthenticationMessage(a: Auction, from: Address) {
  return `${a.id}:${a.userOpHash}:${getAddress(from)}`;
}
