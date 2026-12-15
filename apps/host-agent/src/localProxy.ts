import http, { type ClientRequest, type IncomingMessage } from "node:http";
import WebSocket, { type RawData } from "ws";
import type { HttpOpenFrame, TunnelFrame, WsFrame, WsOpenFrame } from "@agentdeck/protocol";
import { HostError, record, string } from "./util.ts";

export type SendFrame = (frame: TunnelFrame) => void;

const bufferLimit = 4 * 1024 * 1024;
const connectTimeout = 30_000;

interface HttpStream {
  request: ClientRequest;
  response?: IncomingMessage;
  timeout?: NodeJS.Timeout;
  drain?: NodeJS.Timeout;
}

interface WsStream {
  socket: WebSocket;
  pending: { data: Buffer; binary: boolean }[];
  bytes: number;
  drain?: NodeJS.Timeout;
}

function localTarget(frame: HttpOpenFrame | WsOpenFrame) {
  const headers: Record<string, string> = Object.create(null);
  let port = 0;
  for (const [name, value] of Object.entries(record(frame.headers))) {
    const header = string(value, "header value", true);
    if (name.toLowerCase() === "x-agentdeck-port") {
      port = /^\d+$/.test(header) ? Number(header) : 0;
    } else {
      headers[name.toLowerCase()] = header;
    }
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new HostError("bad-request", "Invalid loopback port");
  const path = string(frame.path, "proxy path");
  if (!path.startsWith("/") || /^\/[\/\\]/.test(path) || /[^\x21-\x7e]/.test(path) || path.includes("#")) {
    throw new HostError("bad-request", "Invalid proxy path");
  }
  return { port, headers, path };
}

function bytes(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  return Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);
}

export class LocalProxy {
  private readonly requests = new Map<string, HttpStream>();
  private readonly sockets = new Map<string, WsStream>();

  constructor(
    private readonly send: SendFrame,
    private readonly bufferedAmount: () => number = () => 0,
    private readonly isPortAllowed?: (port: number) => boolean,
  ) {}

  handle(frame: TunnelFrame): void {
    switch (frame.type) {
      case "http.open":
        this.openHttp(frame);
        break;
      case "http.data":
        this.httpInput(frame.streamId, request => request.write(Buffer.from(frame.data, "base64")));
        break;
      case "http.end":
        this.httpInput(frame.streamId, request => request.end());
        break;
      case "http.abort":
        this.releaseHttp(frame.streamId);
        break;
      case "ws.open":
        this.openWs(frame);
        break;
      case "ws.frame":
        this.wsInput(frame);
        break;
      case "ws.close": {
        const stream = this.sockets.get(frame.streamId);
        if (!stream) break;
        try {
          if (stream.socket.readyState === WebSocket.OPEN) stream.socket.close(frame.code, frame.reason);
          else stream.socket.terminate();
        } catch {
          stream.socket.terminate();
        }
        break;
      }
    }
  }

  disconnect(): void {
    for (const id of this.requests.keys()) this.releaseHttp(id);
    for (const [id, stream] of this.sockets) {
      this.sockets.delete(id);
      clearInterval(stream.drain);
      stream.socket.terminate();
    }
  }

  private releaseHttp(id: string): void {
    const stream = this.requests.get(id);
    if (!stream) return;
    this.requests.delete(id);
    clearTimeout(stream.timeout);
    clearInterval(stream.drain);
    stream.response?.destroy();
    stream.request.destroy();
  }

  private httpError(streamId: string, code: string, message: string): void {
    this.releaseHttp(streamId);
    this.send({ type: "http.error", streamId, code, message });
  }

  private httpInput(id: string, write: (request: ClientRequest) => void): void {
    const stream = this.requests.get(id);
    if (!stream || stream.request.writableEnded || stream.request.destroyed) return;
    try {
      write(stream.request);
    } catch {
      this.httpError(id, "request-failed", "Could not write the local HTTP request");
    }
  }

