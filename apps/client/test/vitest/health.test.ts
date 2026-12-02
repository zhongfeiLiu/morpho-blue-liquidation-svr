import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  resetHealthProbe,
  resolveHealthServerAddress,
  setHealthProbe,
  startHealthServer,
} from "../../src/health.js";

describe("Health endpoint", () => {
  let healthServer: Awaited<ReturnType<typeof startHealthServer>>;

  beforeAll(async () => {
    resetHealthProbe();
    // Port zero lets the OS choose an unused port and avoids the live service.
    healthServer = await startHealthServer(0, "127.0.0.1");
  });

  afterAll(async () => {
    await healthServer.stop();
  });

  it("reports not-ready until the runtime probe becomes healthy", async () => {
    const starting = await healthServer.inject({ method: "GET", url: "/health" });
    expect(starting.statusCode).toBe(503);
    expect(starting.json()).toEqual({ status: "not-ready", mode: "starting" });

    setHealthProbe(() => ({
      ready: true,
      mode: "flashblocks",
      details: { subscriptionsReady: true },
    }));
    const ready = await healthServer.inject({ method: "GET", url: "/health/ready" });
    expect(ready.statusCode).toBe(200);
    expect(ready.json()).toEqual({
      status: "ok",
      mode: "flashblocks",
      subscriptionsReady: true,
    });
  });

  it("keeps a process-liveness endpoint independent of trading readiness", async () => {
    resetHealthProbe();
    const response = await healthServer.inject({ method: "GET", url: "/health/live" });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: "ok" });
  });
});

describe("health server configuration", () => {
  it("prefers the dedicated health port over a generic PORT", () => {
    expect(
      resolveHealthServerAddress({
        PORT: "3001",
        HEALTH_SERVER_PORT: "39001",
        HEALTH_SERVER_HOST: "127.0.0.1",
      }),
    ).toEqual({ port: 39001, host: "127.0.0.1" });
  });

  it("rejects an invalid health port", () => {
    expect(() => resolveHealthServerAddress({ HEALTH_SERVER_PORT: "not-a-port" })).toThrow(
      /integer between 0 and 65535/,
    );
  });
});
