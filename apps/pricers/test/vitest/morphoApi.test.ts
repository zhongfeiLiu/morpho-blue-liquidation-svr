import { randomAddress } from "@morpho-org/test";
import { assert, describe, expect } from "vitest";

import { MorphoApi } from "../../src";
import { WBTC, USDC, USDC_BASE } from "../constants.js";
import { test } from "../setup.js";

describe("morpho api pricer", () => {
  const pricer = new MorphoApi();

  test.sequential("should test price", async ({ client }) => {
    const usdcPrice = await pricer.price(client, USDC);
    assert.isDefined(usdcPrice, "Morpho API must return a USDC price");
    expect(Math.abs(usdcPrice - 1)).toBeLessThan(0.1);
    expect(await pricer.price(client, USDC_BASE)).toBeUndefined();
    expect(await pricer.price(client, WBTC)).toBeGreaterThan(0);
    expect(await pricer.price(client, randomAddress(1))).toBeUndefined();
  });
});
