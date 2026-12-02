import { erc20Abi, type Address, type Hex } from "viem";
import { getBlock, readContract } from "viem/actions";
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest";

import type { LiquidationBotInputs } from "../../src/bot";
import { launchBot } from "../../src/index";
import type {
  LiquidationReportQueueOptions,
  SubmittedLiquidation,
} from "../../src/utils/liquidationReportQueue";

const h = vi.hoisted(() => {
  class FakeQueue {
    readonly start = vi.fn(() => {
      s.events.push("queue.start");
      if (s.queueStartError) throw s.queueStartError;
    });
    readonly stop = vi.fn(() => {
      s.events.push("queue.stop");
    });
    readonly drainOnce = vi.fn(async () => {
      s.events.push("queue.drain");
    });
    readonly track = vi.fn((context: SubmittedLiquidation): Promise<void> => s.track(context));
    constructor(readonly options: LiquidationReportQueueOptions) {
      s.events.push("queue.new");
      s.queues.push(this);
    }
  }
  // One stand-in for both FlashblocksRaceRunner and StandardBlockWatcher.
  class FakeController {
    readonly start = vi.fn(() => {
      s.events.push("controller.start");
      s.onStart?.();
      if (s.startError) throw s.startError;
    });
    stop = vi.fn(() => {
      s.events.push("controller.stop");
      if (s.stopError) throw s.stopError;
    });
    readonly snapshot = vi.fn(() => ({ running: true }));
    constructor() {
      s.controllers.push(this);
    }
  }
  const s = {
    FakeQueue,
    FakeController,
    events: [] as string[],
    bots: [] as LiquidationBotInputs[],
    queues: [] as FakeQueue[],
    controllers: [] as FakeController[],
    pricers: [] as { price: Mock<(client: unknown, asset: Address) => unknown> }[],
    priceImpls: {} as Record<string, (asset: Address) => unknown>,
    startError: undefined as Error | undefined,
    stopError: undefined as Error | undefined,
    queueStartError: undefined as Error | undefined,
    onStart: undefined as (() => void) | undefined,
    track: vi.fn(async (_context: SubmittedLiquidation): Promise<void> => undefined),
    warm: vi.fn(async () => {
      s.events.push("warm");
    }),
    client: {
      account: { address: "0x00000000000000000000000000000000000000e0" as Address },
      request: vi.fn(),
    },
  };
  return s;
});

vi.mock("viem", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  createPublicClient: vi.fn(() => ({})),
  createWalletClient: vi.fn(() => h.client),
}));
vi.mock("viem/accounts", () => ({ privateKeyToAccount: vi.fn(() => h.client.account) }));
vi.mock("viem/actions", () => ({
  getBalance: vi.fn(async () => 1n),
  getBlock: vi.fn(),
  getCode: vi.fn(async () => "0x01"),
  readContract: vi.fn(),
  watchBlocks: vi.fn(() => () => undefined),
}));
vi.mock("@morpho-blue-liquidation-bot/config", () => ({
  BASE_CHAIN_ID: 8453,
  DEFAULT_FLASHBLOCKS_SCAN_DUAL_READ: false,
  DEFAULT_FLASHBLOCKS_SECONDARY_READ_TIMEOUT_MS: 1_000,
  MARKETS_FETCHING_COOLDOWN_PERIOD: 1,
  POSITION_LIQUIDATION_COOLDOWN_ENABLED: false,
  POSITION_LIQUIDATION_COOLDOWN_PERIOD: 1,
}));
vi.mock("@morpho-blue-liquidation-bot/liquidity-venues", () => ({ createLiquidityVenue: vi.fn() }));
vi.mock("@morpho-blue-liquidation-bot/pricers", () => ({
  createPricer: vi.fn((name: string) => {
    const pricer = {
      price: vi.fn((_client: unknown, asset: Address) => h.priceImpls[name]?.(asset)),
    };
    h.pricers.push(pricer);
    return pricer;
  }),
}));
vi.mock("../../src/bot", () => ({
  LiquidationBot: class {
    readonly warmFastPath = h.warm;
    readonly run = vi.fn();
    constructor(inputs: LiquidationBotInputs) {
      h.events.push("bot.new");
      h.bots.push(inputs);
    }
  },
}));
vi.mock("../../src/flashblocks", () => ({
  FlashblocksRaceRunner: h.FakeController,
  PendingCandidateScanner: class {},
}));
vi.mock("../../src/utils/standardBlockWatcher", () => ({ StandardBlockWatcher: h.FakeController }));
vi.mock("../../src/utils/liquidationReportQueue", () => ({ LiquidationReportQueue: h.FakeQueue }));
vi.mock("../../src/health", () => ({ setHealthProbe: vi.fn() }));
vi.mock("../../src/utils/cooldownMechanisms", () => ({
  MarketsFetchingCooldownMechanism: class {},
  PositionLiquidationCooldownMechanism: class {},
}));
vi.mock("../../src/utils/pendingFreshness", () => ({ PendingHeadTracker: class {} }));
vi.mock("../../src/utils/providerQuotaCircuit", () => ({
  ProviderQuotaCircuit: class {},
  quotaAwareHttp: vi.fn(),
}));
vi.mock("../../src/utils/rpcFetchDeadline", () => ({ createRpcFetchWithBodyDeadline: vi.fn() }));
vi.mock("../../src/utils/rpcObservability", () => ({
  isProviderQuotaReady: vi.fn(() => true),
  rpcEndpointHost: vi.fn(() => "host"),
}));

