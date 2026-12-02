import { describe, expect, it } from "vitest";

import { ExecutionCancelledError, ExecutionLease } from "../../src/utils/executionLease.js";

describe("execution submission lease", () => {
  it("expires at the monotonic deadline even before the watchdog callback runs", () => {
    let now = 99;
    const lease = new ExecutionLease(100, () => now);
    lease.assertActive();
    expect(lease.safeToDetach).toBe(false);
    now = 100;
    expect(() => {
      lease.enterSubmission();
    }).toThrow(ExecutionCancelledError);
    expect(lease.cancelled).toBe(true);
    expect(lease.submissionStarted).toBe(false);
    expect(lease.safeToDetach).toBe(true);
  });

  it("never clears the sticky submission boundary when cancelled", () => {
    const lease = new ExecutionLease(Infinity);
    lease.setPhase("ranking");
    expect(lease.phase).toBe("ranking");
    lease.enterSubmission();
    lease.cancel("watchdog");
    expect(lease.submissionStarted).toBe(true);
    expect(lease.safeToDetach).toBe(false);
    expect(() => {
      lease.assertActive();
    }).toThrow("watchdog");
    expect(() => {
      lease.setPhase("broadcast");
    }).toThrow("watchdog");
  });

  it("revokes late read-only continuations before they can reserve or sign", () => {
    const lease = new ExecutionLease(Infinity);
    lease.cancel("superseded");
    expect(() => {
      lease.enterSubmission();
    }).toThrow("superseded");
    expect(lease.submissionStarted).toBe(false);
  });
});
