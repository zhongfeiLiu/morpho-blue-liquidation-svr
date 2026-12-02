import { executorAbi } from "executooor-viem";
import {
  decodeFunctionData,
  encodeAbiParameters,
  type Address,
  type BlockTag,
  type Hex,
} from "viem";
import { afterEach, describe, expect, it, vi } from "vitest";

import { LiquidationBot } from "../../src/bot.js";

const LOAN = "0x1111111111111111111111111111111111111111" as Address;
const COLLATERAL = "0x2222222222222222222222222222222222222222" as Address;
const ORACLE = "0x3333333333333333333333333333333333333333" as Address;
const IRM = "0x4444444444444444444444444444444444444444" as Address;
const BORROWER = "0x5555555555555555555555555555555555555555" as Address;
const EXECUTOR = "0x6666666666666666666666666666666666666666" as Address;
const TREASURY = "0x7777777777777777777777777777777777777777" as Address;
const MORPHO = "0x8888888888888888888888888888888888888888" as Address;

const liquidateAbi = [
  {
    inputs: [
      {
        name: "marketParams",
        type: "tuple",
        components: [
          { name: "loanToken", type: "address" },
          { name: "collateralToken", type: "address" },
          { name: "oracle", type: "address" },
          { name: "irm", type: "address" },
          { name: "lltv", type: "uint256" },
        ],
      },
      { name: "borrower", type: "address" },
      { name: "seizedAssets", type: "uint256" },
      { name: "repaidShares", type: "uint256" },
      { name: "data", type: "bytes" },
    ],
    name: "liquidate",
    outputs: [],
    stateMutability: "nonpayable",
    type: "function",
  },
] as const;

type CallsBuilder = (seizedAssets: bigint, floor: bigint) => Promise<Hex[] | undefined>;

interface LiquidateTarget {
  liquidate(position: unknown, blockTag?: BlockTag): Promise<void>;
}

function decodeSeizedAssets(calls: Hex[]) {
  const executorCall = decodeFunctionData({ abi: executorAbi, data: calls[0]! });
  if (executorCall.functionName !== "call_g0oyU7o") throw new Error("missing core call");

  const liquidation = decodeFunctionData({ abi: liquidateAbi, data: executorCall.args[3] });
  return liquidation.args[2];
}

describe("liquidation call rebuilding", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("reuses the amount-specific core for floor changes and rebuilds it after resizing", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const marketParams = {
      loanToken: LOAN,
      collateralToken: COLLATERAL,
      oracle: ORACLE,
      irm: IRM,
      lltv: 860_000_000_000_000_000n,
    };
    const convertCollateralToLoan = vi.fn(
      async (
        _params: unknown,
        seizedAssets: bigint,
        encoder: { pushCall: (target: Address, value: bigint, data: Hex) => unknown },
      ) => {
        encoder.pushCall(
          COLLATERAL,
          0n,
          encodeAbiParameters([{ type: "uint256" }], [seizedAssets]),
        );
        return true;
      },
    );
    let observed:
      | {
          initial: Hex[];
          sameSizeNewFloor: Hex[];
          resized: Hex[];
          resizedNewFloor: Hex[];
        }
      | undefined;
    const handleTx = vi.fn(
      async (
        _encoder: unknown,
        initial: Hex[],
        _market: unknown,
        _blockTag: BlockTag | undefined,
        rebuild: CallsBuilder,
        initialSeizedAssets: bigint,
        initialFloor: bigint,
      ) => {
        const sameSizeNewFloor = await rebuild(initialSeizedAssets, initialFloor + 1n);
        const resizedAssets = (initialSeizedAssets * 7n) / 10n;
        const resized = await rebuild(resizedAssets, initialFloor + 1n);
        const resizedNewFloor = await rebuild(resizedAssets, initialFloor + 2n);
        if (!sameSizeNewFloor || !resized || !resizedNewFloor) {
          throw new Error("test builder unexpectedly returned no calls");
        }
        observed = { initial, sameSizeNewFloor, resized, resizedNewFloor };
        return { kind: "skipped", reason: "test complete" };
      },
    );

    const bot: LiquidateTarget & Record<string, unknown> = Object.create(LiquidationBot.prototype);
    Object.assign(bot, {
      logTag: "[rebuild-test]",
      client: {},
      executorAddress: EXECUTOR,
      treasuryAddress: TREASURY,
      chainAddresses: { morpho: MORPHO },
      validateMarket: vi.fn().mockResolvedValue(true),
      checkCooldown: vi.fn().mockReturnValue(true),
      decreaseSeizableCollateral: vi.fn().mockReturnValue(100n),
      planLiquidation: vi.fn().mockResolvedValue({
        seizedAssets: 100n,
        expectedRepaidAssets: 90n,
        hardRepayCapAssets: 1_000n,
        minNetProfitAssets: 1n,
        estimatedRepayUsd: 90,
        partial: true,
      }),
      convertCollateralToLoan,
      handleTx,
      logSkip: vi.fn(),
      logOutcome: vi.fn(),
    });

    await bot.liquidate({
      user: BORROWER,
      market: { params: marketParams },
      seizableCollateral: 100n,
      collateral: 200n,
    });

    expect(convertCollateralToLoan.mock.calls.map((call) => call[1])).toEqual([100n, 70n]);
    expect(observed).toBeDefined();
    expect(decodeSeizedAssets(observed!.initial)).toBe(100n);
    expect(decodeSeizedAssets(observed!.sameSizeNewFloor)).toBe(100n);
    expect(observed!.sameSizeNewFloor[0]).toBe(observed!.initial[0]);
    expect(decodeSeizedAssets(observed!.resized)).toBe(70n);
    expect(decodeSeizedAssets(observed!.resizedNewFloor)).toBe(70n);
    expect(observed!.resizedNewFloor[0]).toBe(observed!.resized[0]);
    expect(observed!.resized[0]).not.toBe(observed!.initial[0]);
    expect(handleTx).toHaveBeenCalledOnce();
  });
});
