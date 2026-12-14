import { validateHeaderName, validateHeaderValue, type IncomingMessage, type ServerResponse } from "node:http";
import WebSocket from "ws";
import { randomId, SESSION_COOKIE } from "../../protocol/src/index.ts";
import { agentError, ApiError, offline } from "./http.ts";
import { BUFFER_LIMIT, bytes, closePeer, Tunnel } from "./tunnel.ts";

const BODY_LIMIT = 100 * 1024 * 1024;
const HOP_HEADERS = ["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade"];

function hopHeaders(connection?: string | string[]) {
  const value = Array.isArray(connection) ? connection.join(",") : connection ?? "";
  return new Set([...HOP_HEADERS, ...value.toLowerCase().split(",").map(token => token.trim())]);
}

export function proxyHeaders(req: IncomingMessage, authority: string, port: number, upgrade = false) {
  const headers: Record<string, string> = Object.create(null);
  const excluded = hopHeaders(req.headers.connection);
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined || name === "authorization" || name === "forwarded" ||
        name.startsWith("x-forwarded-") || name.startsWith("x-agentdeck-")) continue;
    const handshake = upgrade && (name === "connection" || name === "upgrade" || name.startsWith("sec-websocket-"));
    if (!handshake && excluded.has(name)) continue;
    headers[name] = Array.isArray(value) ? value.join(", ") : value;
  }
  if (headers.cookie) {
    headers.cookie = headers.cookie.split(";").map(part => part.trim())
      .filter(part => !part.startsWith(SESSION_COOKIE + "=")).join("; ");
    if (!headers.cookie) delete headers.cookie;
  }
  headers.host = authority;
  headers["x-agentdeck-port"] = String(port);
  if (!upgrade && req.headers["transfer-encoding"] !== undefined) {
    headers["transfer-encoding"] = "chunked";
  }
  return headers;
}

function rewriteCookies(value: string | string[] | undefined, mount: string, secure: boolean) {
  return (Array.isArray(value) ? value : value === undefined ? [] : [value]).flatMap(line => {
    const [pair, ...attributes] = line.split(";").map(part => part.trim());
    if (!pair.includes("=") || /^ad_sess\s*=/i.test(pair)) return [];
    const retained = attributes.filter(part => !/^(?:path|domain)\s*=/i.test(part));
    retained.push("Path=" + mount);
    if (secure && !retained.some(part => part.toLowerCase() === "secure")) retained.push("Secure");
    return [[pair, ...retained].join("; ")];
  });
}

function responseHeaders(headers: Record<string, string | string[]>, mount: string, secure: boolean) {
  const normalized: Record<string, string | string[]> = Object.create(null);
  for (const [name, value] of Object.entries(headers)) {
    validateHeaderName(name);
    if (typeof value !== "string" && !(Array.isArray(value) && value.every(item => typeof item === "string"))) {
      throw agentError("Invalid upstream response header");
    }
    for (const item of Array.isArray(value) ? value : [value]) validateHeaderValue(name, item);
    normalized[name.toLowerCase()] = value;
  }
  const excluded = hopHeaders(normalized.connection);
  for (const name of excluded) delete normalized[name];
  const cookies = rewriteCookies(normalized["set-cookie"], mount, secure);
  delete normalized["set-cookie"];
  if (cookies.length) normalized["set-cookie"] = cookies;
  return normalized;
}

