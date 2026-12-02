import { describe, expect, it } from "vitest";

import { conciseError } from "../../src/utils/conciseError";

describe("conciseError", () => {
  it("prefers provider short messages", () => {
    expect(
      conciseError({
        shortMessage: "HTTP request failed.",
        message: "https://base-mainnet.g.alchemy.com/v2/secret-key",
      }),
    ).toBe("HTTP request failed.");
  });

  it("redacts API keys embedded in RPC URLs", () => {
    expect(
      conciseError(
        new Error("failed at wss://base-mainnet.g.alchemy.com/v2/secret-key (retrying)"),
      ),
    ).toBe("failed at wss://base-mainnet.g.alchemy.com/v2/<redacted> (retrying)");
  });
});
