import {
  erc20Abi,
  type Account,
  type Address,
  type Chain,
  type Client,
  type MaybePromise,
  type Transport,
} from "viem";
import { getBlock, readContract } from "viem/actions";

import { LiquidationReportQueue } from "./liquidationReportQueue";
import { withReadDeadline } from "./readDeadline";

/** Per-provider bound; the queue separately bounds each callback overall. */
const REPORT_PRICE_READ_TIMEOUT_MS = 3_000;

/** Same client view as `Pricer`; its EIP-1474 schema includes raw receipt reads. */
type ReportClient = Client<Transport, Chain, Account>;

export interface ReportPricer {
  price(client: ReportClient, asset: Address): MaybePromise<number | undefined>;
}

export interface LiquidationReportSettings {
  directory: string;
  botToken: string;
  chatId: string;
  pollIntervalMs?: number;
  timeoutMs?: number;
}

export interface LiquidationReportRuntime {
  /** Injected into the bot; forwards every submitted ACK, also while stopped. */
  readonly reporter: Pick<LiquidationReportQueue, "track">;
  start(): void;
  stop(): void;
  /** Stops sending, then waits for registered ACK persistence and any running pass. */
  stopAndSettle(): Promise<void>;
}

const isUsdPrice = (price: number | undefined): price is number =>
  typeof price === "number" && Number.isFinite(price) && price > 0;

/**
 * Live-only. The queue receives read closures only (never the wallet, nonce,
 * broadcaster, or config) and is stopped at once, so no report disk, HTTP, or
 * timer work happens before trading has started.
 */
export function createLiquidationReportRuntime(params: {
  settings: LiquidationReportSettings | undefined;
  liveTrading: boolean;
  client: ReportClient;
  pricers: readonly ReportPricer[] | undefined;
  wNative: Address;
}): LiquidationReportRuntime | undefined {
  const { settings, liveTrading, client, wNative } = params;
  if (!settings || !liveTrading) return undefined;
  const pricers = params.pricers ?? [];

  // Sequential fallback: thrown, timed-out, or non-finite/non-positive prices fall through.
  const priceUsd = async (asset: Address): Promise<number | undefined> => {
    for (const pricer of pricers) {
      try {
        const price = await withReadDeadline<number | undefined>(
          () => pricer.price(client, asset),
          REPORT_PRICE_READ_TIMEOUT_MS,
          "liquidation report price",
        );
        if (isUsdPrice(price)) return price;
      } catch {
        // Next provider.
      }
    }
    return undefined;
  };

  const queue = new LiquidationReportQueue({
    directory: settings.directory,
    botToken: settings.botToken,
    chatId: settings.chatId,
    pollIntervalMs: settings.pollIntervalMs,
    timeoutMs: settings.timeoutMs,
    // Raw JSON-RPC keeps Base fee extensions and the pending `null`.
    fetchReceipt: (hash) =>
      client.request({ method: "eth_getTransactionReceipt", params: [hash] }),
    fetchBlock: async (blockHash) => {
      const { hash, timestamp } = await getBlock(client, { blockHash });
      if (!hash) throw new Error("liquidation report block has no hash");
      return { hash, timestamp };
    },
    fetchTokenMetadata: async (token) => {
      const [decimals, symbol] = await Promise.all([
        readContract(client, { address: token, abi: erc20Abi, functionName: "decimals" }),
        readContract(client, { address: token, abi: erc20Abi, functionName: "symbol" }),
      ]);
      return { decimals, symbol };
    },
    // Current observation only: no historical claim and never a zero fallback.
    getUsdPrices:
      pricers.length === 0
        ? undefined
        : async (token) => {
            const loanPrice = priceUsd(token);
            const ethPrice =
              token.toLowerCase() === wNative.toLowerCase() ? loanPrice : priceUsd(wNative);
            const [loanUsd, ethUsd] = await Promise.all([loanPrice, ethPrice]);
            if (loanUsd === undefined || ethUsd === undefined) return undefined;
            return { loanUsd, ethUsd, observedAt: new Date().toISOString() };
          },
  });
  // The constructor does no I/O, but track() would drain while the queue runs.
  queue.stop();

  const inflight = new Set<Promise<void>>();
  const reporter: Pick<LiquidationReportQueue, "track"> = {
    track: (context) => {
      let pending: Promise<void>;
      try {
        pending = queue.track(context);
      } catch (error) {
        pending = Promise.reject(error);
      }
      inflight.add(pending);
      const release = () => {
        inflight.delete(pending);
      };
      // Explicit handlers on both paths: no derived promise can reject unhandled.
      void pending.then(release, release);
      return pending;
    },
  };

  return {
    reporter,
    start: () => queue.start(),
    stop: () => queue.stop(),
    stopAndSettle: async () => {
      try {
        queue.stop();
      } catch {
        // Settle anyway.
      }
      // stop + drainOnce alone is not a barrier for in-flight ACK persistence.
      while (inflight.size > 0) await Promise.allSettled([...inflight]);
      try {
        await queue.drainOnce();
      } catch {
        // The startup failure stays the actionable error.
      }
    },
  };
}

interface Stoppable {
  stop(): void;
}

/**
 * Starts trading, then reports. On any warm-up, controller, or report start
 * failure it stops trading and reports, settles registered ACK persistence and
 * the queue, then rethrows the original error for the caller's startup retry.
 * On success it returns the same controller; its `stop` stays synchronous and
 * stops the queue even when the controller's own stop throws.
 */
export async function startWithLiquidationReports<T extends Stoppable>(
  runtime: LiquidationReportRuntime | undefined,
  controller: T,
  start: () => Promise<void>,
): Promise<T> {
  try {
    await start();
    runtime?.start();
  } catch (error) {
    try {
      controller.stop();
    } catch {
      // Keep the startup failure as the rethrown error.
    }
    await runtime?.stopAndSettle();
    throw error;
  }
  if (runtime) {
    const reports = runtime;
    const target: Stoppable = controller;
    const stopTrading = target.stop.bind(target);
    target.stop = () => {
      try {
        stopTrading();
      } finally {
        reports.stop();
      }
    };
  }
  return controller;
}
