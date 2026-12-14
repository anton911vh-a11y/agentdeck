import WebSocket from "ws";
import { randomId } from "../../protocol/src/index.ts";
import { BUFFER_LIMIT, bytes, closePeer, Tunnel } from "./tunnel.ts";

export function attachAcp(ws: WebSocket, tunnel: Tunnel, agentId: string) {
  const channelId = randomId("a");
  let ready = false;
  let queuedBytes = 0;
  const queued: string[] = [];
  const timeout = setTimeout(() => closePeer(ws, 1011, "ACP channel timed out"), 10_000);
  const transmit = (data: string) => tunnel.send({ type: "acp.frame", channelId, data });

  tunnel.receive(channelId, frame => {
    if (!frame) return closePeer(ws, 1011, "Host disconnected");
    switch (frame.type) {
      case "acp.ready":
        ready = true;
        clearTimeout(timeout);
        for (const data of queued) transmit(data);
        queued.length = 0;
        break;
      case "acp.frame":
        if (typeof frame.data === "string" && ws.readyState === WebSocket.OPEN) {
          if (ws.bufferedAmount > BUFFER_LIMIT) return closePeer(ws, 1013, "ACP client too slow");
          ws.send(frame.data);
        }
        break;
      case "acp.error":
        closePeer(ws, 1011, frame.error?.message ?? "ACP channel failed");
        break;
      case "acp.close":
        closePeer(ws, 1000);
        break;
    }
  });
  ws.on("message", (raw, binary) => {
    if (binary) return closePeer(ws, 1003, "ACP requires text frames");
    if (tunnel.ws.bufferedAmount > BUFFER_LIMIT) return closePeer(ws, 1013, "Host tunnel too busy");
    const data = bytes(raw);
    if (ready) return transmit(data.toString());
    queuedBytes += data.length;
    if (queuedBytes > BUFFER_LIMIT || queued.length >= 1024) return closePeer(ws, 1009, "ACP queue full");
    queued.push(data.toString());
  });
  ws.once("close", () => {
    clearTimeout(timeout);
    tunnel.finish(channelId);
    tunnel.send({ type: "acp.close", channelId });
  });
  tunnel.send({ type: "acp.open", channelId, agentId });
}