const TOKEN: Address = "0x00000000000000000000000000000000000000a1";
const WNATIVE: Address = "0x4200000000000000000000000000000000000006";
const HASH: Hex = `0x${"11".repeat(32)}`;
const BLOCK: Hex = `0x${"22".repeat(32)}`;
const CONTEXT = { hash: HASH, loanToken: TOKEN } as SubmittedLiquidation;
const dataProvider = {} as Parameters<typeof launchBot>[1];

const buildConfig = ({
  flashblocks = false,
  liveTrading = true,
  reports = true,
  pricers = ["good"],
}: { flashblocks?: boolean; liveTrading?: boolean; reports?: boolean; pricers?: string[] } = {}) =>
  ({
    chainId: 8453,
    chain: { name: "Base", rpcUrls: { default: { http: ["https://fallback.invalid"] } } },
    rpcUrl: "https://rpc.invalid",
    liquidationPrivateKey: "0x01",
    executorAddress: "0x00000000000000000000000000000000000000c1",
    wNative: WNATIVE,
    vaultWhitelist: [],
    additionalMarketsWhitelist: [],
    liquidityVenues: [],
    pricers,
    useFlashbots: false,
    safety: { liveTrading, allowedAssets: [] },
    flashblocks: {
      enabled: flashblocks,
      wsSubscription: "httpPolling",
      scanDualRead: false,
      broadcastRpcUrls: [],
    },
    liquidationReports: reports
      ? {
          directory: "unused-report-dir",
          botToken: "test-token",
          chatId: "test-chat",
          pollIntervalMs: 1_000,
          timeoutMs: 5_000,
        }
      : undefined,
  }) as unknown as Parameters<typeof launchBot>[0];

