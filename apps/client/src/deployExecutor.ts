import { BASE_CHAIN_ID, chainConfigs } from "@morpho-blue-liquidation-bot/config";
import dotenv from "dotenv";
import { createWalletClient, type Hex, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";

import { conciseError } from "./utils/conciseError.js";
import { deploy } from "./utils/deploy-executor.js";

async function run() {
  dotenv.config();

  const config = chainConfigs[BASE_CHAIN_ID];
  if (!config) throw new Error(`Base config for chainId ${BASE_CHAIN_ID} is not set`);

  const chain = config.chain;
  const rpcUrl = process.env[`RPC_URL_${BASE_CHAIN_ID}`] ?? chain.rpcUrls.default.http[0];
  const privateKey = process.env[`LIQUIDATION_PRIVATE_KEY_${BASE_CHAIN_ID}`];

  if (!rpcUrl) {
    throw new Error(`RPC_URL_${BASE_CHAIN_ID} is not set`);
  }
  if (!privateKey) {
    throw new Error(`LIQUIDATION_PRIVATE_KEY_${BASE_CHAIN_ID} is not set`);
  }

  const account = privateKeyToAccount(privateKey as Hex);
  const client = createWalletClient({
    chain,
    transport: http(rpcUrl),
    account,
  });

  await deploy(client, account.address);
}

void run().catch((error: unknown) => {
  console.error(`Executor deployment failed: ${conciseError(error)}`);
  process.exitCode = 1;
});
