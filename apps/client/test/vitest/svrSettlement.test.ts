import { SVR_BASE as B } from "@morpho-blue-liquidation-bot/config/svrAtlas";
import {
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionData,
  parseAbiParameters,
  zeroAddress,
  zeroHash,
  type Address,
  type Hex,
} from "viem";
import { describe, expect, it, vi } from "vitest";

import { morphoBlueAbi } from "../../src/abis/morpho/morphoBlue.js";
import {
  pollSvrSettlement,
  settlementAtlasAbi,
  settlementMetacallAbi,
  settlementOperationHash,
  settlementSolverAbi,
  type SettlementClient,
} from "../../src/svr/settlement.js";

import { operation, signer } from "./svrFixtures.js";

const txHash = `0x${"1".repeat(64)}`;
const blockHash = `0x${"2".repeat(64)}`;
const otherHash = `0x${"3".repeat(64)}`;
function fixture() {
  const op = operation();
  const rawLog = (
    address: Address,
    topics: ReturnType<typeof encodeEventTopics>,
    data: Hex,
    logIndex: number,
  ) => ({
    address,
    topics,
    data,
    logIndex,
    transactionHash: txHash,
    blockHash,
    blockNumber: 100n,
    transactionIndex: 0,
    removed: false,
  });
  const atlasLog = rawLog(
    B.atlas,
    encodeEventTopics({
      abi: settlementAtlasAbi,
      eventName: "SolverTxResult",
      args: { solverTo: op.solver, solverFrom: op.from, dAppControl: op.control },
    }),
    encodeAbiParameters(parseAbiParameters("address,uint256,bool,bool,uint256"), [
      op.bidToken,
      op.bidAmount,
      true,
      true,
      0n,
    ]),
    3,
  );
  const solverLog = rawLog(
    op.solver,
    encodeEventTopics({
      abi: settlementSolverAbi,
      eventName: "LiquidationExecuted",
      args: { marketId: B.marketId, borrower: signer },
    }),
    encodeAbiParameters(parseAbiParameters("uint256,uint256,uint256"), [100n, 90n, 1000n]),
    2,
  );
  const morphoLog = rawLog(
    B.morpho,
    encodeEventTopics({
      abi: morphoBlueAbi,
      eventName: "Liquidate",
      args: { id: B.marketId, caller: op.solver, borrower: signer },
    }),
    encodeAbiParameters(parseAbiParameters("uint256,uint256,uint256,uint256,uint256"), [
      90n,
      80n,
      100n,
      0n,
      0n,
    ]),
    1,
  );
  const user = {
    from: signer,
    to: B.atlas,
    value: 0n,
    gas: 200000n,
    maxFeePerGas: op.maxFeePerGas,
    nonce: 0n,
    deadline: op.deadline,
    dapp: B.control,
    control: B.control,
    callConfig: 0,
    dappGasLimit: 100000,
    solverGasLimit: 1000000,
    bundlerSurchargeRate: 0,
    sessionKey: zeroAddress,
    data: "0x" as Hex,
    signature: "0x" as Hex,
  };
  const dapp = {
    from: signer,
    to: B.atlas,
    nonce: 0n,
    deadline: op.deadline,
    control: op.control,
    bundler: signer,
    userOpHash: op.userOpHash,
    callChainHash: zeroHash,
    signature: "0x" as Hex,
  };
  const calldata = (ops = [op]) =>
    encodeFunctionData({
      abi: settlementMetacallAbi,
      functionName: "metacall",
      args: [user, ops.map((x) => ({ ...x, signature: "0x" as const })), dapp, signer],
    });
  const receipt = {
    transactionHash: txHash,
    blockHash,
    blockNumber: 100n,
    to: B.atlas,
    status: "success",
    logs: [morphoLog, solverLog, atlasLog],
    gasUsed: 9999999n,
    effectiveGasPrice: 999999n,
  };
  const transaction = {
    hash: txHash,
    to: B.atlas,
    blockHash,
    blockNumber: 100n,
    input: calldata(),
  };
  const fake = {
    getBlockNumber: vi.fn(async () => 101n),
    getLogs: vi.fn(async () => [atlasLog]),
    getTransactionReceipt: vi.fn(async () => receipt),
    getTransaction: vi.fn(async () => transaction),
    getBlock: vi.fn(async () => ({ hash: blockHash })),
  };
  let time = 0;
  const options = {
    now: () => time,
    sleep: async (ms: number) => {
      time += ms;
    },
    timeoutMs: 20,
    pollIntervalMs: 5,
  };
  const attempt = { op, borrower: signer, fromBlock: 99n };
  return {
    op,
    attempt,
    options,
    fake,
    client: fake as unknown as SettlementClient,
    receipt,
    transaction,
    atlasLog,
    solverLog,
    morphoLog,
    calldata,
  };
}

