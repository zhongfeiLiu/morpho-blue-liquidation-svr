import { bytecode, executorAbi } from "executooor-viem";
import { type Address, type WalletClient } from "viem";
import { waitForTransactionReceipt } from "viem/actions";

export const deploy = async (client: WalletClient, account: Address) => {
  const hash = await client.deployContract({
    abi: executorAbi,

    account: client.account!,
    bytecode,
    args: [account],
    chain: client.chain,
  });
  console.log(`Executor deployment submitted on ${client.chain?.id}: ${hash}`);

  const tx = await waitForTransactionReceipt(client, { hash });
  if (tx.status !== "success" || !tx.contractAddress) {
    throw new Error(`Executor deployment failed: tx=${hash} status=${tx.status}`);
  }

  console.log(
    `Executor deployed on ${client.chain?.id} at ${tx.contractAddress}: tx=${hash} block=${tx.blockNumber}`,
  );

  return tx.contractAddress;
};
