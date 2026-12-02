import { describe, expect, it } from "vitest";

import { SubmissionNonceCoordinator } from "../../src/utils/submissionNonce.js";

describe("SubmissionNonceCoordinator", () => {
  it("rejects a pre-uncertainty observation even after the pause expires", () => {
    let now = 1_000;
    const coordinator = new SubmissionNonceCoordinator(() => now);
    const oldEpoch = coordinator.beginObservation();
    coordinator.markUncertain(5_000);
    expect(() => coordinator.beginObservation()).toThrow(/uncertain/);
    now = 6_000;
    expect(() => coordinator.reserve(5, oldEpoch)).toThrow(/predates/);
    expect(coordinator.current()).toBeUndefined();
    expect(coordinator.reserve(6, coordinator.beginObservation())).toBe(6);
  });

  it("invalidates an in-flight reconciliation when another uncertainty is reported", () => {
    let now = 1_000;
    const coordinator = new SubmissionNonceCoordinator(() => now);
    coordinator.markUncertain(5_000);
    now = 6_000;
    const firstReconcile = coordinator.beginObservation();
    coordinator.markUncertain(5_000);
    now = 11_000;
    expect(() => coordinator.reserve(5, firstReconcile)).toThrow(/predates/);
    coordinator.confirmMined(5);
    expect(coordinator.reserve(5, coordinator.beginObservation())).toBe(6);
  });

  it("uses consecutive nonces after ACK even when the execution RPC is stale", () => {
    const coordinator = new SubmissionNonceCoordinator();

    const first = coordinator.reserve(5, coordinator.beginObservation());
    coordinator.commit(first);
    const second = coordinator.reserve(5, coordinator.beginObservation());

    expect([first, second]).toEqual([5, 6]);
  });

  it("pauses an ambiguous broadcast then reconciles from pending RPC", () => {
    let now = 1_000;
    const coordinator = new SubmissionNonceCoordinator(() => now);
    expect(coordinator.reserve(5, coordinator.beginObservation())).toBe(5);

    coordinator.markUncertain(5_000);
    expect(coordinator.isPaused()).toBe(true);
    expect(() => coordinator.reserve(5, coordinator.beginObservation())).toThrow(/uncertain/);

    now = 6_000;
    expect(coordinator.isPaused()).toBe(false);
    expect(coordinator.reserve(5, coordinator.beginObservation())).toBe(5);
  });

  it("never reuses a mined nonce when pending RPC lags after a pause", () => {
    let now = 1_000;
    const coordinator = new SubmissionNonceCoordinator(() => now);
    const first = coordinator.reserve(5, coordinator.beginObservation());
    coordinator.commit(first);
    coordinator.confirmMined(first);
    coordinator.markUncertain(5_000);
    now = 6_000;
    // A backend a block behind still reports 5, but nonce 5 has a receipt.
    expect(coordinator.reserve(5, coordinator.beginObservation())).toBe(6);
  });

  it("lets pending RPC decide after a pause even if an ACK lands during it", () => {
    let now = 1_000;
    const coordinator = new SubmissionNonceCoordinator(() => now);
    const dropped = coordinator.reserve(5, coordinator.beginObservation());
    coordinator.commit(dropped);
    const inFlight = coordinator.reserve(5, coordinator.beginObservation());
    expect(inFlight).toBe(6);
    // Nonce 5 never got a receipt; nonce 6 is ACKed while the bot is paused.
    coordinator.markUncertain(5_000);
    coordinator.commit(inFlight);
    now = 6_000;
    expect(coordinator.current()).toBeUndefined();
    // Pending count 5 means nonce 5 was dropped: reuse it to fill the gap.
    expect(coordinator.reserve(5, coordinator.beginObservation())).toBe(5);
  });

  it("moves the next nonce past a receipt it had not caught up with", () => {
    const coordinator = new SubmissionNonceCoordinator();
    expect(coordinator.reserve(5, coordinator.beginObservation())).toBe(5);
    coordinator.confirmMined(7);
    expect(coordinator.current()).toBe(8);
  });

  it("adopts a higher external pending nonce", () => {
    const coordinator = new SubmissionNonceCoordinator();
    coordinator.commit(5);
    expect(coordinator.reserve(9, coordinator.beginObservation())).toBe(9);
  });
});
