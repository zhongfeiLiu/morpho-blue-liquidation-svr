import { Address, Hex } from "viem";

import { PositionFailureBackoff } from "./positionFailureBackoff.js";

export class PositionLiquidationCooldownMechanism {
  private cooldownPeriod: number;
  private positionReadyAt: Record<Hex, Record<Address, number>>;

  private failureBackoff: PositionFailureBackoff;

  constructor(cooldownPeriod: number, failureStatePath?: string) {
    this.failureBackoff = new PositionFailureBackoff(failureStatePath);
    this.cooldownPeriod = cooldownPeriod;
    this.positionReadyAt = {};
  }

  isPositionReady(marketId: Hex, account: Address) {
    return (
      this.failureBackoff.ready(marketId, account) &&
      (this.positionReadyAt[marketId.toLowerCase() as Hex]?.[account.toLowerCase() as Address] ??
        0) <=
        Date.now() / 1000
    );
  }

  /**
   * A read/route/simulation failure must not consume the liquidation cooldown.
   * Reserve the position only after an RPC endpoint accepts the signed tx.
   */
  markPositionSubmitted(marketId: Hex, account: Address) {
    marketId = marketId.toLowerCase() as Hex;
    account = account.toLowerCase() as Address;
    const positions = (this.positionReadyAt[marketId] ??= {});
    positions[account] = Date.now() / 1000 + this.cooldownPeriod;
  }

  markPositionFailed(marketId: Hex, account: Address, hash: Hex) {
    return this.failureBackoff.failed(marketId, account, hash);
  }

  clearPosition(marketId: Hex, account: Address) {
    this.failureBackoff.clear(marketId, account);
    marketId = marketId.toLowerCase() as Hex;
    account = account.toLowerCase() as Address;
    const positions = this.positionReadyAt[marketId];
    if (positions !== undefined) positions[account] = 0;
  }
}

export class MarketsFetchingCooldownMechanism {
  private cooldownPeriod: number;
  private readyAt: number;

  constructor(cooldownPeriod: number) {
    this.cooldownPeriod = cooldownPeriod;
    this.readyAt = 0;
  }

  isFetchingReady() {
    if (this.readyAt > Date.now() / 1000) {
      return false;
    }
    this.readyAt = Date.now() / 1000 + this.cooldownPeriod;
    return true;
  }
}
