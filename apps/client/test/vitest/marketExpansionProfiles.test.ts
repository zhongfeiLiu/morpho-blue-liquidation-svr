import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";

import { getMarketMaxRepayUsd, runtimeSafetyConfig } from "@morpho-blue-liquidation-bot/config";
import { afterEach, describe, expect, it, vi } from "vitest";

const ORIGINAL = [
  "0x8793cf302b8ffd655ab97bd1c695dbd967807e8367a65cb2f4edaf1380ba1bda",
  "0x9103c3b4e834476c9a62ea009ba2c884ee42e94e6e314a26f04d312434191836",
] as const;
const KTA = "0x6b52694164c1c86d6e834b05b8d35eb5d178ca2587a059143ac8b159a4dcf225";
const DOGE = "0x73527ddd796e6d4f48387adaae36f6f3d49d606d7f2a15eb0c931416a58875d8";

describe("non-secret market expansion overlays", () => {
  afterEach(() => vi.unstubAllEnvs());

  it.each(["base-kta", "base-expanded"])("validates %s without enabling a signer", (name) => {
    // Explicit candidate file only: never read the project's or runtime's .env.
    const profile = parseEnv(readFileSync(`ops/candidates/${name}.env`, "utf8")) as Record<
      string,
      string
    >;
    expect(Object.keys(profile).some((key) => /PRIVATE|SECRET|RPC_URL|EXECUTOR/.test(key))).toBe(
      false,
    );
    for (const [key, value] of Object.entries(profile)) vi.stubEnv(key, value);
    const safety = runtimeSafetyConfig(8453);
    expect(safety.liveTrading).toBe(false);
    expect(safety.marketIds).toEqual(
      name === "base-kta" ? [...ORIGINAL, KTA] : [...ORIGINAL, KTA, DOGE],
    );
    expect(safety.maxRepayUsd).toBe(2500);
    expect(safety.maxGasUsd).toBe(2);
    expect(safety.minNetProfitUsd).toBe(0);
    expect(safety.allowedAssets).toHaveLength(name === "base-kta" ? 4 : 5);
    expect(getMarketMaxRepayUsd(safety, KTA)).toBe(2500);
    for (const id of ORIGINAL) expect(getMarketMaxRepayUsd(safety, id)).toBe(2500);
    if (name === "base-expanded") expect(getMarketMaxRepayUsd(safety, DOGE)).toBe(10);
    else expect(safety.marketMaxRepayUsd).toEqual({});
    expect(Number(profile.FLASHBLOCKS_MAX_CANDIDATES)).toBe(safety.marketIds.length * 25);
    expect(profile.HEALTH_SERVER_HOST).toBe("127.0.0.1");
    expect(profile.HEALTH_SERVER_PORT).toBe("39002");
  });
});