export function proxyHttp(options: {
  tunnel: Tunnel; req: IncomingMessage; res: ServerResponse; path: string; headers: Record<string, string>;
  mount: string; secure: boolean; exchange?: () => void;
}) {
  const { tunnel, req, res, path, headers, mount, secure, exchange } = options;
  return new Promise<void>((resolve, reject) => {
    const contentLength = Number(headers["content-length"] ?? 0);
    if (!exchange && contentLength > BODY_LIMIT) {
      return reject(new ApiError(413, "bad-request", "Request body exceeds 100 MiB"));
    }
    const streamId = randomId("http");
    let receivedResponse = false;
    let requestBytes = 0;
    let responseBytes = 0;
    let responseLength: number | undefined;
    let finished = false;
    const timeout = setTimeout(() => fail(new ApiError(504, "agent-error", "Upstream HTTP stream timed out")), 60_000);

    function cleanup() {
      if (finished) return false;
      finished = true;
      clearTimeout(timeout);
      tunnel.finish(streamId);
      res.off("close", disconnected);
      res.off("drain", drain);
      req.off("data", upload);
      req.off("end", uploadEnd);
      req.off("error", disconnected);
      return true;
    }

    function fail(error: ApiError) {
      if (!cleanup()) return;
      tunnel.send({ type: "http.abort", streamId, reason: error.code });
      if (!req.complete && !req.destroyed) {
        if (!res.headersSent) res.setHeader("Connection", "close");
        req.resume();
      }
      reject(error);
    }

    function disconnected() {
      if (!cleanup()) return;
      tunnel.send({ type: "http.abort", streamId, reason: "client-disconnected" });
      resolve();
    }

    function drain() { tunnel.resume(streamId); }

    function upload(chunk: Buffer) {
      requestBytes += chunk.length;
      if (requestBytes > BODY_LIMIT) return fail(new ApiError(413, "bad-request", "Request body exceeds 100 MiB"));
      timeout.refresh();
      tunnel.send({ type: "http.data", streamId, data: chunk.toString("base64") }, error => {
        if (finished) return;
        if (error) return fail(offline());
        if (tunnel.ws.bufferedAmount <= BUFFER_LIMIT) req.resume();
      });
      if (tunnel.ws.bufferedAmount > BUFFER_LIMIT) req.pause();
    }

    function uploadEnd() { tunnel.send({ type: "http.end", streamId }); }

    tunnel.receive(streamId, frame => {
      if (!frame) return fail(offline());
      timeout.refresh();
      try {
        switch (frame.type) {
          case "http.response": {
            if (receivedResponse || !Number.isInteger(frame.status) || frame.status < 200 || frame.status > 599) {
              return fail(agentError("Invalid upstream response"));
            }
            receivedResponse = true;
            const outgoing = responseHeaders(frame.headers, mount, secure);
            if (exchange) {
              if (frame.status !== 303 || !outgoing["set-cookie"]) return fail(agentError("Web UI token exchange failed"));
              res.setHeader("Set-Cookie", outgoing["set-cookie"]);
              res.setHeader("Location", mount);
              res.setHeader("Cache-Control", "no-store");
              res.setHeader("Referrer-Policy", "no-referrer");
              res.statusCode = 303;
            } else {
              const canHaveBody = req.method !== "HEAD" && ![204, 205, 304].includes(frame.status);
              if (!canHaveBody) responseLength = 0;
              else if (outgoing["content-length"] !== undefined) {
                const length = outgoing["content-length"];
                if (typeof length !== "string" || !/^\d+$/.test(length)) return fail(agentError("Invalid upstream length"));
                responseLength = Number(length);
              }
              if ((responseLength ?? 0) > BODY_LIMIT) return fail(agentError("Response exceeds 100 MiB"));
              res.writeHead(frame.status, outgoing);
            }
            break;
          }
          case "http.data": {
            if (!receivedResponse || typeof frame.data !== "string") return fail(agentError("Invalid upstream data"));
            const chunk = Buffer.from(frame.data, "base64");
            responseBytes += chunk.length;
            if (responseBytes > BODY_LIMIT) return fail(agentError("Response exceeds 100 MiB"));
            if (responseLength !== undefined && responseBytes > responseLength) return fail(agentError("Invalid upstream length"));
            if (!exchange && !res.write(chunk)) tunnel.pause(streamId);
            break;
          }
          case "http.end":
            if (!receivedResponse) return fail(agentError("Upstream response missing"));
            if (responseLength !== undefined && responseBytes !== responseLength) return fail(agentError("Incomplete upstream response"));
            if (cleanup()) {
              if (!req.complete) {
                tunnel.send({ type: "http.abort", streamId, reason: "response-complete" });
                req.resume();
              }
              exchange?.();
              res.end();
              resolve();
            }
            break;
          case "http.error":
            fail(agentError(exchange ? "Web UI token exchange failed" : "Upstream HTTP stream failed"));
            break;
        }
      } catch {
        fail(agentError("Invalid upstream response"));
      }
    });

    res.once("close", disconnected);
    res.on("drain", drain);
    req.once("error", disconnected);
    const hasBody = !exchange && (contentLength > 0 || req.headers["transfer-encoding"] !== undefined);
    tunnel.send({ type: "http.open", streamId, method: exchange ? "GET" : req.method ?? "GET", path, headers, hasBody },
      error => { if (error) fail(offline()); });
    if (hasBody) {
      req.on("data", upload);
      req.once("end", uploadEnd);
    } else {
      uploadEnd();
    }
  });
}

export function proxyWs(ws: WebSocket, tunnel: Tunnel, path: string, headers: Record<string, string>) {
  const streamId = randomId("ws");
  tunnel.receive(streamId, frame => {
    if (!frame) return closePeer(ws, 1011, "Host disconnected");
    if (frame.type === "ws.close") return closePeer(ws, frame.code ?? 1000, frame.reason);
    if (frame.type === "ws.frame" && typeof frame.data === "string" && ws.readyState === WebSocket.OPEN) {
      if (ws.bufferedAmount > BUFFER_LIMIT) return closePeer(ws, 1013, "WebSocket client too slow");
      const data = Buffer.from(frame.data, "base64");
      ws.send(data, { binary: frame.opcode === "binary" });
    }
  });
  ws.on("message", (raw, binary) => {
    if (tunnel.ws.bufferedAmount > BUFFER_LIMIT) return closePeer(ws, 1013, "Host tunnel too busy");
    tunnel.send({ type: "ws.frame", streamId, opcode: binary ? "binary" : "text", data: bytes(raw).toString("base64") });
  });
  ws.once("close", (code, reason) => {
    tunnel.finish(streamId);
    tunnel.send({ type: "ws.close", streamId, code, reason: reason.toString() });
  });
  tunnel.send({ type: "ws.open", streamId, path, headers });
}
