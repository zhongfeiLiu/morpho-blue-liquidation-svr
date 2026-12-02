import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { WaitForTransactionReceiptTimeoutError, type Address, type Hex } from "viem";
import { afterEach, describe, expect, it, vi } from "vitest";

const actions = vi.hoisted(() => ({ waitForTransactionReceipt: vi.fn() }));
vi.mock("viem/actions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("viem/actions")>()),
  waitForTransactionReceipt: actions.waitForTransactionReceipt,
}));

import { LiquidationBot } from "../../src/bot.js";
import { PositionLiquidationCooldownMechanism } from "../../src/utils/cooldownMechanisms.js";

afterEach(() => vi.restoreAllMocks());

describe("confirmed fee logging", () => {
  it("reports incomplete receipt costs without mislabeling a confirmed transaction as uncertain", async () => {
    actions.waitForTransactionReceipt.mockResolvedValue({
      status: "success",
      gasUsed: 100_000n,
      effectiveGasPrice: 2n,
      l1Fee: 30n,
    });
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const clearPosition = vi.fn();
    const markSubmissionUncertain = vi.fn();
    const bot = Object.create(LiquidationBot.prototype) as {
      watchSubmittedTransaction(
        marketId: Hex,
        account: Address,
        outcome: { kind: "submitted"; transactionId: Hex },
      ): void;
    };
    Object.assign(bot, {
      logTag: "[receipt-test]",
      client: {},
      positionLiquidationCooldownMechanism: { clearPosition },
      markSubmissionUncertain,
    });
    const marketId: Hex = `0x${"11".repeat(32)}`;
    const account: Address = `0x${"22".repeat(20)}`;
    bot.watchSubmittedTransaction(marketId, account, {
      kind: "submitted",
      transactionId: `0x${"33".repeat(32)}`,
    });

    await vi.waitFor(() => {
      expect(log).toHaveBeenCalledOnce();
    });
    expect(log.mock.calls[0]?.[0]).toContain("status=success");
    expect(log.mock.calls[0]?.[0]).toContain("feeStatus=incomplete totalFeeWei=unknown");
    expect(log.mock.calls[0]?.[0]).toContain("l1DataFeeWei=30 operatorFeeWei=unknown");
    expect(log.mock.calls[0]?.[0]).toContain("knownFeeWei=200030");
    expect(clearPosition).toHaveBeenCalledWith(marketId, account);
    expect(markSubmissionUncertain).not.toHaveBeenCalled();
  });
});

describe("receipt outcome and the submission nonce", () => {
  const marketId: Hex = `0x${"11".repeat(32)}`;
  const account: Address = `0x${"22".repeat(20)}`;
  const hash: Hex = `0x${"33".repeat(32)}`;

  function watcher() {
    const markSubmissionUncertain = vi.fn();
    const confirmMined = vi.fn();
    const markPositionFailed = vi
      .fn()
      .mockReturnValue({ failures: 1, blockedUntil: Date.now() + 300_000, storageHealthy: true });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const bot = Object.create(LiquidationBot.prototype) as {
      watchSubmittedTransaction(
        marketId: Hex,
        account: Address,
        outcome: { kind: "submitted"; transactionId: Hex; nonce?: number },
      ): void;
    };
    Object.assign(bot, {
      logTag: "[receipt-test]",
      client: {},
      positionLiquidationCooldownMechanism: { clearPosition: vi.fn(), markPositionFailed },
      submissionNonce: { confirmMined },
      markSubmissionUncertain,
    });
    const watch = () => {
      bot.watchSubmittedTransaction(marketId, account, {
        kind: "submitted",
        transactionId: hash,
        nonce: 9,
      });
    };
    return { watch, markSubmissionUncertain, confirmMined, markPositionFailed, warn };
  }

  it("records a reverted transaction's nonce as mined", async () => {
    actions.waitForTransactionReceipt.mockResolvedValue({
      status: "reverted",
      gasUsed: 100_000n,
      effectiveGasPrice: 2n,
    });
    const { watch, confirmMined, markSubmissionUncertain, markPositionFailed, warn } = watcher();
    watch();
    await vi.waitFor(() => {
      expect(confirmMined).toHaveBeenCalledWith(9);
    });
    expect(markSubmissionUncertain).not.toHaveBeenCalled();
    expect(markPositionFailed).toHaveBeenCalledExactlyOnceWith(marketId, account, hash);
    expect(warn.mock.calls[0]?.[0]).toContain("failures=1");
    expect(warn.mock.calls[0]?.[0]).toContain("storageHealthy=true");
  });

  it("pauses and reconciles only when no receipt arrives within the wait", async () => {
    actions.waitForTransactionReceipt.mockRejectedValue(
      new WaitForTransactionReceiptTimeoutError({ hash }),
    );
    const { watch, markSubmissionUncertain, warn } = watcher();
    watch();
    await vi.waitFor(() => {
      expect(markSubmissionUncertain).toHaveBeenCalledOnce();
    });
    expect(warn.mock.calls[0]?.[0]).toContain("确认超时");
  });

  it("keeps submitting when a receipt poll merely fails on the RPC", async () => {
    actions.waitForTransactionReceipt.mockRejectedValue(new Error("HTTP 429 over rate limit"));
    const { watch, markSubmissionUncertain, confirmMined, warn } = watcher();
    watch();
    await vi.waitFor(() => {
      expect(warn).toHaveBeenCalledOnce();
    });
    expect(warn.mock.calls[0]?.[0]).toContain("确认读取失败");
    expect(markSubmissionUncertain).not.toHaveBeenCalled();
    expect(confirmMined).not.toHaveBeenCalled();
  });
});

describe("confirmed revert to persistent position protection", () => {
  it("connects the actual receipt callback to a restart-safe market/borrower quarantine", async () => {
    const dir = mkdtempSync(join(tmpdir(), "receipt-quarantine-"));
    const file = join(dir, "state.json");
    try {
      actions.waitForTransactionReceipt.mockResolvedValue({
        status: "reverted",
        gasUsed: 100_000n,
        effectiveGasPrice: 2n,
      });
      vi.spyOn(console, "log").mockImplementation(() => undefined);
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const marketId: Hex = `0x${"ab".repeat(32)}`,
        account: Address = `0x${"cd".repeat(20)}`;
      const cooldown = new PositionLiquidationCooldownMechanism(30, file);
      const bot = Object.create(LiquidationBot.prototype);
      Object.assign(bot, {
        logTag: "[receipt-quarantine-test]",
        client: {},
        positionLiquidationCooldownMechanism: cooldown,
        submissionNonce: { confirmMined: vi.fn() },
      });
      bot.watchSubmittedTransaction(marketId, account, {
        kind: "submitted",
        transactionId: `0x${"ef".repeat(32)}`,
        nonce: 1,
      });
      await vi.waitFor(() => {
        expect(existsSync(file)).toBe(true);
      });
      expect(cooldown.isPositionReady(marketId, account)).toBe(false);
      const afterRestart = new PositionLiquidationCooldownMechanism(30, file);
      expect(afterRestart.isPositionReady(marketId, account)).toBe(false);
      expect(afterRestart.isPositionReady(marketId, `0x${"12".repeat(20)}`)).toBe(true);
      afterRestart.clearPosition(marketId, account);
      expect(
        new PositionLiquidationCooldownMechanism(30, file).isPositionReady(marketId, account),
      ).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
