import {
  createPublicClient,
  http,
  keccak256,
  type Chain,
  type Hash,
  type TransactionSerialized,
} from "viem";
import { sendRawTransaction } from "viem/actions";

export interface BroadcastResult {
  hash: Hash;
  endpointIndex: number;
  latencyMs: number;
}

function nowMs() {
  return Number(process.hrtime.bigint()) / 1_000_000;
}

export async function firstSuccessfulBroadcast(
  attempts: (() => Promise<Hash>)[],
): Promise<BroadcastResult> {
  if (attempts.length === 0) throw new Error("At least one broadcast endpoint is required");

  const startedAt = nowMs();
  return Promise.any(
    attempts.map(async (attempt, endpointIndex) => ({
      hash: await attempt(),
      endpointIndex,
      latencyMs: nowMs() - startedAt,
    })),
  ).catch((error: unknown) => {
    if (error instanceof AggregateError) {
      const messages = error.errors.map((item) =>
        item instanceof Error ? item.message : String(item),
      );
      throw new Error(`All broadcast endpoints rejected the transaction: ${messages.join(" | ")}`);
    }
    throw error;
  });
}

/**
 * Submits one signed byte string to every configured RPC. This does not create
 * duplicate transactions: identical signed bytes have an identical hash.
 */
export class MultiRpcBroadcaster {
  private readonly clients;

  constructor(chain: Chain, rpcUrls: string[], timeoutMs: number) {
    const uniqueUrls = [...new Set(rpcUrls)];
    if (uniqueUrls.length === 0) throw new Error("At least one broadcast RPC URL is required");

    this.clients = uniqueUrls.map((rpcUrl) =>
      createPublicClient({
        chain,
        transport: http(rpcUrl, {
          retryCount: 0,
          timeout: timeoutMs,
        }),
      }),
    );
  }

  async broadcast(serializedTransaction: TransactionSerialized) {
    const expectedHash = keccak256(serializedTransaction);
    return firstSuccessfulBroadcast(
      this.clients.map((client) => async () => {
        try {
          const hash = await sendRawTransaction(client, { serializedTransaction });
          // The hash is fixed by the signed bytes. An endpoint answering with a
          // different one is not reporting our transaction, and accepting it
          // would leave the receipt watcher tracking a hash that never lands.
          if (hash !== expectedHash) {
            throw new Error(
              `endpoint returned hash ${hash} for a transaction whose signed bytes hash to ${expectedHash}`,
            );
          }
          return hash;
        } catch (error) {
          const message = error instanceof Error ? error.message.toLowerCase() : String(error);
          if (
            message.includes("already known") ||
            // Word boundaries matter: a plain substring check would also swallow
            // "unknown transaction", which is a rejection, not an acceptance.
            /\bknown transaction\b/.test(message) ||
            message.includes("already imported")
          ) {
            return expectedHash;
          }
          throw error;
        }
      }),
    );
  }

  get endpointCount() {
    return this.clients.length;
  }
}