  private openHttp(frame: HttpOpenFrame): void {
    const { streamId } = frame;
    if (this.requests.has(streamId)) return;
    try {
      const { port, headers, path } = localTarget(frame);
      if (this.isPortAllowed && !this.isPortAllowed(port)) {
        throw new HostError("forbidden", "Loopback port is not registered for Web UI");
      }
      if (frame.hasBody && !headers["content-length"] && !headers["transfer-encoding"]) {
        headers["transfer-encoding"] = "chunked";
      }
      const request = http.request({
        hostname: "127.0.0.1", port, path, headers, method: frame.method, agent: false,
      });
      const stream: HttpStream = { request };
      const current = () => this.requests.get(streamId) === stream;
      this.requests.set(streamId, stream);
      stream.timeout = setTimeout(() => {
        if (current()) this.httpError(streamId, "connect-timeout", "Local HTTP connection timed out");
      }, connectTimeout);
      request.on("socket", socket => {
        if (!socket.connecting) clearTimeout(stream.timeout);
        else socket.once("connect", () => clearTimeout(stream.timeout));
      });
      request.once("error", () => {
        if (current()) this.httpError(streamId, "connect-failed", "Local HTTP request failed");
      });
      request.once("upgrade", (_response, socket) => {
        socket.destroy();
        if (current()) this.httpError(streamId, "request-failed", "HTTP upgrade requires a WebSocket stream");
      });
      request.once("response", response => {
        stream.response = response;
        response.once("error", () => {
          if (current()) this.httpError(streamId, "response-failed", "Local HTTP response was interrupted");
        });
        if (!current()) { response.destroy(); return; }
        const status = response.statusCode ?? 502;
        const hasBody = frame.method.toUpperCase() !== "HEAD" && ![204, 205, 304].includes(status) &&
          response.headers["content-length"] !== "0";
        this.send({
          type: "http.response", streamId, status, hasBody,
          headers: Object.fromEntries(Object.entries(response.headers).filter((entry): entry is [string, string | string[]] =>
            entry[1] !== undefined)),
        });
        response.on("data", (chunk: Buffer) => {
          this.send({ type: "http.data", streamId, data: chunk.toString("base64") });
          this.waitForDrain(stream, response);
        });
        response.once("end", () => {
          if (!current()) return;
          this.send({ type: "http.end", streamId });
          this.releaseHttp(streamId);
        });
      });
      if (frame.hasBody) request.flushHeaders();
      else request.end();
    } catch {
      this.httpError(streamId, "connect-failed", "Invalid local HTTP request");
    }
  }

  private openWs(frame: WsOpenFrame): void {
    const { streamId } = frame;
    if (this.sockets.has(streamId)) return;
    try {
      const { port, headers, path } = localTarget(frame);
      if (this.isPortAllowed && !this.isPortAllowed(port)) {
        this.send({ type: "ws.close", streamId, code: 1008, reason: "Loopback port is not registered for Web UI" });
        return;
      }
      const protocols = headers["sec-websocket-protocol"]?.split(",").map(value => value.trim()) ?? [];
      // ws negotiates its own key and extensions on the separate loopback connection.
      for (const name of ["sec-websocket-key", "sec-websocket-version", "sec-websocket-extensions", "sec-websocket-protocol"]) {
        delete headers[name];
      }
      const socket = new WebSocket(`ws://127.0.0.1:${port}${path}`, protocols, {
        headers, handshakeTimeout: connectTimeout, perMessageDeflate: false,
        finishRequest: request => {
          request.path = path;
          request.end();
        },
      });
      const stream: WsStream = { socket, pending: [], bytes: 0 };
      this.sockets.set(streamId, stream);
      socket.on("error", () => {});
      socket.once("open", () => {
        for (const { data, binary } of stream.pending) socket.send(data, { binary });
        stream.pending = [];
      });
      socket.on("message", (data, binary) => {
        this.send({ type: "ws.frame", streamId, opcode: binary ? "binary" : "text", data: bytes(data).toString("base64") });
        this.waitForDrain(stream, socket);
      });
      socket.once("close", (code, reason) => {
        if (this.sockets.get(streamId) !== stream) return;
        this.sockets.delete(streamId);
        clearInterval(stream.drain);
        this.send({ type: "ws.close", streamId, code, reason: reason.toString() });
      });
    } catch {
      this.send({ type: "ws.close", streamId, code: 1011, reason: "Invalid local WebSocket request" });
    }
  }

  private wsInput(frame: WsFrame): void {
    const stream = this.sockets.get(frame.streamId);
    if (!stream) return;
    try {
      const data = Buffer.from(frame.data, "base64");
      const binary = frame.opcode === "binary";
      if (stream.socket.readyState === WebSocket.OPEN) {
        if (stream.socket.bufferedAmount > 4 * bufferLimit) stream.socket.terminate();
        else stream.socket.send(data, { binary });
      } else if (stream.socket.readyState === WebSocket.CONNECTING) {
        stream.bytes += data.length;
        if (stream.bytes > bufferLimit) stream.socket.terminate();
        else stream.pending.push({ data, binary });
      }
    } catch {
      stream.socket.terminate();
    }
  }

  private waitForDrain(
    stream: HttpStream | WsStream, readable: { pause(): unknown; resume(): unknown },
  ): void {
    if (stream.drain || this.bufferedAmount() <= bufferLimit) return;
    readable.pause();
    stream.drain = setInterval(() => {
      if (this.bufferedAmount() > bufferLimit / 2) return;
      clearInterval(stream.drain);
      stream.drain = undefined;
      readable.resume();
    }, 20);
  }
}
