export class ExecutionCancelledError extends Error {
  constructor(reason = "liquidation execution cancelled") {
    super(reason);
    this.name = "ExecutionCancelledError";
  }
}

/**
 * Revocable permission to submit, not merely a timeout on awaiting a promise.
 * Detached read-only work must check this lease again before entering the
 * nonce/sign/broadcast section. Once that section has started, the runner must
 * retain its single-flight lock until the whole operation actually settles.
 */
export class ExecutionLease {
  private cancellationReason?: string;
  private enteredSubmission = false;
  private currentPhase = "preparation";

  constructor(
    private readonly deadlineAt: number,
    private readonly clock: () => number = () => performance.now(),
  ) {}

  get cancelled() {
    return this.cancellationReason !== undefined;
  }

  get submissionStarted() {
    return this.enteredSubmission;
  }

  get phase() {
    return this.currentPhase;
  }

  setPhase(phase: string) {
    this.assertActive();
    this.currentPhase = phase;
  }

  get safeToDetach() {
    return this.cancelled && !this.enteredSubmission;
  }

  cancel(reason = "liquidation execution cancelled") {
    this.cancellationReason ??= reason;
  }

  assertActive() {
    if (this.clock() >= this.deadlineAt) {
      this.cancel("liquidation execution deadline exceeded; no further submission permitted");
    }
    if (this.cancellationReason !== undefined) {
      throw new ExecutionCancelledError(this.cancellationReason);
    }
  }

  enterSubmission() {
    // No await is allowed between the final active check and marking this sticky
    // boundary: cancellation must never misclassify signing work as read-only.
    this.assertActive();
    this.enteredSubmission = true;
    this.currentPhase = "submission";
  }
}
