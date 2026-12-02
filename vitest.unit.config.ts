import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: [
      "apps/client/test/vitest/*.test.ts",
      "apps/data-providers/test/unit/*.test.ts",
      "apps/liquidity-venues/test/vitest/uniswapV3DirectSafety.test.ts",
      "apps/liquidity-venues/test/vitest/uniswapV3Selection.test.ts",
      "apps/pricers/test/vitest/uniswapV3Price.test.ts",
    ],
    exclude: ["**/deployExecutor.test.ts"],
    setupFiles: ["vitest.unit.setup.ts"],
    testTimeout: 10_000,
    hookTimeout: 10_000,
  },
});
