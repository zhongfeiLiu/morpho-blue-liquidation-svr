import { assert, describe, expect, beforeEach } from "vitest";

import { DefiLlamaPricer } from "../../src";
import { WBTC, USDC, WETH, USDC_BASE } from "../constants.js";
import { test } from "../setup.js";

describe("defillama pricer", () => {
  let pricer: DefiLlamaPricer;

  beforeEach(() => {
    pricer = new DefiLlamaPricer();
  });

  test("should test price", async ({ client }) => {
    expect(await pricer.price(client, USDC_BASE)).toBe(undefined);
    const wethPrice = await pricer.price(client, WETH);
    const wbtcPrice = await pricer.price(client, WBTC);
    assert.isDefined(wethPrice, "DefiLlama must return a WETH price");
    assert.isDefined(wbtcPrice, "DefiLlama must return a WBTC price");
    expect(Math.floor(Math.log10(wethPrice))).toBeCloseTo(3);
    expect(Math.log10(wbtcPrice)).toBeGreaterThan(4);
    expect(await pricer.price(client, USDC)).toBeCloseTo(1, 3);
  });
});
