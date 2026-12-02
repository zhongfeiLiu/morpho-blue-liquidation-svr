import type { Account, Address, Chain, Client, Transport } from "viem";
import { afterEach, describe, expect, test, vi } from "vitest";

import { DefiLlamaPricer } from "../../src/defillama/index.js";

const ASSET = "0x1111111111111111111111111111111111111111" as Address;
const client = {
  chain: { name: "Base" },
} as Client<Transport, Chain, Account>;

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("DefiLlama request timeout", () => {
  test("passes a three-second timeout signal to fetch", async () => {
    const timeoutSignal = new AbortController().signal;
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(timeoutSignal);
    const fetchPrice = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          coins: {
            [`Base:${ASSET}`]: {
              decimals: 18,
              price: 42,
              symbol: "TEST",
              timestamp: 1,
            },
          },
        }),
        { status: 200 },
      ),
    );
    vi.stubGlobal("fetch", fetchPrice);

    await expect(new DefiLlamaPricer().price(client, ASSET)).resolves.toBe(42);

    expect(timeout).toHaveBeenCalledWith(3_000);
    expect(fetchPrice).toHaveBeenCalledWith(`https://coins.llama.fi/prices/current/Base:${ASSET}`, {
      signal: timeoutSignal,
    });
  });

  test("fails closed when the timed request rejects", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockRejectedValue(new DOMException("request timed out", "TimeoutError")),
    );

    await expect(new DefiLlamaPricer().price(client, ASSET)).resolves.toBeUndefined();
  });
});
