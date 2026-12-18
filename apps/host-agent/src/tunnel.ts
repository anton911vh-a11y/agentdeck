import WebSocket from "ws";
import {
  CONTRACT_VERSION, HOST_ID_HEADER, VERSION_HEADER, isTunnelFrame, uiMountFor, type HostInfo, type TunnelFrame,
} from "@agentdeck/protocol";
import type { Logger } from "@agentdeck/acp-bridge";
import type { HostConfig } from "./config.ts";
import type { UiRoute } from "./dshAgent.ts";
import { LocalProxy, type SendFrame } from "./localProxy.ts";
import { relayOrigin } from "./util.ts";

export type TunnelState = "connecting" | "online" | "offline";

interface TunnelHandlers {
  info(): HostInfo;
  frame(frame: TunnelFrame, send: SendFrame, route: UiRoute): void | Promise<void>;
  state(state: TunnelState): void;
  disconnect(): void;
  isPortAllowed?: (port: number) => boolean;
}

export class Tunnel {
  private socket?: WebSocket;
  private retry?: NodeJS.Timeout;
  private heartbeat?: NodeJS.Timeout;
  private attempts = 0;
  private stopped = true;

  private readonly heartbeatMs: number;
  private readonly idleTimeoutMs: number;

  constructor(
    private readonly config: HostConfig,
    private readonly handlers: TunnelHandlers,
    private readonly logger?: Logger,
    options: { heartbeatMs?: number; idleTimeoutMs?: number } = {},
  ) {
    this.heartbeatMs = options.heartbeatMs ?? 25_000;
    this.idleTimeoutMs = options.idleTimeoutMs ?? 75_000;
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.connect();
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    clearTimeout(this.retry);
    clearInterval(this.heartbeat);
    this.socket?.terminate();
  }

  send(frame: TunnelFrame): void {
    const socket = this.socket;
    if (socket?.readyState === WebSocket.OPEN) this.write(socket, frame);
  }

  private write(socket: WebSocket, frame: TunnelFrame): void {
    if (socket.bufferedAmount > 32 * 1024 * 1024) {
      socket.terminate();
      return;
    }
    socket.send(JSON.stringify(frame), error => { if (error) socket.terminate(); });
  }

  private connect(): void {
    const url = new URL("/v1/tunnel", this.config.relayUrl);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    this.handlers.state("connecting");
    const socket = new WebSocket(url, {
      headers: {
        Authorization: `Bearer ${this.config.hostToken}`,
        [HOST_ID_HEADER]: this.config.hostId,
        [VERSION_HEADER]: String(CONTRACT_VERSION),
      },
      handshakeTimeout: 30_000,
      perMessageDeflate: false,
    });
    this.socket = socket;
    const send: SendFrame = frame => {
      if (!this.stopped && this.socket === socket && socket.readyState === WebSocket.OPEN) this.write(socket, frame);
    };
    const proxy = new LocalProxy(send, () => socket.bufferedAmount, this.handlers.isPortAllowed);
    let route: UiRoute | undefined;
    let lastActivity = Date.now();
    socket.on("open", () => {
      lastActivity = Date.now();
      send({ type: "hello", hostId: this.config.hostId, version: this.config.version, host: this.handlers.info() });
      this.heartbeat = setInterval(() => {
        if (Date.now() - lastActivity > this.idleTimeoutMs) socket.terminate();
        else socket.ping();
      }, this.heartbeatMs);
    });
    socket.on("pong", () => { lastActivity = Date.now(); });
    socket.on("ping", () => { lastActivity = Date.now(); });
    socket.on("message", (data, isBinary) => {
      if (isBinary || this.stopped || this.socket !== socket) return;
      lastActivity = Date.now();
      try {
        const frame: unknown = JSON.parse(data.toString());
        if (!isTunnelFrame(frame)) return;
        switch (frame.type) {
          case "hello-ok": {
            if (route) return;
            const publicUrl = relayOrigin(frame.publicUrl);
            if (typeof frame.relayHost !== "string" || !frame.relayHost ||
                frame.uiMountBase !== uiMountFor(this.config.hostId)) {
              socket.terminate();
              return;
            }
            route = { publicUrl, relayHost: frame.relayHost, uiMountBase: frame.uiMountBase };
            this.attempts = 0;
            this.handlers.state("online");
            this.logger?.info("Relay tunnel online");
            break;
          }
          case "ping":
            send({ type: "pong", t: frame.t });
            break;
          case "http.open": case "http.data": case "http.end": case "http.abort":
          case "ws.open": case "ws.frame": case "ws.close":
            if (route) proxy.handle(frame);
            break;
          default:
            if (route) void Promise.resolve(this.handlers.frame(frame, send, route)).catch(() => {
              this.logger?.warn("Tunnel frame handler failed");
            });
        }
      } catch {
        this.logger?.warn("Invalid tunnel frame");
      }
    });
    socket.on("error", () => { this.logger?.warn("Relay tunnel connection failed"); });
    socket.once("close", () => {
      proxy.disconnect();
      if (this.socket !== socket) return;
      this.socket = undefined;
      clearInterval(this.heartbeat);
      this.handlers.disconnect();
      this.handlers.state("offline");
      if (this.stopped) return;
      const base = Math.min(60_000, 1_000 * 2 ** Math.min(this.attempts++, 6));
      const wait = Math.max(1_000, Math.min(60_000, base * (0.8 + Math.random() * 0.4)));
      this.retry = setTimeout(() => this.connect(), wait);
    });
  }
}
