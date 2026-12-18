import http from "node:http";
import type { AddressInfo } from "node:net";
import { once } from "node:events";
import WebSocket, { WebSocketServer } from "ws";
import { expect, it, vi } from "vitest";
import type { TunnelFrame } from "@agentdeck/protocol";
import type { HostConfig } from "../src/config.ts";
import { LocalProxy } from "../src/localProxy.ts";
import { Tunnel } from "../src/tunnel.ts";

async function start(server: http.Server): Promise<number> {
  const started = once(server, "listening");
  server.listen(0, "127.0.0.1");
  await started;
  return (server.address() as AddressInfo).port;
}

async function stop(server: http.Server): Promise<void> {
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}

it("streams a chunked body, preserves Host, path and cookies, and aborts a local request", async () => {
  const server = http.createServer((request, response) => {
    if (request.url === "/abort") {
      request.on("close", aborted);
      return;
    }
    response.setHeader("Set-Cookie", ["a=1", "b=2"]);
    response.setHeader("x-seen", [request.method, request.url, request.headers.host].join(" "));
    response.setHeader("x-port-leaked", String("x-agentdeck-port" in request.headers));
    request.pipe(response);
  });
  const aborted = vi.fn();
  const port = await start(server);
  const frames: TunnelFrame[] = [];
  let buffered = 0;
  const proxy = new LocalProxy(frame => {
    frames.push(frame);
    if (frame.type === "http.data") buffered = 5 * 1024 * 1024;
  }, () => buffered);
  const headers = { host: "relay.example:443", "x-agentdeck-port": String(port) };
  try {
    proxy.handle({
      type: "http.open", streamId: "h1", method: "POST", path: "/p?q=%2B", headers, hasBody: true,
    });
    proxy.handle({ type: "http.data", streamId: "h1", data: Buffer.from("abc").toString("base64") });
    proxy.handle({ type: "http.data", streamId: "h1", data: Buffer.from("def").toString("base64") });
    proxy.handle({ type: "http.end", streamId: "h1" });
    await vi.waitFor(() => expect(frames.some(frame => frame.type === "http.data")).toBe(true));
    buffered = 0;
    await vi.waitFor(() => expect(frames.at(-1)).toMatchObject({ type: "http.end" }));
    expect(frames[0]).toMatchObject({
      type: "http.response", status: 200,
      headers: { "set-cookie": ["a=1", "b=2"], "x-seen": "POST /p?q=%2B relay.example:443", "x-port-leaked": "false" },
    });
    expect(frames.flatMap(frame => frame.type === "http.data" ? [Buffer.from(frame.data, "base64").toString()] : []).join(""))
      .toBe("abcdef");
    const request = once(server, "request");
    proxy.handle({ type: "http.open", streamId: "abort", method: "POST", path: "/abort", headers, hasBody: true });
    await request;
    proxy.handle({ type: "http.abort", streamId: "abort" });
    await vi.waitFor(() => expect(aborted).toHaveBeenCalledOnce());
    proxy.handle({ type: "http.open", streamId: "bad", method: "GET", path: "/", headers: {}, hasBody: false });
    expect(frames.at(-1)).toMatchObject({ type: "http.error", streamId: "bad" });
  } finally {
    proxy.disconnect();
    await stop(server);
  }
});

it("blocks loopback proxy requests to unapproved ports when isPortAllowed is set", async () => {
  const frames: TunnelFrame[] = [];
  const proxy = new LocalProxy(frame => frames.push(frame), () => 0, port => port === 19001);
  proxy.handle({ type: "http.open", streamId: "h-deny", method: "GET", path: "/", headers: { "x-agentdeck-port": "18080" }, hasBody: false });
  proxy.handle({ type: "ws.open", streamId: "ws-deny", path: "/", headers: { "x-agentdeck-port": "18080" } });
  expect(frames).toContainEqual(expect.objectContaining({ type: "http.error", streamId: "h-deny", code: "connect-failed" }));
  expect(frames).toContainEqual(expect.objectContaining({ type: "ws.close", streamId: "ws-deny", code: 1008 }));
  proxy.disconnect();
});

