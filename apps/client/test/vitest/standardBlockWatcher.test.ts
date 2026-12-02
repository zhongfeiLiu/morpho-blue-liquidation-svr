import { afterEach, describe, expect, it, vi } from "vitest";

import {
  type BlockWatchCallbacks,
  StandardBlockWatcher,
} from "../../src/utils/standardBlockWatcher.js";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

describe("standard block watcher", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps exactly one viem watcher across repeated polling errors", async () => {
    vi.useFakeTimers();
    let callbacks: BlockWatchCallbacks | undefined;
    const subscribe = vi.fn((nextCallbacks: BlockWatchCallbacks) => {
      callbacks = nextCallbacks;
      return vi.fn();
    });
    const run = vi.fn(async () => {});
    const logger = { log: vi.fn(), error: vi.fn() };
    const watcher = new StandardBlockWatcher({
      logTag: "[test] ",
      blockInterval: 1,
      subscribe,
      run,
      heartbeatIntervalMs: 0,
      logger,
    });

    watcher.start();
    for (let index = 0; index < 100; index++) {
      callbacks?.onError(new Error("temporary timeout"));
    }
    await vi.runAllTimersAsync();

    expect(subscribe).toHaveBeenCalledTimes(1);
    expect(subscribe.mock.results[0]?.value).not.toHaveBeenCalled();
    expect(watcher.snapshot()).toMatchObject({
      activeWatchers: 1,
      pollingErrors: 100,
      consecutivePollingErrors: 100,
    });
    expect(logger.error).toHaveBeenCalledTimes(1);

    callbacks?.onBlock();
    await vi.waitFor(() => {
      expect(run).toHaveBeenCalledTimes(1);
    });
    expect(watcher.snapshot().consecutivePollingErrors).toBe(0);

    watcher.stop();
  });

  it("does not run overlapping scans and releases the gate after completion", async () => {
    let callbacks: BlockWatchCallbacks | undefined;
    const firstRun = deferred();
    const run = vi
      .fn<() => Promise<void>>()
      .mockImplementationOnce(() => firstRun.promise)
      .mockResolvedValue(undefined);
    const watcher = new StandardBlockWatcher({
      logTag: "[test] ",
      blockInterval: 1,
      subscribe: (nextCallbacks) => {
        callbacks = nextCallbacks;
        return vi.fn();
      },
      run,
      heartbeatIntervalMs: 0,
      logger: { log: vi.fn(), error: vi.fn() },
    });

    watcher.start();
    callbacks?.onBlock();
    callbacks?.onBlock();

    expect(run).toHaveBeenCalledTimes(1);
    expect(watcher.snapshot().overlappingRunsSkipped).toBe(1);

    firstRun.resolve();
    await vi.waitFor(() => {
      expect(watcher.snapshot().runsSucceeded).toBe(1);
    });
    callbacks?.onBlock();
    await vi.waitFor(() => {
      expect(run).toHaveBeenCalledTimes(2);
    });

    watcher.stop();
  });

  it("unsubscribes on stop and ignores stale callbacks", async () => {
    let callbacks: BlockWatchCallbacks | undefined;
    const unwatch = vi.fn();
    const run = vi.fn(async () => {});
    const watcher = new StandardBlockWatcher({
      logTag: "[test] ",
      blockInterval: 1,
      subscribe: (nextCallbacks) => {
        callbacks = nextCallbacks;
        return unwatch;
      },
      run,
      heartbeatIntervalMs: 0,
      logger: { log: vi.fn(), error: vi.fn() },
    });

    watcher.start();
    watcher.stop();
    callbacks?.onBlock();
    callbacks?.onError(new Error("stale"));
    await Promise.resolve();

    expect(unwatch).toHaveBeenCalledTimes(1);
    expect(run).not.toHaveBeenCalled();
    expect(watcher.snapshot()).toMatchObject({
      activeWatchers: 0,
      blocksSeen: 0,
      pollingErrors: 0,
    });
  });

  it("ignores callbacks from a stopped generation after restart", async () => {
    const generations: BlockWatchCallbacks[] = [];
    const run = vi.fn(async () => {});
    const watcher = new StandardBlockWatcher({
      logTag: "[test] ",
      blockInterval: 1,
      subscribe: (callbacks) => {
        generations.push(callbacks);
        return vi.fn();
      },
      run,
      heartbeatIntervalMs: 0,
      logger: { log: vi.fn(), error: vi.fn() },
    });

    watcher.start();
    watcher.start();
    expect(generations).toHaveLength(1);
    watcher.stop();
    watcher.start();
    expect(generations).toHaveLength(2);

    generations[0]?.onBlock();
    generations[0]?.onError(new Error("stale"));
    await Promise.resolve();

    expect(run).not.toHaveBeenCalled();
    expect(watcher.snapshot()).toMatchObject({
      blocksSeen: 0,
      pollingErrors: 0,
    });

    generations[1]?.onBlock();
    await vi.waitFor(() => {
      expect(run).toHaveBeenCalledTimes(1);
    });
    watcher.stop();
  });

  it("releases the scan gate after a failed run", async () => {
    let callbacks: BlockWatchCallbacks | undefined;
    const run = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error("scan failed"))
      .mockResolvedValue(undefined);
    const logger = { log: vi.fn(), error: vi.fn() };
    const watcher = new StandardBlockWatcher({
      logTag: "[test] ",
      blockInterval: 1,
      subscribe: (nextCallbacks) => {
        callbacks = nextCallbacks;
        return vi.fn();
      },
      run,
      heartbeatIntervalMs: 0,
      logger,
    });

    watcher.start();
    callbacks?.onBlock();
    await vi.waitFor(() => {
      expect(watcher.snapshot().runsFailed).toBe(1);
    });
    callbacks?.onBlock();
    await vi.waitFor(() => {
      expect(watcher.snapshot().runsSucceeded).toBe(1);
    });

    expect(run).toHaveBeenCalledTimes(2);
    expect(logger.error).toHaveBeenCalledTimes(1);
    watcher.stop();
  });

  it("finishes cleanup even when unwatch throws", () => {
    vi.useFakeTimers();
    const logger = { log: vi.fn(), error: vi.fn() };
    const watcher = new StandardBlockWatcher({
      logTag: "[test] ",
      blockInterval: 1,
      subscribe: () => () => {
        throw new Error("unwatch failed");
      },
      run: async () => {},
      heartbeatIntervalMs: 10,
      logger,
    });

    watcher.start();
    expect(() => {
      watcher.stop();
    }).not.toThrow();
    vi.advanceTimersByTime(100);

    expect(watcher.snapshot().activeWatchers).toBe(0);
    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(logger.log).toHaveBeenCalledTimes(2);
  });
});
