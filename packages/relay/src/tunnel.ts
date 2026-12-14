import WebSocket, { type RawData } from "ws";
import { isTunnelFrame, randomId, type EventFrame, type HelloFrame, type TunnelFrame } from "../../protocol/src/index.ts";
import { agentError, ApiError, offline } from "./http.ts";

export const BUFFER_LIMIT = 4 * 1024 * 1024;
type Receiver = (frame: TunnelFrame | undefined) => void;

export function bytes(data: RawData): Buffer {
  return Array.isArray(data) ? Buffer.concat(data) : Buffer.isBuffer(data) ? data : Buffer.from(data);
}

export function closePeer(ws: WebSocket, code?: number, reason = "") {
  const validCode = code !== undefined && (
    (code >= 1000 && code <= 1014 && ![1004, 1005, 1006].includes(code)) || (code >= 3000 && code <= 4999)
  );
  ws.close(validCode ? code : 1011, Buffer.byteLength(reason) <= 123 ? reason : "");
}

export class Tunnel {
  private receivers = new Map<string, Receiver>();
  private paused = new Set<string>();
  private helloReceived = false;
  private ping?: number;
  private heartbeat: NodeJS.Timeout;
  private helloTimeout: NodeJS.Timeout;
  lastSeen = new Date().toISOString();

  constructor(
    readonly ws: WebSocket,
    onHello: (frame: HelloFrame) => void,
    onEvent: (frame: EventFrame) => void,
    onClose: () => void,
    onError: (error: unknown) => void,
  ) {
    this.helloTimeout = setTimeout(() => ws.terminate(), 10_000);
    this.heartbeat = setInterval(() => {
      if (this.ping !== undefined) return ws.terminate();
      this.ping = Date.now();
      this.send({ type: "ping", t: this.ping });
    }, 25_000);

    ws.on("message", (raw, binary) => {
      try {
        const value: unknown = binary ? null : JSON.parse(bytes(raw).toString());
        if (!isTunnelFrame(value)) return ws.close(1002, "Invalid tunnel frame");
        this.lastSeen = new Date().toISOString();
        if (!this.helloReceived) {
          if (value.type !== "hello") return ws.close(1002, "Expected hello");
          onHello(value);
          this.helloReceived = true;
          clearTimeout(this.helloTimeout);
          return;
        }
        if (value.type === "pong" && value.t === this.ping) this.ping = undefined;
        if (value.type === "ping") this.send({ type: "pong", t: value.t });
        if (value.type === "event") onEvent(value);
        const id = "streamId" in value ? value.streamId : "channelId" in value ? value.channelId : value.id;
        if (id) this.receivers.get(id)?.(value);
      } catch (error) {
        onError(error);
        ws.close(1002, "Tunnel frame rejected");
      }
    });
    ws.once("close", () => {
      clearInterval(this.heartbeat);
      clearTimeout(this.helloTimeout);
      for (const receive of this.receivers.values()) receive(undefined);
      this.receivers.clear();
      this.paused.clear();
      onClose();
    });
  }

  get online() { return this.helloReceived && this.ws.readyState === WebSocket.OPEN; }

  send(frame: TunnelFrame, callback?: (error?: Error) => void) {
    if (this.ws.readyState !== WebSocket.OPEN) {
      callback?.(offline());
      return;
    }
    this.ws.send(JSON.stringify(frame), callback);
  }

  receive(id: string, handler: Receiver) { this.receivers.set(id, handler); }

  finish(id: string) {
    this.receivers.delete(id);
    this.resume(id);
  }

  pause(id: string) {
    this.paused.add(id);
    this.ws.pause();
  }

  resume(id: string) {
    if (this.paused.delete(id) && this.paused.size === 0 && this.ws.readyState === WebSocket.OPEN) this.ws.resume();
  }

  command(cmd: string, payload: unknown) {
    return new Promise<unknown>((resolve, reject) => {
      if (!this.online) return reject(offline());
      const id = randomId("c");
      const finish = () => {
        clearTimeout(timeout);
        this.finish(id);
      };
      const timeout = setTimeout(() => {
        finish();
        reject(new ApiError(504, "agent-error", "Host command timed out"));
      }, 10_000);
      this.receive(id, frame => {
        if (frame && frame.type !== "cmd.result") return;
        finish();
        if (!frame) return reject(offline());
        if (frame.ok) return resolve(frame.payload);
        const details = frame.error;
        reject(new ApiError(details?.code === "agent-not-running" ? 409 : 502, "agent-error",
          details?.message || "Host command failed", details));
      });
      this.send({ type: "cmd", id, cmd, payload }, error => {
        if (error) {
          finish();
          reject(offline());
        }
      });
    });
  }
}
