import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { SVR_BASE, SVR_OBSERVER, svrConfig } from "@morpho-blue-liquidation-bot/config/svrAtlas";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { SocketLike } from "../../src/svr/gateway.js";
import { SvrObserver } from "../../src/svr/observer.js";

import { cfg, frame } from "./svrFixtures.js";

const directories: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const directory of directories.splice(0))
    fs.rmSync(directory, { recursive: true, force: true });
});

async function harness() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "svr-observer-test-"));
  directories.push(directory);
  const sent: { id: number; method: string }[] = [];
  const socket: SocketLike = {
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
    send: (message) => {
      sent.push(JSON.parse(message));
    },
    close: () => {
      socket.onclose?.();
    },
  };
  const observer = new SvrObserver({ ...cfg("observe"), outputDir: directory }, () => socket);
  observer.start();
  socket.onopen?.();
  socket.onmessage?.({ data: JSON.stringify({ id: sent[0]!.id, result: "subscription-test" }) });
  await Promise.resolve();
  await Promise.resolve();
  const deliver = (raw: unknown) =>
    socket.onmessage?.({
      data: JSON.stringify({
        method: "solver_subscription",
        params: { subscription: "subscription-test", result: raw },
      }),
    });
  return { observer, directory, socket, sent, deliver };
}

describe("persistent public SVR observation", () => {
  it("rejects every trading mode and never reads either private key", () => {
    expect(() => new SvrObserver(cfg("live"))).toThrow("requires observe");
    expect(() => new SvrObserver(cfg("shadow"))).toThrow("requires observe");
    const config = svrConfig({
      get PRIVATE_KEY(): never {
        throw new Error("legacy key read");
      },
      get SVR_PRIVATE_KEY(): never {
        throw new Error("SVR key read");
      },
    });
    expect(config.mode).toBe("observe");
  });

  it("keeps recording target reports after 100 other frames and distinguishes parallel auction IDs", async () => {
    const h = await harness();
    try {
      for (let i = 0; i < 105; i++) {
        const other = frame(`other-${i}`);
        other.partial_user_operation.hints.aggregator = SVR_BASE.atlas;
        h.deliver(other);
      }
      h.deliver(frame("parallel-a"));
      h.deliver(frame("parallel-b"));
      const state = JSON.parse(
        fs.readFileSync(path.join(h.directory, "observer-status.json"), "utf8"),
      );
      expect(state).toMatchObject({
        running: true,
        gatewayReady: true,
        frames: 107,
        baseFrames: 107,
        targetAuctions: 2,
        tradingEnabled: false,
        privateKeyLoaded: false,
        settlementConfirmed: false,
      });
      const records = fs
        .readdirSync(h.directory)
        .filter((name) => name.endsWith(".jsonl"))
        .flatMap((name) => fs.readFileSync(path.join(h.directory, name), "utf8").trim().split("\n"))
        .map((line) => JSON.parse(line))
        .filter((record) => record.event === "target-auction");
      expect(records.map((record) => record.detail.auction.id)).toEqual([
        "parallel-a",
        "parallel-b",
      ]);
      expect(h.sent.map((message) => message.method)).toEqual(["solver_subscribe"]);
    } finally {
      h.observer.stop();
    }
  });

  it("reports disconnect/stop honestly and cannot submit on invalid input", async () => {
    vi.useFakeTimers();
    const h = await harness();
    h.deliver(null);
    h.deliver({ partial_user_operation: { chainId: "invalid" } });
    expect(h.observer.snapshot().invalidFrames).toBe(2);
    h.socket.close();
    expect(h.observer.snapshot().gatewayReady).toBe(false);
    h.observer.stop();
    h.deliver(frame("after-stop"));
    await vi.advanceTimersByTimeAsync(60_000);
    const state = JSON.parse(
      fs.readFileSync(path.join(h.directory, "observer-status.json"), "utf8"),
    );
    expect(state).toMatchObject({
      running: false,
      gatewayReady: false,
      targetAuctions: 0,
      tradingEnabled: false,
    });
    expect(h.sent.map((message) => message.method)).toEqual(["solver_subscribe"]);
    expect(fs.readdirSync(h.directory).some((name) => name.endsWith(".tmp"))).toBe(false);
  });

  it("rotates public reports with bounded retention without deleting unrelated artifacts", async () => {
    const limits = { ...SVR_OBSERVER };
    Object.assign(SVR_OBSERVER, { maxLogBytes: 8192, retainedLogFiles: 2 });
    const h = await harness();
    try {
      fs.writeFileSync(path.join(h.directory, "keep-original.jsonl"), "original evidence\n");
      for (let i = 0; i < 24; i++) h.deliver(frame(`target-${i}`));
      const logs = fs
        .readdirSync(h.directory)
        .filter((name) => name.startsWith("observer-") && name.endsWith(".jsonl"));
      expect(logs.length).toBeLessThanOrEqual(2);
      expect(logs.every((name) => fs.statSync(path.join(h.directory, name)).size <= 8192)).toBe(
        true,
      );
      expect(fs.readFileSync(path.join(h.directory, "keep-original.jsonl"), "utf8")).toBe(
        "original evidence\n",
      );
      expect(h.observer.snapshot().targetAuctions).toBe(24);
    } finally {
      h.observer.stop();
      Object.assign(SVR_OBSERVER, limits);
    }
  });
});
