import { BASE_CHAIN_ID, chainConfig } from "@morpho-blue-liquidation-bot/config";
import { createDataProviders } from "@morpho-blue-liquidation-bot/data-providers";

import { startHealthServer } from "./health";
import { conciseError } from "./utils/conciseError";
import { installResilientConsole } from "./utils/resilientConsole";
import { runStartupSequence } from "./utils/startupRetry";

import { launchBot } from ".";

// A full disk must cost log lines, never the trading process.
installResilientConsole();

let fatalExitScheduled = false;
function failClosed(label: string, reason: unknown) {
  if (fatalExitScheduled) return;
  fatalExitScheduled = true;
  console.error(`${label}: ${conciseError(reason)}`);
  // An uncaught exception leaves Node state undefined. Let launchd restart the
  // standalone bundle instead of keeping a falsely healthy trading process.
  setTimeout(() => process.exit(1), 50);
}

process.on("unhandledRejection", (reason) => {
  failClosed("Unhandled rejection", reason);
});

process.on("uncaughtException", (error) => {
  failClosed("Uncaught exception", error);
});

async function run() {
  // Fail fast: this executable intentionally supports Base only and never scans
  // other configured chains for credentials.
  const config = chainConfig(BASE_CHAIN_ID);
  await runStartupSequence({
    launch: async () => {
      const providersByChain = await createDataProviders(config.dataProvider, [BASE_CHAIN_ID]);
      const dataProvider = providersByChain.get(BASE_CHAIN_ID);
      if (!dataProvider) throw new Error(`No data provider for Base (${BASE_CHAIN_ID})`);
      await launchBot(config, dataProvider);
    },
    startHealthServer,
    onRetry: (error, consecutiveFailure, delayMs) => {
      console.warn(
        `[启动重试] consecutiveFailures=${consecutiveFailure} delayMs=${delayMs}: ${conciseError(error)}`,
      );
    },
    onHealthServerError: (error) => {
      console.error(`[健康服务] 启动失败，交易主循环继续运行: ${conciseError(error)}`);
    },
  });
}

void run().catch((error: unknown) => {
  failClosed("Startup failed", error);
});
