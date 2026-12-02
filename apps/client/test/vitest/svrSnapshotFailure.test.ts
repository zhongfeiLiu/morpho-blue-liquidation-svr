import { HttpRequestError } from "viem";
import { describe, expect, it } from "vitest";

import { classifySnapshotFailure, snapshotBackoff } from "../../src/svr/snapshotFailure.js";

const now = Date.parse("2026-10-30T10:00:00Z");
const http = (status: number, value?: string) =>
  new HttpRequestError({
    status,
    headers: new Headers(value ? { "retry-after": value } : {}),
    url: "https://user:secret.invalid/private-key",
    body: { signature: "0xDEADBEEF" },
    details: "sensitive response",
  });
describe("safe snapshot diagnosis and bounded timestamp retry policy", () => {
  it("finds HTTP429 under contract wrappers without leaking their sensitive metadata", () => {
    const error = Object.assign(
      new Error("private-url", {
        cause: Object.assign(new Error("private-call", { cause: http(429, "4") }), {
          name: "CallExecutionError",
        }),
      }),
      { name: "ContractFunctionExecutionError" },
    );
    const detail = classifySnapshotFailure(error, now);
    expect(detail).toEqual({
      reason: "ContractFunctionExecutionError",
      kind: "rate-limited",
      causes: ["ContractFunctionExecutionError", "CallExecutionError", "HttpRequestError"],
      status: 429,
      retryAfterMs: 4000,
    });
    expect(JSON.stringify(detail)).not.toMatch(/secret|private|DEADBEEF|sensitive|https/);
  });
  it.each(["5", "1.5", "Fri, 30 Oct 2026 10:02:00 GMT"])(
    "honors valid Retry-After %s without any sleep or timer",
    (value) => {
      const failure = classifySnapshotFailure(http(429, value), now);
      const expected = value === "5" ? 5000 : value === "1.5" ? 2000 : 120000;
      expect(snapshotBackoff(failure, 1, now, now + 604800000).backoffMs).toBe(expected);
    },
  );
  it.each(["junk", "-5", "Infinity", "1e1000", "https://do-not-log.invalid"])(
    "ignores malformed Retry-After %s",
    (value) => {
      const failure = classifySnapshotFailure(http(429, value), now);
      expect(failure.retryAfterMs).toBeUndefined();
      expect(snapshotBackoff(failure, 1, now, now + 60000).backoffMs).toBe(2000);
      expect(JSON.stringify(failure)).not.toContain(value);
    },
  );
  it("uses gradual 1/2/4/8/10s network delay and 2/4/8/10s throttling delay", () => {
    const network = classifySnapshotFailure(http(503), now);
    const limited = classifySnapshotFailure(http(429), now);
    expect(
      [1, 2, 3, 4, 5, 99].map((n) => snapshotBackoff(network, n, now, now + 60000).backoffMs),
    ).toEqual([1000, 2000, 4000, 8000, 10000, 10000]);
    expect(
      [1, 2, 3, 4, 5].map((n) => snapshotBackoff(limited, n, now, now + 60000).backoffMs),
    ).toEqual([2000, 4000, 8000, 10000, 10000]);
  });
  it("does not turn a genuine revert, data error, or unknown error into a transient retry", () => {
    for (const error of [
      Object.assign(new Error("private revert"), { name: "ContractFunctionRevertedError" }),
      new Error("oracle-market-mapping-changed"),
      new Error("unknown"),
    ]) {
      expect(snapshotBackoff(classifySnapshotFailure(error), 3, now, now + 60000).backoffMs).toBe(
        0,
      );
    }
  });
  it("bounds recursion and never emits an arbitrary error name or message", () => {
    const e = {
      name: "privateNameAndToken",
      message: "privateMessageAndToken",
      cause: undefined as unknown,
    };
    e.cause = e;
    expect(classifySnapshotFailure(e)).toEqual({
      reason: "Error",
      kind: "unknown",
      causes: ["Error"],
    });
  });
});