describe("launchBot liquidation report wiring", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    for (const list of [h.events, h.bots, h.queues, h.controllers, h.pricers]) list.length = 0;
    h.priceImpls = {};
    h.startError = h.stopError = h.queueStartError = undefined;
    h.onStart = undefined;
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([false, true])(
    "starts reports only after trading; stop always stops them (flashblocks=%s)",
    async (flashblocks) => {
      const controller = await launchBot(buildConfig({ flashblocks }), dataProvider);
      expect(h.queues).toHaveLength(1);
      const queue = h.queues[0]!;
      // Stopped before bot injection; started only after warm-up and trading start.
      expect(h.events).toEqual([
        "queue.new",
        "queue.stop",
        "bot.new",
        "warm",
        "controller.start",
        "queue.start",
      ]);
      // Report settings and read closures only: no wallet, account, or config.
      expect(Object.keys(queue.options).sort()).toEqual([
        "botToken",
        "chatId",
        "directory",
        "fetchBlock",
        "fetchReceipt",
        "fetchTokenMetadata",
        "getUsdPrices",
        "pollIntervalMs",
        "timeoutMs",
      ]);
      expect(queue.options).toMatchObject({
        directory: "unused-report-dir",
        botToken: "test-token",
        chatId: "test-chat",
        pollIntervalMs: 1_000,
        timeoutMs: 5_000,
      });
      expect(controller).toBe(h.controllers[0]);
      expect(controller.snapshot()).toEqual({ running: true });
      await expect(h.bots[0]!.liquidationReporter!.track(CONTEXT)).resolves.toBeUndefined();
      expect(queue.track).toHaveBeenCalledWith(CONTEXT);

      h.stopError = new Error("controller stop failed");
      expect(() => controller.stop()).toThrow("controller stop failed");
      expect(h.events.slice(-2)).toEqual(["controller.stop", "queue.stop"]);
    },
  );

  it.each([
    { reports: false, liveTrading: true },
    { reports: true, liveTrading: false },
  ])("constructs no report runtime (reports=$reports live=$liveTrading)", async (options) => {
    const controller = await launchBot(buildConfig(options), dataProvider);
    expect(h.queues).toHaveLength(0);
    expect(h.bots[0]!.liquidationReporter).toBeUndefined();
    expect(vi.isMockFunction(controller.stop)).toBe(true);
    expect(h.events).toEqual(["bot.new", "warm", "controller.start"]);
  });

  it.each([
    { stage: "warm", flashblocks: false },
    { stage: "start", flashblocks: true },
    { stage: "queue.start", flashblocks: true },
  ])(
    "cleans up a $stage failure and retries without an orphan queue (flashblocks=$flashblocks)",
    async ({ stage, flashblocks }) => {
      const failure = new Error(`${stage} failed`);
      if (stage === "warm") h.warm.mockRejectedValueOnce(failure);
      if (stage === "start") h.startError = failure;
      if (stage === "queue.start") h.queueStartError = failure;
      await expect(launchBot(buildConfig({ flashblocks }), dataProvider)).rejects.toBe(failure);
      expect(h.events.slice(-3)).toEqual(["controller.stop", "queue.stop", "queue.drain"]);

      h.startError = h.queueStartError = undefined;
      await launchBot(buildConfig({ flashblocks }), dataProvider);
      expect(h.queues).toHaveLength(2);
      expect(h.queues[0]!.start).toHaveBeenCalledTimes(stage === "queue.start" ? 1 : 0);
      expect(h.queues[1]!.start).toHaveBeenCalledTimes(1);
      expect(h.events.slice(-1)).toEqual(["queue.start"]);
    },
  );

  it("waits for in-flight ACK persistence before rethrowing a startup failure", async () => {
    let failPersist: (error: Error) => void = () => undefined;
    h.track.mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          failPersist = reject;
        }),
    );
    const failure = new Error("start failed");
    h.startError = failure;
    h.onStart = () => {
      void h.bots[0]!.liquidationReporter!.track(CONTEXT);
    };
    const outcome = launchBot(buildConfig({ flashblocks: true }), dataProvider).then(
      () => "resolved",
      (error: unknown) => error,
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(h.events.slice(-2)).toEqual(["controller.stop", "queue.stop"]);

    // A failing persist still releases the barrier, without an unhandled rejection.
    failPersist(new Error("disk full"));
    await expect(outcome).resolves.toBe(failure);
    expect(h.events.slice(-1)).toEqual(["queue.drain"]);
  });

  it("reads raw receipts, block identity and ERC20 metadata via the execution client", async () => {
    await launchBot(buildConfig(), dataProvider);
    const { fetchReceipt, fetchBlock, fetchTokenMetadata } = h.queues[0]!.options;

    const raw = { status: "0x1", l1Fee: "0x2a", l1GasUsed: "0x10" };
    h.client.request.mockResolvedValueOnce(raw).mockResolvedValueOnce(null);
    await expect(fetchReceipt(HASH)).resolves.toBe(raw);
    await expect(fetchReceipt(HASH)).resolves.toBeNull();
    expect(h.client.request).toHaveBeenCalledWith({
      method: "eth_getTransactionReceipt",
      params: [HASH],
    });

    vi.mocked(getBlock)
      .mockResolvedValueOnce({ hash: BLOCK, timestamp: 9n, number: 1n } as never)
      .mockResolvedValueOnce({ hash: null, timestamp: 9n } as never);
    await expect(fetchBlock(BLOCK)).resolves.toEqual({ hash: BLOCK, timestamp: 9n });
    await expect(fetchBlock(BLOCK)).rejects.toThrow("no hash");
    expect(getBlock).toHaveBeenCalledWith(h.client, { blockHash: BLOCK });

    vi.mocked(readContract).mockImplementation((async (
      _client: unknown,
      { functionName }: { functionName: string },
    ) => (functionName === "decimals" ? 6 : "USDC")) as never);
    await expect(fetchTokenMetadata(TOKEN)).resolves.toEqual({ decimals: 6, symbol: "USDC" });
    for (const functionName of ["decimals", "symbol"]) {
      expect(readContract).toHaveBeenCalledWith(h.client, {
        address: TOKEN,
        abi: erc20Abi,
        functionName,
      });
    }
  });

  it("prices by sequential fallback, 3s per provider, finite positive pairs only", async () => {
    h.priceImpls = {
      hang: () => new Promise(() => undefined),
      throws: () => {
        throw new Error("pricer down");
      },
      invalid: (asset) => (asset === TOKEN ? 0 : Number.NaN),
      good: (asset) => (asset === TOKEN ? 1.001 : 3_000),
    };
    await launchBot(buildConfig({ pricers: ["hang", "throws", "invalid", "good"] }), dataProvider);
    const getUsdPrices = h.queues[0]!.options.getUsdPrices!;
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-02T03:04:05.000Z"));

    let result: unknown = "pending";
    const priced = getUsdPrices(TOKEN).then((value) => {
      result = value;
    });
    await vi.advanceTimersByTimeAsync(2_999);
    expect(result).toBe("pending");
    await vi.advanceTimersByTimeAsync(1);
    await priced;
    expect(result).toEqual({
      loanUsd: 1.001,
      ethUsd: 3_000,
      observedAt: "2026-01-02T03:04:08.000Z",
    });
    expect(h.pricers.map(({ price }) => price.mock.calls.length)).toEqual([2, 2, 2, 2]);
    expect(h.pricers[3]!.price).toHaveBeenCalledWith(h.client, WNATIVE);

    h.priceImpls.good = (asset) => (asset === TOKEN ? 1 : Number.POSITIVE_INFINITY);
    const missing = getUsdPrices(TOKEN);
    await vi.advanceTimersByTimeAsync(3_000);
    await expect(missing).resolves.toBeUndefined();
  });
});