it("multiplexes hello, ping, commands, HTTP and WebSocket across a relay connection and reconnects", async () => {
  const local = http.createServer((req, res) => res.end(`${req.headers.host}${req.url}`));
  const localWs = new WebSocketServer({ server: local });
  localWs.on("connection", (peer, req) => {
    peer.on("message", (data, binary) => peer.send(data, { binary }));
    expect(req.headers.host).toBe("relay.example");
    expect(req.url).toBe("/sub/../socket?query=%2B");
    expect(req.headers.cookie).toBe("hello=world");
    expect(peer.protocol).toBe("sample");
  });
  const localPort = await start(local);
  const relayServer = http.createServer();
  const relay = new WebSocketServer({ server: relayServer, path: "/v1/tunnel" });
  const relayPort = await start(relayServer);
  const url = `http://127.0.0.1:${relayPort}`;
  const config: HostConfig = {
    hostId: "h1", hostToken: "secret", hostName: "Example", version: "1.0.0",
    relayUrl: url, pairedAt: "", agents: [], allowedWorkspaces: ["/example"],
  };
  const host = { name: config.hostName, platform: "darwin-arm64", version: config.version,
    allowedWorkspaces: config.allowedWorkspaces, agents: [] };
  const received: TunnelFrame[] = [];
  const headers = { host: "relay.example", "x-agentdeck-port": String(localPort) };
  const state = vi.fn();
  const disconnect = vi.fn();
  const tunnel = new Tunnel(config, {
    info: () => host, state, disconnect,
    frame: (frame, send) => {
      if (frame.type === "cmd" && frame.cmd === "host.info") {
        send({ type: "cmd.result", id: frame.id, ok: true, payload: host });
      }
    },
  });
  const peers: WebSocket[] = [];
  relay.on("connection", (peer, req) => {
    peers.push(peer);
    expect(req.headers.authorization).toBe("Bearer secret");
    expect(req.headers["x-agentdeck-host-id"]).toBe("h1");
    expect(req.headers["x-agentdeck-version"]).toBe("1");
    peer.on("message", data => {
      const frame = JSON.parse(data.toString()) as TunnelFrame;
      received.push(frame);
      if (frame.type !== "hello") return;
      const send = (value: TunnelFrame) => peer.send(JSON.stringify(value));
      send({ type: "hello-ok", relayHost: "relay.example", publicUrl: url, uiMountBase: "/ui/h1/", serverTime: "" });
      if (peers.length > 1) return;
      send({ type: "ping", t: 17 });
      send({ type: "cmd", cmd: "host.info", id: "c1", payload: {} });
      send({ type: "http.open", streamId: "http", method: "GET", path: "/abc?q=1", headers, hasBody: false });
      send({ type: "http.end", streamId: "http" });
      send({ type: "ws.open", streamId: "ws", path: "/sub/../socket?query=%2B", headers: {
        ...headers, cookie: "hello=world", "sec-websocket-protocol": "sample",
      } });
      send({ type: "ws.frame", streamId: "ws", opcode: "text", data: Buffer.from("привет").toString("base64") });
      send({ type: "ws.frame", streamId: "ws", opcode: "binary", data: "AP8=" });
    });
  });
  tunnel.start();
  try {
    await vi.waitFor(() => expect(received.filter(frame => frame.type === "ws.frame")).toHaveLength(2));
    await vi.waitFor(() => expect(received).toContainEqual({ type: "http.end", streamId: "http" }));
    expect(received[0]).toEqual({ type: "hello", hostId: "h1", host, version: "1.0.0" });
    expect(received).toContainEqual({ type: "pong", t: 17 });
    expect(received).toContainEqual({ type: "cmd.result", id: "c1", ok: true, payload: host });
    expect(received).toContainEqual({
      type: "http.data", streamId: "http", data: Buffer.from("relay.example/abc?q=1").toString("base64"),
    });
    expect(received).toContainEqual({ type: "ws.frame", streamId: "ws", opcode: "binary", data: "AP8=" });
    expect(received).toContainEqual({
      type: "ws.frame", streamId: "ws", opcode: "text", data: Buffer.from("привет").toString("base64"),
    });
    peers[0].send(JSON.stringify({ type: "ws.close", streamId: "ws", code: 1000, reason: "done" }));
    await vi.waitFor(() => expect(received).toContainEqual({ type: "ws.close", streamId: "ws", code: 1000, reason: "done" }));
    peers[0].terminate();
    await vi.waitFor(() => expect(state.mock.calls.filter(([value]) => value === "online")).toHaveLength(2),
      { timeout: 2_500 });
    expect(received.filter(frame => frame.type === "hello")).toHaveLength(2);
    expect(disconnect).toHaveBeenCalledTimes(1);
  } finally {
    tunnel.stop();
    for (const peer of relay.clients) peer.terminate();
    for (const peer of localWs.clients) peer.terminate();
    relay.close();
    localWs.close();
    await Promise.all([stop(relayServer), stop(local)]);
  }
});

it("keeps a tunnel alive before hello-ok while frames keep arriving", async () => {
  const relayServer = http.createServer();
  const relay = new WebSocketServer({ server: relayServer, path: "/v1/tunnel" });
  const relayPort = await start(relayServer);
  const url = `http://127.0.0.1:${relayPort}`;
  const config: HostConfig = {
    hostId: "h-prehello", hostToken: "secret", hostName: "Prehello", version: "1.0.0",
    relayUrl: url, pairedAt: "", agents: [], allowedWorkspaces: ["/example"],
  };
  const pingTimer = setInterval(() => {
    for (const peer of relay.clients) {
      if (peer.readyState === WebSocket.OPEN) peer.send(JSON.stringify({ type: "ping", t: Date.now() }));
    }
  }, 30);
  let closed = false;
  relay.on("connection", peer => { peer.on("close", () => { closed = true; }); });
  const tunnel = new Tunnel(config, {
    info: () => ({ name: "Prehello", platform: "darwin-arm64", version: "1.0.0", allowedWorkspaces: config.allowedWorkspaces, agents: [] }),
    state: () => {}, disconnect: () => {}, frame: () => {},
  }, undefined, { heartbeatMs: 20, idleTimeoutMs: 80 });
  try {
    tunnel.start();
    await new Promise(resolve => setTimeout(resolve, 180));
    expect(closed).toBe(false);
    expect(relay.clients.size).toBe(1);
  } finally {
    clearInterval(pingTimer);
    tunnel.stop();
    for (const peer of relay.clients) peer.terminate();
    relay.close();
    await stop(relayServer);
  }
});