describe("bounded read-only SVR settlement", () => {
  it("requires exact operation, successful Atlas receipt and three correlated events", async () => {
    const f = fixture();
    const result = await pollSvrSettlement(f.client, f.attempt, f.options);
    expect(result).toMatchObject({
      status: "liquidation-confirmed",
      liquidationConfirmed: true,
      solverOpHash: settlementOperationHash(f.op),
      transactionHash: txHash,
      blockHash,
      confirmations: 2,
      repaidAssets: 90n,
      seizedAssets: 100n,
      nativeProfitBeforeBid: 1000n,
      feesWei: null,
      netProfitWei: null,
    });
  });
  it("does not mistake another operation with identical event fields for this attempt", async () => {
    const f = fixture();
    f.transaction.input = f.calldata([{ ...f.op, data: "0x5678" }]);
    const result = await pollSvrSettlement(f.client, f.attempt, f.options);
    expect(result.liquidationConfirmed).toBe(false);
    expect(result.reason).toBe("solver-operation-not-uniquely-matched");
  });
  it("rejects a bundle with ambiguous same-solver event identities", async () => {
    const f = fixture();
    f.transaction.input = f.calldata([f.op, { ...f.op, data: "0x5678" }]);
    expect((await pollSvrSettlement(f.client, f.attempt, f.options)).liquidationConfirmed).toBe(
      false,
    );
  });
  it.each(["atlas", "solver", "morpho"])("does not confirm without the %s event", async (kind) => {
    const f = fixture();
    const excluded = { atlas: f.atlasLog, solver: f.solverLog, morpho: f.morphoLog }[kind]!;
    f.receipt.logs = f.receipt.logs.filter((x) => x !== excluded);
    expect((await pollSvrSettlement(f.client, f.attempt, f.options)).liquidationConfirmed).toBe(
      false,
    );
  });
  it("requires successful receipt even when supplied logs appear successful", async () => {
    const f = fixture();
    f.receipt.status = "reverted";
    const result = await pollSvrSettlement(f.client, f.attempt, f.options);
    expect(result.status).toBe("unconfirmed");
    expect(result.reason).toBe("outer-receipt-not-successful");
  });
  it("reports a canonical matching solver failure, not a successful outer receipt", async () => {
    const f = fixture();
    f.atlasLog.data = encodeAbiParameters(parseAbiParameters("address,uint256,bool,bool,uint256"), [
      f.op.bidToken,
      f.op.bidAmount,
      true,
      false,
      2n,
    ]);
    const result = await pollSvrSettlement(f.client, f.attempt, f.options);
    expect(result.status).toBe("solver-failed");
    expect(result.liquidationConfirmed).toBe(false);
    expect(result.feesWei).toBeNull();
  });
  it("does not confirm at one confirmation and checks again at two", async () => {
    const f = fixture();
    f.fake.getBlockNumber.mockResolvedValueOnce(100n).mockResolvedValueOnce(101n);
    const result = await pollSvrSettlement(f.client, f.attempt, f.options);
    expect(result.liquidationConfirmed).toBe(true);
    expect(f.fake.getBlockNumber).toHaveBeenCalledTimes(2);
  });
  it("does not confirm if the canonical block hash differs", async () => {
    const f = fixture();
    f.fake.getBlock.mockResolvedValue({ hash: otherHash });
    const result = await pollSvrSettlement(f.client, f.attempt, f.options);
    expect(result.liquidationConfirmed).toBe(false);
    expect(result.reason).toBe("settlement-reorg-unconfirmed");
  });
  it.each(["address", "borrower", "caller", "amount", "order", "removed", "blockHash"])(
    "rejects mismatched event correlation: %s",
    async (kind) => {
      const f = fixture();
      if (kind === "address") f.solverLog.address = zeroAddress;
      if (kind === "borrower")
        f.solverLog.topics = encodeEventTopics({
          abi: settlementSolverAbi,
          eventName: "LiquidationExecuted",
          args: { marketId: B.marketId, borrower: zeroAddress },
        });
      if (kind === "caller")
        f.morphoLog.topics = encodeEventTopics({
          abi: morphoBlueAbi,
          eventName: "Liquidate",
          args: { id: B.marketId, caller: zeroAddress, borrower: signer },
        });
      if (kind === "amount")
        f.solverLog.data = encodeAbiParameters(parseAbiParameters("uint256,uint256,uint256"), [
          101n,
          90n,
          1000n,
        ]);
      if (kind === "order") f.morphoLog.logIndex = 4;
      if (kind === "removed") f.morphoLog.removed = true;
      if (kind === "blockHash") f.morphoLog.blockHash = otherHash;
      expect((await pollSvrSettlement(f.client, f.attempt, f.options)).liquidationConfirmed).toBe(
        false,
      );
    },
  );
  it("bounds the block range and never calls absence a lost auction", async () => {
    const f = fixture();
    f.attempt.op.deadline = 1000n;
    f.fake.getBlockNumber.mockResolvedValue(1000n);
    f.fake.getLogs.mockResolvedValue([]);
    const result = await pollSvrSettlement(f.client, f.attempt, {
      ...f.options,
      maxBlockRange: 8,
    });
    expect(f.fake.getLogs).toHaveBeenCalledWith(
      expect.objectContaining({ fromBlock: 99n, toBlock: 106n }),
    );
    expect(result.status).toBe("unconfirmed");
    expect(result.reason).toBe("settlement-range-limit-unconfirmed");
  });
  it("bounds RPC failure polling and reports unconfirmed, not lost", async () => {
    const f = fixture();
    f.fake.getBlockNumber.mockRejectedValue(new Error("network"));
    const result = await pollSvrSettlement(f.client, f.attempt, f.options);
    expect(result.status).toBe("unconfirmed");
    expect(result.reason).toBe("rpc-error-unconfirmed");
    expect(result.rpcErrors).toBe(4);
    expect(f.fake.getBlockNumber).toHaveBeenCalledTimes(4);
  });
  it("can recover from a transient RPC error without claiming loss", async () => {
    const f = fixture();
    f.fake.getBlockNumber.mockRejectedValueOnce(new Error("network")).mockResolvedValue(101n);
    const result = await pollSvrSettlement(f.client, f.attempt, f.options);
    expect(result.liquidationConfirmed).toBe(true);
    expect(result.rpcErrors).toBe(1);
  });
  it("times out a hung read rather than waiting indefinitely", async () => {
    const f = fixture();
    f.fake.getBlockNumber.mockImplementation(() => new Promise(() => {}));
    const result = await pollSvrSettlement(f.client, f.attempt, {
      timeoutMs: 10,
      pollIntervalMs: 1,
      requestTimeoutMs: 10,
    });
    expect(result.status).toBe("unconfirmed");
    expect(result.rpcErrors).toBeGreaterThan(0);
  });
  it("rejects fewer than two confirmations and unreasonable ranges", async () => {
    const f = fixture();
    await expect(
      pollSvrSettlement(f.client, f.attempt, { ...f.options, confirmations: 1 }),
    ).rejects.toThrow("invalid-settlement-options");
    await expect(
      pollSvrSettlement(f.client, f.attempt, { ...f.options, maxBlockRange: 129 }),
    ).rejects.toThrow("invalid-settlement-options");
  });
});
