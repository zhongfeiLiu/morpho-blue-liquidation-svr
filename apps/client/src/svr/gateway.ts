import { SVR_RUNTIME, type SvrConfig } from "@morpho-blue-liquidation-bot/config/svrAtlas";
export interface SocketLike {
  onopen: (() => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: (() => void) | null;
  onerror: (() => void) | null;
  send(data: string): void;
  close(): void;
}
export type SocketFactory = (url: string) => SocketLike;
const nativeSocket: SocketFactory = (url) => {
  const ctor = (globalThis as unknown as { WebSocket?: new (url: string) => SocketLike }).WebSocket;
  if (!ctor) throw new Error("SVR requires Node.js 22+ WebSocket");
  return new ctor(url);
};
export class AtlasGateway {
  private socket?: SocketLike;
  private subscription?: string;
  private sequence = 0;
  private stopped = true;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private handshakeTimer?: ReturnType<typeof setTimeout>;
  private heartbeat?: ReturnType<typeof setInterval>;
  private lastMessage = 0;
  private pending = new Map<
    number,
    {
      resolve: (v: unknown) => void;
      reject: (e: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  constructor(
    private config: Pick<
      SvrConfig,
      "gatewayUrl" | "rpcTimeoutMs" | "reconnectMs" | "maxMessageBytes"
    >,
    private onAuction: (raw: unknown) => void,
    private log: (event: string, detail?: unknown) => void,
    private factory: SocketFactory = nativeSocket,
  ) {}
  start() {
    if (!this.stopped) return;
    this.stopped = false;
    this.connect();
  }
  get ready() {
    return !!this.subscription && !this.stopped;
  }
  private connect() {
    if (this.stopped) return;
    this.reconnectTimer = undefined;
    this.subscription = undefined;
    let socket: SocketLike;
    try {
      socket = this.factory(this.config.gatewayUrl);
    } catch {
      this.log("gateway-connect-error");
      this.reconnectTimer = setTimeout(() => {
        this.connect();
      }, this.config.reconnectMs);
      return;
    }
    this.socket = socket;
    const disconnect = () => {
      if (this.socket !== socket) return;
      if (this.handshakeTimer) clearTimeout(this.handshakeTimer);
      this.handshakeTimer = undefined;
      // Invalidate the generation before invoking native close: undici may
      // synchronously emit another error while closing a failed connection.
      this.socket = undefined;
      this.subscription = undefined;
      if (this.heartbeat) clearInterval(this.heartbeat);
      this.heartbeat = undefined;
      for (const p of this.pending.values()) {
        clearTimeout(p.timer);
        p.reject(new Error("Gateway disconnected; submission outcome may be unknown"));
      }
      this.pending.clear();
      this.log("disconnected");
      if (!this.stopped)
        this.reconnectTimer = setTimeout(() => {
          this.connect();
        }, this.config.reconnectMs);
    };
    const closeSocket = () => {
      if (this.socket !== socket) return;
      disconnect();
      try {
        socket.close();
      } catch {
        // The generation is already disconnected; reconnect does not depend
        // on a native onclose event arriving (or close itself succeeding).
      }
    };
    this.lastMessage = Date.now();
    this.handshakeTimer = setTimeout(() => {
      if (this.socket !== socket || this.stopped) return;
      this.handshakeTimer = undefined;
      closeSocket();
    }, this.config.rpcTimeoutMs);
    socket.onopen = () => {
      if (this.socket !== socket || this.stopped) return;
      if (this.handshakeTimer) clearTimeout(this.handshakeTimer);
      this.handshakeTimer = undefined;
      this.request("solver_subscribe", ["userOperations"])
        .then((id) => {
          if (typeof id !== "string" || !id) throw new Error("Bad subscription ACK");
          if (this.socket !== socket || this.stopped) return;
          this.subscription = id;
          this.log("subscribed", { subscription: id });
        })
        .catch(() => {
          if (this.socket === socket && !this.stopped) closeSocket();
        });
    };
    socket.onmessage = (event) => {
      if (this.socket !== socket || this.stopped) return;
      if (
        typeof event.data !== "string" ||
        Buffer.byteLength(event.data) > this.config.maxMessageBytes
      ) {
        this.log("gateway-frame-rejected");
        closeSocket();
        return;
      }
      this.lastMessage = Date.now();
      try {
        const m = JSON.parse(event.data);
        if (typeof m.id === "number") {
          const p = this.pending.get(m.id);
          if (!p) return;
          clearTimeout(p.timer);
          this.pending.delete(m.id);
          if (m.error) p.reject(new Error(`Gateway RPC rejected (${String(m.error.code)})`));
          else if (Object.hasOwn(m, "result")) p.resolve(m.result);
          else p.reject(new Error("Missing gateway result"));
        } else if (
          m.method === "solver_subscription" &&
          this.subscription &&
          m.params?.subscription === this.subscription
        ) {
          this.onAuction(m.params.result);
        }
      } catch {
        this.log("gateway-message-invalid");
      }
    };
    socket.onerror = () => {
      if (this.socket !== socket || this.stopped) return;
      closeSocket();
    };
    socket.onclose = disconnect;
    this.heartbeat = setInterval(() => {
      if (this.socket !== socket || this.stopped) return;
      if (Date.now() - this.lastMessage > SVR_RUNTIME.idleTimeoutMs) closeSocket();
    }, SVR_RUNTIME.heartbeatMs);
  }
  request(method: string, params: unknown[]): Promise<unknown> {
    if (!["solver_subscribe", "solver_submitSolverOperation"].includes(method))
      return Promise.reject(new Error("Unsupported gateway method"));
    if (this.stopped || !this.socket || (method !== "solver_subscribe" && !this.ready))
      return Promise.reject(new Error("Gateway not ready"));
    return new Promise((resolve, reject) => {
      const id = ++this.sequence;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error("Gateway ACK timeout; do not blindly resubmit"));
      }, this.config.rpcTimeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.socket!.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
      } catch {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new Error("Gateway send failed"));
      }
    });
  }
  stop() {
    this.stopped = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    if (this.handshakeTimer) clearTimeout(this.handshakeTimer);
    this.handshakeTimer = undefined;
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = undefined;
    const socket = this.socket;
    this.socket = undefined;
    this.subscription = undefined;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error("Gateway stopped"));
    }
    this.pending.clear();
    // Detach before closing: a delayed close/open/error from this socket can
    // neither reconnect the stopped gateway nor subscribe a later generation.
    try {
      socket?.close();
    } catch {
      // Stopped state and all timers have already been cleared.
    }
  }
}
