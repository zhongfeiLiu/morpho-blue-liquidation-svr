/**
 * Small explicit nonce coordinator for identical-raw multi-RPC broadcasting.
 * A successful ACK commits the next nonce even if the primary RPC still
 * reports a stale pending count. A transaction whose outcome is unknown (an
 * all-endpoint broadcast timeout, or no receipt within the wait) pauses new
 * submissions, then reconciles from RPC after Base had time to seal blocks.
 */
export class SubmissionNonceCoordinator {
  private nextNonce?: number;
  private uncertainUntil = 0;
  /** Set by markUncertain: only the next RPC observation may decide the nonce. */
  private reconcilePending = false;
  /** Every nonce below this has a receipt, so no RPC answer can take it back. */
  private minedFloor = 0;
  /** Invalidates RPC reads issued before an ambiguous broadcast/receipt. */
  private observationEpoch = 0;

  constructor(private readonly clock: () => number = Date.now) {}

  isPaused() {
    return this.clock() < this.uncertainUntil;
  }

  current() {
    return this.isPaused() ? undefined : this.nextNonce;
  }

  beginObservation() {
    if (this.isPaused()) {
      throw new Error("previous broadcast outcome is still uncertain");
    }
    return this.observationEpoch;
  }

  private observe(rpcPendingNonce: number) {
    this.reconcilePending = false;
    // A lagging backend can report a pending count below a nonce already mined.
    const observed = Math.max(rpcPendingNonce, this.minedFloor);
    if (this.nextNonce === undefined || observed > this.nextNonce) {
      this.nextNonce = observed;
    }
    return this.nextNonce;
  }

  reserve(rpcPendingNonce: number, observationEpoch: number) {
    if (this.isPaused()) {
      throw new Error("previous broadcast outcome is still uncertain");
    }
    if (observationEpoch !== this.observationEpoch) {
      throw new Error("nonce observation predates the latest uncertain outcome");
    }
    return this.observe(rpcPendingNonce);
  }

  commit(nonce: number) {
    // An ACK landing after markUncertain must not restore local state: that
    // would skip the reconciliation that finds out whether an earlier nonce was
    // dropped and must be reused.
    if (this.reconcilePending) return;
    this.nextNonce = Math.max(this.nextNonce ?? 0, nonce + 1);
  }

  /** A receipt, successful or reverted, proves `nonce` was consumed on chain. */
  confirmMined(nonce: number) {
    this.minedFloor = Math.max(this.minedFloor, nonce + 1);
    if (this.nextNonce !== undefined && this.nextNonce < this.minedFloor) {
      this.nextNonce = this.minedFloor;
    }
  }

  markUncertain(durationMs: number) {
    this.observationEpoch++;
    this.nextNonce = undefined;
    this.reconcilePending = true;
    this.uncertainUntil = this.clock() + durationMs;
  }
}
