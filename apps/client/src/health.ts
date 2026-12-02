import type { FastifyInstance } from "fastify";
import Fastify from "fastify";

export interface HealthProbeResult {
  ready: boolean;
  mode: "starting" | "standard" | "flashblocks";
  details?: Record<string, unknown>;
}

type HealthProbe = () => HealthProbeResult;

let healthProbe: HealthProbe = () => ({ ready: false, mode: "starting" });

export function setHealthProbe(probe: HealthProbe) {
  healthProbe = probe;
}

export function resetHealthProbe() {
  healthProbe = () => ({ ready: false, mode: "starting" });
}

class HealthServer {
  private fastify: FastifyInstance;
  private port: number;
  private host: string;

  constructor(port = 3000, host = "0.0.0.0") {
    this.port = port;
    this.host = host;
    this.fastify = Fastify({
      logger: false,
    });

    this.setupRoutes();
  }

  private setupRoutes() {
    this.fastify.get("/health", async (request, reply) => {
      const result = healthProbe();
      return reply.code(result.ready ? 200 : 503).send({
        status: result.ready ? "ok" : "not-ready",
        mode: result.mode,
        ...result.details,
      });
    });
    this.fastify.get("/health/live", async (request, reply) => {
      return reply.code(200).send({ status: "ok" });
    });
    this.fastify.get("/health/ready", async (request, reply) => {
      const result = healthProbe();
      return reply.code(result.ready ? 200 : 503).send({
        status: result.ready ? "ok" : "not-ready",
        mode: result.mode,
        ...result.details,
      });
    });
  }

  async start() {
    try {
      await this.fastify.listen({ port: this.port, host: this.host });
      console.log(`🚀 Health server listening on http://${this.host}:${this.port}`);
    } catch (err) {
      this.fastify.log.error(err);
      throw err;
    }
  }

  async stop() {
    await this.fastify.close();
  }

  async inject(options: { method: string; url: string }) {
    return this.fastify.inject(options as any);
  }
}

// Singleton instance
let healthServerInstance: HealthServer | null = null;

export function resolveHealthServerAddress(env: NodeJS.ProcessEnv = process.env) {
  // The dedicated setting must win over a generic platform PORT variable.
  const rawPort = env.HEALTH_SERVER_PORT ?? env.PORT ?? "3000";
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new Error("HEALTH_SERVER_PORT (or PORT) must be an integer between 0 and 65535");
  }
  return { port, host: env.HEALTH_SERVER_HOST ?? "0.0.0.0" };
}

export function getHealthServer(port?: number, host?: string): HealthServer {
  if (!healthServerInstance) {
    const resolved = resolveHealthServerAddress();
    const serverPort = port ?? resolved.port;
    const serverHost = host ?? resolved.host;
    healthServerInstance = new HealthServer(serverPort, serverHost);
  }
  return healthServerInstance;
}

export async function startHealthServer(port?: number, host?: string): Promise<HealthServer> {
  const server = getHealthServer(port, host);
  await server.start();
  return server;
}
