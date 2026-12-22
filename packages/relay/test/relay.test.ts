import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import type { AddressInfo } from "node:net";
import type { AuthResponse, HostSummary, PairingClaimResponse, PairingCode, TaskInfo, TunnelFrame } from "../../protocol/src/index.ts";
import { Notifier } from "../src/notify.ts";
import { createRelayServer, type RelayOptions } from "../src/server.ts";

const loginData = { email: "OWNER@example.com", password: "example password", displayName: "Owner" };
const agent = { id: "dsh", name: "DSH", kind: "acp", capabilities: { acp: true, webUi: true }, status: "running" };
const meta = { name: "Test Mac", platform: "darwin-arm64", version: "1.0.0", agents: [agent] };
const cleanup: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
});

async function setup(options: Partial<RelayOptions> = {}) {
  const dir = await mkdtemp(join(tmpdir(), "agentdeck-relay-test-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const relay = await createRelayServer({ port: 0, dataDir: dir, ...options });
  cleanup.push(relay.close);
  const api = (path: string, method = "GET", data?: unknown, token?: string, headers?: Record<string, string>) =>
    fetch(relay.url + path, {
      method, redirect: "manual", body: data === undefined ? undefined : JSON.stringify(data),
      headers: { ...(data === undefined ? {} : { "Content-Type": "application/json" }),
        ...(token ? { Authorization: "Bearer " + token } : {}), ...headers },
    });
  const register = async (data = loginData) => {
    const response = await api("/v1/auth/register", "POST", data);
    expect(response.status).toBe(201);
    return { ...(await body<AuthResponse>(response)), cookie: sessionCookie(response), cookieHeader: response.headers.get("set-cookie")! };
  };
  const makeCode = async (token: string) => {
    const response = await api("/v1/pairing/codes", "POST", undefined, token);
    expect(response.status).toBe(201);
    return body<PairingCode>(response);
  };
  const claim = (code: string) => api("/v1/pairing/claim", "POST", { code, host: meta });
  const pair = async (token: string) => {
    const response = await claim((await makeCode(token)).code);
    expect(response.status).toBe(200);
    return body<PairingClaimResponse>(response);
  };
  return { relay, dir, api, register, makeCode, claim, pair };
}

type Setup = Awaited<ReturnType<typeof setup>>;
const body = <T>(res: Response) => res.json() as Promise<T>;
const sessionCookie = (res: Response) => res.headers.get("set-cookie")!.split(";")[0];
const authorization = (accessToken: string) => ({ Authorization: "Bearer " + accessToken });

function connect(env: Setup, path: string, headers: Record<string, string>, protocols?: string[]) {
  const ws = new WebSocket(env.relay.url.replace(/^http/, "ws") + path, protocols, { headers });
  ws.on("error", () => {});
  cleanup.push(async () => {
    if (ws.readyState === WebSocket.CLOSED) return;
    const closed = new Promise<void>(resolve => ws.once("close", () => resolve()));
    ws.terminate();
    await closed;
  });
  return ws;
}

function rejectedUpgrade(env: Setup, path: string, headers: Record<string, string>) {
  return new Promise<{ status: number | undefined; text: string }>((resolve, reject) => {
    const url = env.relay.url.replace(/^http/, "ws") + path;
    const ws = new WebSocket(url, { headers });
    ws.once("error", reject);
    ws.once("open", () => {
      ws.terminate();
      reject(new Error("Unexpected upgrade"));
    });
    ws.once("unexpected-response", (_request, response) => {
      let text = "";
      response.setEncoding("utf8");
      response.on("data", chunk => { text += chunk; });
      response.once("end", () => {
        ws.off("error", reject);
        ws.on("error", () => {});
        ws.terminate();
        resolve({ status: response.statusCode, text });
      });
      response.once("error", reject);
    });
  });
}

function tunnelHeaders(host: PairingClaimResponse) {
  return { ...authorization(host.hostToken), "X-AgentDeck-Host-Id": host.hostId, "X-AgentDeck-Version": "1" };
}

async function fakeHost(env: Setup, host: PairingClaimResponse,
  handle: (frame: TunnelFrame, send: (frame: TunnelFrame) => void) => void = () => {},
  helloAgents?: unknown[]) {
  const ws = connect(env, "/v1/tunnel", tunnelHeaders(host));
  const send = (frame: TunnelFrame) => ws.send(JSON.stringify(frame));
  const hello = new Promise<TunnelFrame>(resolve => {
    ws.on("message", data => {
      const frame = JSON.parse(data.toString()) as TunnelFrame;
      if (frame.type === "hello-ok") resolve(frame);
      else if (frame.type === "ping") send({ type: "pong", t: frame.t });
      else handle(frame, send);
    });
  });
  await once(ws, "open");
  send({ type: "hello", hostId: host.hostId, version: meta.version,
    host: { ...meta, agents: helloAgents ?? [{ ...agent, kind: "acp", status: "running", builtin: true }], allowedWorkspaces: [] } });
  expect(await hello).toMatchObject({ type: "hello-ok", uiMountBase: `/ui/${host.hostId}/` });
  return { ws, send };
}

function fakeUi(env: Setup, host: PairingClaimResponse) {
  const seen: TunnelFrame[] = [];
  let upload = Buffer.alloc(0);
  const fake = fakeHost(env, host, (frame, send) => {
    seen.push(frame);
    if (frame.type === "cmd" && frame.cmd === "ui.bootstrap") {
      send({ type: "cmd.result", id: frame.id, ok: true, payload: {
        tokenUrl: `http://127.0.0.1:12345/ui/${host.hostId}/?token=launch-secret`, port: 12345,
        publicPath: `/ui/${host.hostId}/`,
      } });
    }
    if (frame.type === "http.open" && !frame.hasBody) {
      const enter = frame.path.startsWith("/?token=");
      send({ type: "http.response", streamId: frame.streamId, status: enter ? 303 : 200, hasBody: !enter,
        headers: enter ? { "Set-Cookie": ["dsh-auth-1=upstream; Path=/; HttpOnly", "ad_sess=spoof; Path=/"],
          location: "/?secret=ignored" } : { "content-type": "text/plain", "set-cookie": ["other=value; Path=/other; Domain=localhost"] } });
      if (!enter) send({ type: "http.data", streamId: frame.streamId, data: Buffer.from("proxied page").toString("base64") });
      send({ type: "http.end", streamId: frame.streamId });
    }
    if (frame.type === "http.data") upload = Buffer.concat([upload, Buffer.from(frame.data, "base64")]);
    if (frame.type === "http.end" && upload.length) {
      send({ type: "http.response", streamId: frame.streamId, status: 201, hasBody: true, headers: {} });
      send({ type: "http.data", streamId: frame.streamId, data: upload.toString("base64") });
      send({ type: "http.end", streamId: frame.streamId });
      upload = Buffer.alloc(0);
    }
    if (frame.type === "ws.frame") send(frame);
  });
  return { ready: fake, seen };
}

async function enterUi(env: Setup, host: PairingClaimResponse, owner: Awaited<ReturnType<Setup["register"]>>) {
  const response = await env.api(`/v1/hosts/${host.hostId}/ui/bootstrap`, "POST", { agentId: "dsh" }, owner.accessToken);
  expect(response.status).toBe(200);
  const ticket = await body<{ enterPath: string; expiresAt: string }>(response);
  expect(ticket.enterPath).not.toContain("launch-secret");
  const enter = await env.api(ticket.enterPath, "GET", undefined, undefined, { Cookie: owner.cookie });
  return { ticket, enter };
}

describe("relay API and tunnel", () => {
  it("authenticates, rotates refresh tokens once, revokes sessions and persists accounts", async () => {
    const env = await setup();
    expect((env.relay.httpServer.address() as AddressInfo).port).toBe(env.relay.port);
    expect(await body(await env.api("/v1/healthz"))).toMatchObject({ version: "1.0.0", ok: true });
    expect((await env.api("/v1/me")).status).toBe(401);
    expect((await env.api("/v1/auth/register", "POST", { ...loginData, password: "short" })).status).toBe(400);
    const owner = await env.register();
    expect(owner.cookieHeader).toMatch(/HttpOnly; SameSite=Lax; Path=\/; Max-Age=2592000/);
    expect(owner.cookieHeader).not.toContain("Secure");
    expect(owner.user.email).toBe("owner@example.com");
    expect((await env.api("/v1/auth/register", "POST", loginData)).status).toBe(409);
    expect((await env.api("/v1/auth/login", "POST", { ...loginData, password: "incorrect" })).status).toBe(401);
    const login = await env.api("/v1/auth/login", "POST", loginData);
    expect(login.status).toBe(200);
    expect(sessionCookie(login)).not.toBe(owner.cookie);

    const refreshed = await Promise.all([0, 1].map(() => env.api("/v1/auth/refresh", "POST", { refreshToken: owner.refreshToken })));
    expect(refreshed.map(r => r.status).sort()).toEqual([200, 401]);
    const next = await body<AuthResponse>(refreshed.find(r => r.ok)!);
    expect(await body(await env.api("/v1/me", "GET", undefined, next.accessToken))).toEqual({ user: owner.user });
    expect((await env.api("/v1/me", "GET", undefined, next.accessToken + ".")).status).toBe(401);
    expect((await env.api("/v1/auth/logout", "POST", undefined, next.accessToken)).status).toBe(204);
    expect((await env.api("/v1/me", "GET", undefined, next.accessToken)).status).toBe(401);
    expect((await env.api("/v1/auth/refresh", "POST", { refreshToken: next.refreshToken })).status).toBe(401);

    const disk = await readFile(join(env.dir, "agentdeck.json"), "utf8");
    expect(disk).not.toContain(loginData.password);
    expect(disk).not.toContain(owner.refreshToken);
    await env.relay.close();
    const restarted = await createRelayServer({ port: 0, dataDir: env.dir, allowRegistration: false });
    cleanup.push(restarted.close);
    const credentials = await body<AuthResponse>(login);
    expect((await fetch(restarted.url + "/v1/me", { headers: authorization(credentials.accessToken) })).status).toBe(200);
    expect((await fetch(restarted.url + "/v1/auth/register", { method: "POST", body: JSON.stringify(loginData) })).status).toBe(403);
  });

  it("claims a code once, rejects expiry and enforces host ownership", async () => {
    const env = await setup();
    const owner = await env.register();
    const other = await env.register({ ...loginData, email: "other@example.com" });
    const code = await env.makeCode(owner.accessToken);
    expect(code.code).toMatch(/^[23456789A-HJ-NP-Z]{4}-[23456789A-HJ-NP-Z]{4}$/);
    expect(code.hostCommandHint).toContain(env.relay.url);
    const claims = await Promise.all([env.claim(code.code), env.claim(code.code)]);
    expect(claims.map(r => r.status).sort()).toEqual([200, 404]);
    const host = await body<PairingClaimResponse>(claims.find(r => r.ok)!);
    expect(host.hostToken).toMatch(/^[0-9a-f]{64}$/);
    expect((await env.api(`/v1/hosts/${host.hostId}`, "GET", undefined, other.accessToken)).status).toBe(404);
    const renamed = await env.api(`/v1/hosts/${host.hostId}`, "PATCH", { name: "Renamed" }, owner.accessToken);
    expect(await body(renamed)).toMatchObject({ host: { name: "Renamed", online: false } });

    const expiring = await env.makeCode(owner.accessToken);
    vi.spyOn(Date, "now").mockReturnValue(Date.parse(expiring.expiresAt));
    expect((await env.claim(expiring.code)).status).toBe(404);
    vi.restoreAllMocks();
    const disk = await readFile(join(env.dir, "agentdeck.json"), "utf8");
    expect(disk).not.toContain(host.hostToken);
    expect(disk).not.toContain(expiring.code);
  });

  it("negotiates the tunnel, rejects a bad token and version, and revokes a deleted host", async () => {
    const env = await setup();
    const owner = await env.register();
    const host = await env.pair(owner.accessToken);
    expect((await rejectedUpgrade(env, "/v1/tunnel", { ...tunnelHeaders(host), ...authorization("bad") })).status).toBe(401);
    const unsupported = await rejectedUpgrade(env, "/v1/tunnel", { ...tunnelHeaders(host), "X-AgentDeck-Version": "2" });
    expect(unsupported).toMatchObject({ status: 400, text: expect.stringContaining("unsupported-version") });
    const fake = await fakeHost(env, host);
    const hosts = await body<{ hosts: HostSummary[] }>(await env.api("/v1/hosts", "GET", undefined, owner.accessToken));
    expect(hosts.hosts[0]).toMatchObject({ online: true, agents: [agent] });
    const closed = once(fake.ws, "close");
    expect((await env.api(`/v1/hosts/${host.hostId}`, "DELETE", undefined, owner.accessToken)).status).toBe(204);
    await closed;
    expect((await rejectedUpgrade(env, "/v1/tunnel", tunnelHeaders(host))).status).toBe(401);
  });

  it("passes agent REST commands through the tunnel and maps host errors", async () => {
    const env = await setup();
    const owner = await env.register();
    const host = await env.pair(owner.accessToken);
    const path = `/v1/hosts/${host.hostId}/agents`;
    expect((await env.api(path, "GET", undefined, owner.accessToken)).status).toBe(503);
    const received: TunnelFrame[] = [];
    const fake = await fakeHost(env, host, (frame, send) => {
      if (frame.type !== "cmd") return;
      received.push(frame);
      if (frame.cmd === "agent.stop") {
        send({ type: "cmd.result", id: frame.id, ok: false, error: { code: "agent-not-running", message: "Stopped" } });
      } else {
        const payload = frame.cmd === "agents.list" ? { agents: [agent] } :
          frame.cmd === "agents.remove" ? { ok: true } : { agent };
        send({ type: "cmd.result", id: frame.id, ok: true, payload });
      }
    });
    const request = (suffix = "", method = "GET", data?: unknown) => env.api(path + suffix, method, data, owner.accessToken);
    expect(await body(await request())).toEqual({ agents: [agent] });
    expect((await request("", "POST", { name: "New", kind: "exec", command: "program" })).status).toBe(201);
    expect((await request("/dsh", "PATCH", { name: "Renamed" })).status).toBe(200);
    expect((await request("/dsh/start", "POST")).status).toBe(202);
    const stopped = await request("/dsh/stop", "POST");
    expect(stopped.status).toBe(409);
    expect(await body(stopped)).toMatchObject({ error: { code: "agent-error", details: { code: "agent-not-running" } } });
    expect((await request("/dsh", "DELETE")).status).toBe(204);
    expect(received).toContainEqual(expect.objectContaining({ cmd: "agents.update", payload: { agentId: "dsh", patch: { name: "Renamed" } } }));
    fake.send({ type: "event", topic: "agents.changed", payload: { agents: [] } });
    await vi.waitFor(async () => {
      const hosts = await body<{ hosts: HostSummary[] }>(await env.api("/v1/hosts", "GET", undefined, owner.accessToken));
      expect(hosts.hosts[0].agents).toEqual([]);
    });
  });

  it("times out unanswered commands without taking their tunnel offline", async () => {
    const env = await setup();
    const owner = await env.register();
    const host = await env.pair(owner.accessToken);
    let received!: () => void;
    const sent = new Promise<void>(resolve => { received = resolve; });
    await fakeHost(env, host, frame => {
      if (frame.type === "cmd" && frame.cmd === "agents.list") received();
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const response = env.api(`/v1/hosts/${host.hostId}/agents`, "GET", undefined, owner.accessToken);
      await sent;
      await vi.advanceTimersByTimeAsync(10_001);
      expect((await response).status).toBe(504);
    } finally {
      vi.useRealTimers();
    }
    const hosts = await body<{ hosts: HostSummary[] }>(
      await env.api("/v1/hosts", "GET", undefined, owner.accessToken),
    );
    expect(hosts.hosts[0].online).toBe(true);
  });

  it("exchanges Web UI tickets privately, scopes cookies and streams HTTP with the public Host", async () => {
    const env = await setup({ publicUrl: "https://relay.example.test:8443" });
    const owner = await env.register();
    expect(owner.cookieHeader).toContain("Secure");
    const host = await env.pair(owner.accessToken);
    const fake = fakeUi(env, host);
    await fake.ready;
    const { ticket, enter } = await enterUi(env, host, owner);
    const mount = `/ui/${host.hostId}/`;
    expect(enter.status).toBe(303);
    expect(enter.headers.get("location")).toBe(mount);
    expect(enter.headers.getSetCookie()).toEqual([`dsh-auth-1=upstream; HttpOnly; Path=${mount}; Secure`]);
    expect((await env.api(ticket.enterPath, "GET", undefined, undefined, { Cookie: owner.cookie })).status).toBe(404);
    expect((await env.api(mount)).status).toBe(401);
    const cookies = owner.cookie + "; dsh-auth-1=upstream";
    const page = await env.api(mount + "a%2Fb?some=%2F", "GET", undefined, undefined, {
      Cookie: cookies, "x-agentdeck-port": "65535",
    });
    expect(await page.text()).toBe("proxied page");
    expect(page.headers.getSetCookie()).toEqual([`other=value; Path=${mount}; Secure`]);
    expect(fake.seen).toContainEqual(expect.objectContaining({
      type: "http.open", path: "/?token=launch-secret", headers: { host: "relay.example.test:8443", "x-agentdeck-port": "12345" },
    }));
    expect(fake.seen).toContainEqual(expect.objectContaining({
      type: "http.open", path: "/a%2Fb?some=%2F", headers: expect.objectContaining({
        host: "relay.example.test:8443", cookie: "dsh-auth-1=upstream", "x-agentdeck-port": "12345",
      }),
    }));
    expect((await env.api(mount, "POST", { message: "blocked" }, undefined, { Cookie: cookies })).status).toBe(403);
    const upload = await env.api(mount + "upload", "POST", { message: "echo" }, undefined, {
      Cookie: cookies, Origin: "https://relay.example.test:8443",
    });
    expect(upload.status).toBe(201);
    expect(await body(upload)).toEqual({ message: "echo" });
    const oversized = await new Promise<number | undefined>((resolve, reject) => {
      const req = request(env.relay.url + mount + "upload", {
        method: "POST",
        headers: { Cookie: cookies, Origin: "https://relay.example.test:8443", "Content-Length": 100 * 1024 * 1024 + 1 },
      }, response => {
        response.resume();
        resolve(response.statusCode);
      });
      req.once("error", reject);
      req.end();
    });
    expect(oversized).toBe(413);
    expect(await readFile(join(env.dir, "agentdeck.json"), "utf8")).not.toContain("launch-secret");
  });

  it("proxies WebSocket text and binary data and rejects a cross-origin handshake", async () => {
    const env = await setup();
    const owner = await env.register();
    const host = await env.pair(owner.accessToken);
    const fake = fakeUi(env, host);
    await fake.ready;
    await enterUi(env, host, owner);
    const path = `/ui/${host.hostId}/socket?q=1`;
    expect((await rejectedUpgrade(env, path, { Cookie: owner.cookie })).status).toBe(403);
    expect((await rejectedUpgrade(env, path, { Cookie: owner.cookie, Origin: "https://different.example" })).status).toBe(403);
    const ws = connect(env, path, { Cookie: owner.cookie, Origin: env.relay.url }, ["agentdeck-test"]);
    await once(ws, "open");
    expect(ws.protocol).toBe("agentdeck-test");
    const text = once(ws, "message");
    ws.send("hello");
    const [textData, textBinary] = await text;
    expect([textData.toString(), textBinary]).toEqual(["hello", false]);
    const binary = once(ws, "message");
    ws.send(Buffer.from([0, 255, 7]));
    expect(await binary).toEqual([Buffer.from([0, 255, 7]), true]);
    expect(fake.seen).toContainEqual(expect.objectContaining({
      type: "ws.open", path: "/socket?q=1", headers: expect.objectContaining({
        host: new URL(env.relay.url).host, upgrade: "websocket", "sec-websocket-protocol": "agentdeck-test",
      }),
    }));
    const closed = once(ws, "close");
    ws.close(1000, "done");
    await closed;
    await vi.waitFor(() => expect(fake.seen).toContainEqual(expect.objectContaining({ type: "ws.close", code: 1000 })));
  });

  it("passes ACP text unchanged after readiness and closes the channel on logout", async () => {
    const env = await setup();
    const owner = await env.register();
    const host = await env.pair(owner.accessToken);
    const acpFrames: TunnelFrame[] = [];
    const fake = await fakeHost(env, host, (frame, send) => {
      acpFrames.push(frame);
      if (frame.type === "acp.open") setImmediate(() => send({ type: "acp.ready", channelId: frame.channelId }));
      if (frame.type === "acp.frame") send(frame);
    });
    const path = `/v1/acp/${host.hostId}/dsh`;
    expect((await rejectedUpgrade(env, path, {})).status).toBe(401);
    const ws = connect(env, path, authorization(owner.accessToken));
    await once(ws, "open");
    const reply = once(ws, "message");
    const request = '{"jsonrpc":"2.0", "id":12, "method":"x/custom", "params":{"hello":true}}';
    ws.send(request);
    expect((await reply)[0].toString()).toBe(request);
    const event = once(ws, "message");
    const open = acpFrames.find(frame => frame.type === "acp.open")!;
    expect(open.agentId).toBe("dsh");
    fake.send({ type: "acp.frame", channelId: open.channelId, data: '{"jsonrpc":"2.0","method":"session/update"}' });
    expect((await event)[0].toString()).toContain("session/update");
    const close = once(ws, "close");
    expect((await env.api("/v1/auth/logout", "POST", undefined, owner.accessToken)).status).toBe(204);
    expect((await close)[0]).toBe(1008);
    await vi.waitFor(() => expect(acpFrames).toContainEqual({ type: "acp.close", channelId: open.channelId }));
  });

  it("replays early task output, delivers live output and terminal status, and cancels via host", async () => {
    const env = await setup();
    const owner = await env.register();
    const host = await env.pair(owner.accessToken);
    const encoded = (text: string) => Buffer.from(text).toString("base64");
    const fake = await fakeHost(env, host, (frame, send) => {
      if (frame.type !== "cmd") return;
      if (frame.cmd === "task.create") {
        send({ type: "event", topic: "task.output", payload: { taskId: "task1", stream: "stdout", data: encoded("early") } });
        send({ type: "cmd.result", id: frame.id, ok: true, payload: { taskId: "task1" } });
      }
      if (frame.cmd === "task.cancel") {
        send({ type: "cmd.result", id: frame.id, ok: true, payload: { ok: true } });
        send({ type: "event", topic: "task.status", payload: { taskId: "task1", status: "cancelled", exitCode: null } });
      }
    });
    const create = await env.api(`/v1/hosts/${host.hostId}/agents/exec/tasks`, "POST", { prompt: "test" }, owner.accessToken);
    expect(create.status).toBe(201);
    expect(await body(create)).toEqual({ taskId: "task1", status: "running" });
    const ws = connect(env, "/v1/tasks/task1/stream", authorization(owner.accessToken));
    const frames: unknown[] = [];
    ws.on("message", data => frames.push(JSON.parse(data.toString())));
    await once(ws, "open");
    const closed = once(ws, "close");
    fake.send({ type: "event", topic: "task.output", payload: { taskId: "task1", stream: "stderr", data: encoded("live") } });
    await vi.waitFor(() => expect(frames).toHaveLength(2));
    expect((await env.api("/v1/tasks/task1/cancel", "POST", undefined, owner.accessToken)).status).toBe(202);
    expect((await closed)[0]).toBe(1000);
    expect(frames).toEqual([
      { type: "output", stream: "stdout", data: encoded("early") },
      { type: "output", stream: "stderr", data: encoded("live") },
      { type: "status", status: "cancelled", exitCode: null },
    ]);
    const result = await body<{ task: TaskInfo }>(await env.api("/v1/tasks/task1", "GET", undefined, owner.accessToken));
    expect(result.task).toMatchObject({ status: "cancelled", bytes: 9, exitCode: null, finishedAt: expect.any(String) });
  });

  it("rate-limits repeated login and pairing requests", async () => {
    const env = await setup();
    for (let i = 0; i < 10; i++) {
      expect((await env.api("/v1/auth/login", "POST", {})).status).toBe(400);
      expect((await env.claim("ZZZZ-ZZZZ")).status).toBe(404);
    }
    const blocked = await env.api("/v1/auth/login", "POST", loginData);
    expect(blocked.status).toBe(429);
    expect(await body(blocked)).toMatchObject({ error: { code: "rate-limited" } });
    expect((await env.claim("ZZZZ-ZZZZ")).status).toBe(429);
  });

  it("proxies host management tools, triggers notifications, serves PWA and downloads APK", async () => {
    const fetchMock = vi.fn(async () => new Response("ok", { status: 200 }));
    const notifier = new Notifier({ telegramBotToken: "bot123", telegramChatId: "chat99", fetchImpl: fetchMock as unknown as typeof fetch });
    const apkDir = await mkdtemp(join(tmpdir(), "agentdeck-apk-test-"));
    cleanup.push(() => rm(apkDir, { recursive: true, force: true }));
    const apkFile = join(apkDir, "app.apk");
    await writeFile(apkFile, "PK-APK-TEST");
    await writeFile(join(apkDir, "install-windows.ps1"), "Write-Host 'AgentDeck'\n");
    await writeFile(join(apkDir, "agentdeck-host-windows.zip"), "PK-WIN-ZIP");
    await writeFile(join(apkDir, "install-linux.sh"), "#!/usr/bin/env bash\n# AgentDeck Linux\n");
    await writeFile(join(apkDir, "agentdeck-host-linux.tar.gz"), "GZ-LINUX-TGZ");

    const env = await setup({ notifier, apkPath: apkFile, downloadDir: apkDir });
    const owner = await env.register();
    const host = await env.pair(owner.accessToken);
    const seenCmds: string[] = [];
    const fake = await fakeHost(env, host, (frame, send) => {
      if (frame.type === "acp.open") setImmediate(() => send({ type: "acp.ready", channelId: frame.channelId }));
      if (frame.type === "acp.frame") send(frame);
      if (frame.type !== "cmd") return;
      seenCmds.push(frame.cmd);
      const payloads: Record<string, unknown> = {
        "agents.rescan": { agents: [agent] },
        "workspaces.list": { allowedWorkspaces: ["/work"] },
        "workspaces.update": { allowedWorkspaces: ["/work", "D:\\Repo"] },
        "workspaces.browse": { path: "/work", parent: "/", entries: [{ name: "sub", path: "/work/sub", isDir: true }], roots: ["/work"] },
        "host.logs": { path: "/logs/host.log", lines: ["INFO started"] },
        "git.summary": { branch: "main", status: "M a.ts", diffStat: "1 file", diff: "+ok", truncated: false, clean: false },
      };
      send({ type: "cmd.result", id: frame.id, ok: true, payload: payloads[frame.cmd] ?? {} });
    });

    expect((await env.api(`/v1/hosts/${host.hostId}/rescan`, "POST", {}, owner.accessToken)).status).toBe(200);
    expect(await body(await env.api(`/v1/hosts/${host.hostId}/workspaces`, "GET", undefined, owner.accessToken))).toEqual({ allowedWorkspaces: ["/work"] });
    expect(await body(await env.api(`/v1/hosts/${host.hostId}/workspaces`, "PATCH", { allowedWorkspaces: ["/work", "D:\\Repo"] }, owner.accessToken)))
      .toEqual({ allowedWorkspaces: ["/work", "D:\\Repo"] });
    expect(await body(await env.api(`/v1/hosts/${host.hostId}/workspaces/browse`, "POST", {}, owner.accessToken)))
      .toMatchObject({ path: "/work", entries: [{ name: "sub" }] });
    expect(await body(await env.api(`/v1/hosts/${host.hostId}/logs`, "GET", undefined, owner.accessToken)))
      .toMatchObject({ lines: ["INFO started"] });
    expect(await body(await env.api(`/v1/hosts/${host.hostId}/git`, "POST", { cwd: "/work" }, owner.accessToken)))
      .toMatchObject({ branch: "main", clean: false });
    expect(seenCmds).toEqual(["agents.rescan", "workspaces.list", "workspaces.update", "workspaces.browse", "host.logs", "git.summary"]);

    fake.send({ type: "event", topic: "agent.notification", payload: { kind: "permission", title: "Run rm?", body: "tool" } });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect((fetchMock.mock.calls[0] as any)[0]).toContain("api.telegram.org/botbot123/sendMessage");

    const pwa = await env.api("/");
    expect(pwa.status).toBe(200);
    const pwaHtml = await pwa.text();
    expect(pwaHtml).toContain("AgentDeck");
    expect(pwa.headers.get("content-security-policy")).not.toContain("script-src 'self' 'unsafe-inline'");
    expect(pwaHtml).not.toMatch(/\son(?:click|change)=/i);
    const appJs = await env.api("/app.js");
    expect(appJs.status).toBe(200);
    const appSource = await appJs.text();
    expect(appSource).toContain("refreshAccessToken");
    expect(() => new Function(appSource)).not.toThrow();
    expect((await env.api("/manifest.webmanifest")).status).toBe(200);
    expect((await env.api("/sw.js")).status).toBe(200);

    // Cookie + same-origin WebSocket upgrade for PWA works, cross-origin rejected.
    expect((await rejectedUpgrade(env, `/v1/acp/${host.hostId}/dsh`, { Cookie: owner.cookie, Origin: "https://evil.example" })).status).toBe(403);
    const pwaWs = connect(env, `/v1/acp/${host.hostId}/dsh`, { Cookie: owner.cookie, Origin: env.relay.url });
    await once(pwaWs, "open");
    const echo = once(pwaWs, "message");
    pwaWs.send('{"jsonrpc":"2.0","id":1,"method":"x/ping"}');
    expect((await echo)[0].toString()).toContain("x/ping");

    expect((await env.api("/download/agentdeck.apk")).status).toBe(401);
    const apkHead = await env.api("/download/agentdeck.apk", "HEAD", undefined, owner.accessToken);
    expect(apkHead.status).toBe(200);
    expect(apkHead.headers.get("content-length")).toBe(String("PK-APK-TEST".length));
    expect(await apkHead.text()).toBe("");
    const apkRes = await env.api("/download/agentdeck.apk", "GET", undefined, owner.accessToken);
    expect(apkRes.status).toBe(200);
    expect(await apkRes.text()).toBe("PK-APK-TEST");

    const health = await body<{ ok: boolean; version: string; appVersion: string }>(await env.api("/v1/healthz"));
    expect(health).toMatchObject({ ok: true, version: "1.0.0", appVersion: "0.0.42" });

    // Installers, host bundles and version metadata are public downloads; only the APK stays gated.
    const verRes = await env.api("/download/version.json");
    expect(verRes.status).toBe(200);
    expect(await body(verRes)).toMatchObject({ appVersion: "0.0.42", versionCode: 42, githubRepo: "anton911vh-a11y/agentdeck", apkSize: 11 });

    const psRes = await env.api("/download/install-windows.ps1");
    expect(psRes.status).toBe(200);
    expect(await psRes.text()).toContain("AgentDeck");

    const zipRes = await env.api("/download/agentdeck-host-windows.zip");
    expect(zipRes.status).toBe(200);
    expect(await zipRes.text()).toBe("PK-WIN-ZIP");

    const shRes = await env.api("/download/install-linux.sh");
    expect(shRes.status).toBe(200);
    expect(await shRes.text()).toContain("AgentDeck Linux");

    const tgzRes = await env.api("/download/agentdeck-host-linux.tar.gz");
    expect(tgzRes.status).toBe(200);
    expect(await tgzRes.text()).toBe("GZ-LINUX-TGZ");
  });

  it("promotes first user to single admin and supports admin user management even when public registration is disabled", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agentdeck-admin-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    // Start with open registration so the first user registers as admin.
    const env1 = await setup({ dataDir: dir, allowRegistration: true });
    const admin = await env1.register({ email: "owner@example.com", password: "AdminPass123!", displayName: "Owner" });
    expect(admin.user.role).toBe("admin");
    await env1.relay.close();

    // Restart on same dataDir with public registration disabled.
    const env = await setup({ dataDir: dir, allowRegistration: false });
    const loginRes = await env.api("/v1/auth/login", "POST", { email: "owner@example.com", password: "AdminPass123!" });
    expect(loginRes.status).toBe(200);
    const adminAuth = await body<{ user: { id: string; role: string }; accessToken: string }>(loginRes);
    expect(adminAuth.user.role).toBe("admin");

    // Public registration is rejected
    expect((await env.api("/v1/auth/register", "POST", { email: "stranger@example.com", password: "password123" })).status).toBe(403);

    // Admin creates a user with auto-generated password
    const createRes = await env.api("/v1/admin/users", "POST", { email: "friend@example.com", displayName: "Friend" }, adminAuth.accessToken);
    expect(createRes.status).toBe(201);
    const created = await body<{ user: { id: string; email: string; role: string; displayName: string; hostCount: number }; password: string }>(createRes);
    expect(created.user).toMatchObject({ email: "friend@example.com", displayName: "Friend", role: "user", hostCount: 0 });
    expect(created.password.length).toBeGreaterThanOrEqual(8);

    // Created user can log in, sees role === "user", and gets 403 on admin endpoints
    const friendLogin = await env.api("/v1/auth/login", "POST", { email: "friend@example.com", password: created.password });
    expect(friendLogin.status).toBe(200);
    const friendAuth = await body<{ user: { role: string }; accessToken: string }>(friendLogin);
    expect(friendAuth.user.role).toBe("user");
    expect((await env.api("/v1/admin/users", "GET", undefined, friendAuth.accessToken)).status).toBe(403);
    expect((await env.api("/v1/admin/users", "POST", { email: "x@example.com" }, friendAuth.accessToken)).status).toBe(403);

    // Admin lists users
    const listRes = await body<{ users: Array<{ id: string; role: string }> }>(await env.api("/v1/admin/users", "GET", undefined, adminAuth.accessToken));
    expect(listRes.users).toHaveLength(2);
    expect(listRes.users[0].role).toBe("admin");

    // Admin resets friend's password -> old session is revoked, new password works
    const resetRes = await env.api(`/v1/admin/users/${created.user.id}/password`, "POST", { password: "NewPassword99!" }, adminAuth.accessToken);
    expect(resetRes.status).toBe(200);
    expect((await env.api("/v1/me", "GET", undefined, friendAuth.accessToken)).status).toBe(401);
    expect((await env.api("/v1/auth/login", "POST", { email: "friend@example.com", password: "NewPassword99!" })).status).toBe(200);

    // Admin cannot delete themselves
    expect((await env.api(`/v1/admin/users/${adminAuth.user.id}`, "DELETE", undefined, adminAuth.accessToken)).status).toBe(400);

    // Admin deletes friend -> friend can no longer log in
    expect((await env.api(`/v1/admin/users/${created.user.id}`, "DELETE", undefined, adminAuth.accessToken)).status).toBe(204);
    expect((await env.api("/v1/auth/login", "POST", { email: "friend@example.com", password: "NewPassword99!" })).status).toBe(401);
    const listAfter = await body<{ users: Array<{ id: string }> }>(await env.api("/v1/admin/users", "GET", undefined, adminAuth.accessToken));
    expect(listAfter.users).toHaveLength(1);
  });

  it("enforces first-user registration mode and per-IP rate limiting behind trusted proxy", async () => {
    vi.stubEnv("TRUST_PROXY", "true");
    try {
      const env = await setup({ allowRegistration: "first-user" });
      const first = await env.register({ email: "first@example.com", password: "Password123!" });
      expect(first.user.role).toBe("admin");
      expect((await env.api("/v1/auth/register", "POST", { email: "second@example.com", password: "Password123!" })).status).toBe(403);

      for (let i = 0; i < 10; i++) {
        expect((await env.api("/v1/auth/login", "POST", {}, undefined, { "X-AgentDeck-Client-IP": "198.51.100.10" })).status).toBe(400);
      }
      expect((await env.api("/v1/auth/login", "POST", {}, undefined, { "X-AgentDeck-Client-IP": "198.51.100.10" })).status).toBe(429);
      // Distinct forwarded client IP keeps its own rate-limit bucket
      expect((await env.api("/v1/auth/login", "POST", {}, undefined, { "X-AgentDeck-Client-IP": "198.51.100.11" })).status).toBe(400);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("ignores the forwarded client-IP header unless the peer is a trusted proxy", async () => {
    vi.stubEnv("TRUST_PROXY", "true");
    try {
      const env = await setup({ allowRegistration: "first-user", trustedProxies: ["10.0.0.1"] });
      await env.register({ email: "first@example.com", password: "Password123!" });
      // The register call already consumed one slot in the shared loopback auth bucket.
      for (let i = 0; i < 9; i++) {
        expect((await env.api("/v1/auth/login", "POST", {}, undefined, { "X-AgentDeck-Client-IP": "198.51.100.10" })).status).toBe(400);
      }
      expect((await env.api("/v1/auth/login", "POST", {}, undefined, { "X-AgentDeck-Client-IP": "198.51.100.10" })).status).toBe(429);
      // Spoofed forwarded IP cannot bypass the shared loopback bucket because the peer is not trusted.
      expect((await env.api("/v1/auth/login", "POST", {}, undefined, { "X-AgentDeck-Client-IP": "198.51.100.11" })).status).toBe(429);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("enforces room host ownership, membership boundaries and the task action allowlist", async () => {
    const env = await setup();
    const owner = await env.register();
    const ownerHost = await env.pair(owner.accessToken);
    const other = await env.register({ email: "other@example.com", password: "example password", displayName: "Other" });

    // Another user cannot point a new room at someone else's host.
    const hijack = await env.api("/v1/rooms", "POST", { name: "hijack", projectPath: "/work", hostId: ownerHost.hostId }, other.accessToken);
    expect(hijack.status).toBe(400);

    const seen: TunnelFrame[] = [];
    await fakeHost(env, ownerHost, (frame, send) => {
      seen.push(frame);
      if (frame.type === "cmd") send({ type: "cmd.result", id: frame.id, ok: true, payload: {} });
    });
    const created = await env.api("/v1/rooms", "POST", { name: "Owner room", projectPath: "/work", hostId: ownerHost.hostId }, owner.accessToken);
    expect(created.status).toBe(201);
    const roomId = (await body<{ room: { id: string } }>(created)).room.id;

    // Non-members are rejected on every room surface.
    expect((await env.api(`/v1/rooms/${roomId}`, "GET", undefined, other.accessToken)).status).toBe(403);
    expect((await env.api(`/v1/rooms/${roomId}/team`, "GET", undefined, other.accessToken)).status).toBe(403);
    expect((await env.api(`/v1/rooms/${roomId}/tasks`, "GET", undefined, other.accessToken)).status).toBe(403);
    expect((await env.api(`/v1/rooms/${roomId}/knowledge`, "GET", undefined, other.accessToken)).status).toBe(403);
    expect((await env.api(`/v1/rooms/${roomId}/members`, "POST", { userId: other.user.id }, other.accessToken)).status).toBe(403);

    // Unknown task actions are rejected and never forwarded to the host.
    const commandsBefore = seen.filter(frame => frame.type === "cmd").length;
    expect((await env.api(`/v1/rooms/${roomId}/tasks/rtask-000001/drop`, "POST", {}, owner.accessToken)).status).toBe(404);
    expect(seen.filter(frame => frame.type === "cmd").length).toBe(commandsBefore);

    // Allowed actions are forwarded scoped to the room.
    const finish = await env.api(`/v1/rooms/${roomId}/tasks/rtask-000001/finish`, "POST", { outcome: "done" }, owner.accessToken);
    expect(finish.status).toBe(200);
    expect(seen.find(frame => frame.type === "cmd" && frame.cmd === "rooms.tasks.finish"))
      .toMatchObject({ payload: expect.objectContaining({ roomId, taskId: "rtask-000001", outcome: "done" }) });
  });

  it("creates a room from hostIds (desktop client payload) and validates name/path", async () => {
    const env = await setup();
    const owner = await env.register();
    const ownerHost = await env.pair(owner.accessToken);
    const other = await env.register({ email: "other2@example.com", password: "example password", displayName: "Other 2" });
    const otherHost = await env.pair(other.accessToken);

    const missingName = await env.api("/v1/rooms", "POST", { projectPath: "/work", hostIds: [ownerHost.hostId] }, owner.accessToken);
    expect(missingName.status).toBe(400);
    const missingPath = await env.api("/v1/rooms", "POST", { name: "No path", hostIds: [ownerHost.hostId] }, owner.accessToken);
    expect(missingPath.status).toBe(400);

    const created = await env.api("/v1/rooms", "POST", { name: "Desktop room", projectPath: "/work/project", hostIds: [ownerHost.hostId] }, owner.accessToken);
    expect(created.status).toBe(201);
    const room = (await body<{ room: { id: string; hostId: string; name: string; projectPath: string } }>(created)).room;
    expect(room.hostId).toBe(ownerHost.hostId);
    expect(room.name).toBe("Desktop room");
    expect(room.projectPath).toBe("/work/project");

    // hostIds cannot point at a computer owned by somebody else.
    const foreign = await env.api("/v1/rooms", "POST", { name: "Foreign", projectPath: "/work", hostIds: [otherHost.hostId] }, owner.accessToken);
    expect(foreign.status).toBe(400);

    const listed = await env.api("/v1/rooms", "GET", undefined, owner.accessToken);
    expect((await body<{ rooms: Array<{ id: string }> }>(listed)).rooms.map(row => row.id)).toContain(room.id);
  });

  it("builds a room team from members, their computers and harnesses with models", async () => {
    const env = await setup();
    const owner = await env.register();
    const ownerHost = await env.pair(owner.accessToken);
    const zcodeAgent = { id: "zcode", name: "ZCode", kind: "exec", capabilities: { exec: true }, status: "stopped", builtin: true };
    const dshAgent = { id: "dsh", name: "DeepSeek Harness", kind: "acp", capabilities: { acp: true, chat: true }, status: "stopped", builtin: true };
    await fakeHost(env, ownerHost, undefined, [zcodeAgent, dshAgent]);
    const friendRes = await env.api("/v1/admin/users", "POST", { email: "friend@example.com", displayName: "Friend" }, owner.accessToken);
    expect(friendRes.status).toBe(201);
    const friend = await body<{ user: { id: string; email: string }; password: string }>(friendRes);
    const friendLogin = await body<AuthResponse>(await env.api("/v1/auth/login", "POST", { email: friend.user.email, password: friend.password }));
    const friendHost = await env.pair(friendLogin.accessToken);
    await fakeHost(env, friendHost, undefined, [{ id: "codex", name: "Codex", kind: "exec", capabilities: { exec: true }, status: "stopped", builtin: true }]);
    const stranger = await env.register({ email: "stranger@example.com", password: "example password", displayName: "Stranger" });
    const strangerHost = await env.pair(stranger.accessToken);

    const created = await env.api("/v1/rooms", "POST", { name: "Team room", projectPath: "/work", hostIds: [ownerHost.hostId] }, owner.accessToken);
    const roomId = (await body<{ room: { id: string } }>(created)).room.id;
    expect((await env.api(`/v1/rooms/${roomId}/members`, "POST", { userId: friend.user.id }, owner.accessToken)).status).toBe(200);
    expect((await env.api(`/v1/rooms/${roomId}/join`, "POST", {}, friendLogin.accessToken)).status).toBe(200);

    // Friend's host is not usable in the team until its owner explicitly enables it.
    const unconsentedTeam = await env.api(`/v1/rooms/${roomId}/team`, "POST", {
      mode: "manual", members: [{ kind: "agent", hostId: friendHost.hostId, agentId: "codex" }],
    }, owner.accessToken);
    expect(unconsentedTeam.status).toBe(403);
    expect((await env.api(`/v1/rooms/${roomId}/hosts/${friendHost.hostId}/enable`, "POST", {}, owner.accessToken)).status).toBe(403);
    expect((await env.api(`/v1/rooms/${roomId}/hosts/${friendHost.hostId}/enable`, "POST", {}, friendLogin.accessToken)).status).toBe(200);

    const catalogRes = await env.api(`/v1/rooms/${roomId}/catalog`, "GET", undefined, owner.accessToken);
    expect(catalogRes.status).toBe(200);
    const catalog = (await body<{ catalog: any }>(catalogRes)).catalog;
    const ownerEntry = catalog.users.find((u: any) => u.id === owner.user.id);
    expect(ownerEntry).toBeTruthy();
    const ownerZcode = ownerEntry.hosts[0].agents.find((a: any) => a.id === "zcode");
    expect(ownerZcode.defaultModel).toBe("GLM-5.3-Flash");
    expect(ownerZcode.models).toContain("GLM-5.3-Flash");
    expect(ownerEntry.hosts[0].online).toBe(true);
    const friendEntry = catalog.users.find((u: any) => u.id === friend.user.id);
    expect(friendEntry.hosts[0].agents.map((a: any) => a.id)).toEqual(["codex"]);
    expect(catalog.users.some((u: any) => u.id === stranger.user.id)).toBe(false);

    const zcodeActor = `agent:${ownerHost.hostId}:zcode`;
    const codexActor = `agent:${friendHost.hostId}:codex`;
    const saved = await env.api(`/v1/rooms/${roomId}/team`, "POST", {
      mode: "manual", leader: zcodeActor,
      members: [
        { kind: "user", userId: friend.user.id },
        { kind: "host", hostId: ownerHost.hostId },
        { kind: "agent", hostId: ownerHost.hostId, agentId: "zcode" },
        { kind: "agent", hostId: friendHost.hostId, agentId: "codex", model: "gpt-6.2-astra" },
      ],
    }, owner.accessToken);
    expect(saved.status).toBe(200);
    const team = (await body<{ team: any }>(saved)).team;
    expect(team.members).toHaveLength(4);
    expect(team.members.find((m: any) => m.id === zcodeActor)).toMatchObject({
      kind: "agent", agentId: "zcode", model: "GLM-5.3-Flash", userId: owner.user.id, label: "ZCode · Test Mac", role: "leader",
    });
    expect(team.members.find((m: any) => m.id === codexActor)).toMatchObject({
      kind: "agent", agentId: "codex", model: "gpt-6.2-astra", userId: friend.user.id,
    });
    expect(team.members.find((m: any) => m.id === `user:${friend.user.id}`)).toMatchObject({ kind: "user", label: "Friend" });
    expect(team.members.find((m: any) => m.id === `host:${ownerHost.hostId}`)).toMatchObject({ kind: "host", label: "Test Mac" });
    expect(team.leader).toBe(zcodeActor);

    const fetched = await env.api(`/v1/rooms/${roomId}/team`, "GET", undefined, owner.accessToken);
    expect((await body<{ team: any }>(fetched)).team.members).toHaveLength(4);

    // Strangers cannot contribute a computer or user to the team.
    const foreignHost = await env.api(`/v1/rooms/${roomId}/team`, "POST", {
      mode: "manual", members: [{ kind: "host", hostId: strangerHost.hostId }],
    }, owner.accessToken);
    expect(foreignHost.status).toBe(403);
    const foreignUser = await env.api(`/v1/rooms/${roomId}/team`, "POST", {
      mode: "manual", members: [{ kind: "user", userId: stranger.user.id }],
    }, owner.accessToken);
    expect(foreignUser.status).toBe(403);
    // Unknown harnesses and leaders outside the team are rejected.
    const unknownAgent = await env.api(`/v1/rooms/${roomId}/team`, "POST", {
      mode: "manual", members: [{ kind: "agent", hostId: ownerHost.hostId, agentId: "nope" }],
    }, owner.accessToken);
    expect(unknownAgent.status).toBe(400);
    const badLeader = await env.api(`/v1/rooms/${roomId}/team`, "POST", {
      mode: "manual", leader: codexActor, members: [{ kind: "user", userId: friend.user.id }],
    }, owner.accessToken);
    expect(badLeader.status).toBe(400);
    // Only room administrators can change the team.
    const memberTry = await env.api(`/v1/rooms/${roomId}/team`, "POST", { mode: "manual", members: [] }, friendLogin.accessToken);
    expect(memberTry.status).toBe(403);
  });

  it("removes a deleted user's rooms and their memberships/invitations in other rooms", async () => {
    const env = await setup();
    const admin = await env.register();
    const adminHost = await env.pair(admin.accessToken);
    const friendRes = await env.api("/v1/admin/users", "POST", { email: "friend@example.com", displayName: "Friend" }, admin.accessToken);
    expect(friendRes.status).toBe(201);
    const friend = await body<{ user: { id: string; email: string }; password: string }>(friendRes);
    const friendLogin = await body<AuthResponse>(await env.api("/v1/auth/login", "POST", { email: friend.user.email, password: friend.password }));
    const friendHost = await env.pair(friendLogin.accessToken);

    const adminRoom = (await body<{ room: { id: string } }>(
      await env.api("/v1/rooms", "POST", { name: "Admin room", projectPath: "/work", hostId: adminHost.hostId }, admin.accessToken),
    )).room;
    expect((await env.api(`/v1/rooms/${adminRoom.id}/members`, "POST", { userId: friend.user.id }, admin.accessToken)).status).toBe(200);
    expect((await env.api(`/v1/rooms/${adminRoom.id}/join`, "POST", {}, friendLogin.accessToken)).status).toBe(200);
    const friendRoom = (await body<{ room: { id: string } }>(
      await env.api("/v1/rooms", "POST", { name: "Friend room", projectPath: "/work", hostId: friendHost.hostId }, friendLogin.accessToken),
    )).room;

    expect((await env.api(`/v1/admin/users/${friend.user.id}`, "DELETE", undefined, admin.accessToken)).status).toBe(204);

    const adminRoomAfter = await body<{
      room: { members: Array<{ userId: string }>; invitations: Array<{ userId: string }> };
    }>(await env.api(`/v1/rooms/${adminRoom.id}`, "GET", undefined, admin.accessToken));
    expect(adminRoomAfter.room.members.some(member => member.userId === friend.user.id)).toBe(false);
    expect(adminRoomAfter.room.invitations.some(invitation => invitation.userId === friend.user.id)).toBe(false);

    const disk = JSON.parse(await readFile(join(env.dir, "agentdeck.json"), "utf8")) as { rooms: Array<{ id: string }> };
    expect(disk.rooms.some(room => room.id === friendRoom.id)).toBe(false);
    expect(disk.rooms.some(room => room.id === adminRoom.id)).toBe(true);
  });


  it("runs a room task through the leader engine: subtasks, retry, knowledge and task.done summary", async () => {
    const env = await setup({ leaderRetryBaseDelayMs: 50 });
    const owner = await env.register();
    const roomHost = await env.pair(owner.accessToken);
    const workerHost = await env.pair(owner.accessToken);
    const zcodeAgent = { id: "zcode", name: "ZCode", kind: "exec", capabilities: { exec: true }, status: "stopped", builtin: true };
    const claudeAgent = { id: "claude", name: "Claude", kind: "exec", capabilities: { exec: true }, status: "stopped", builtin: true };
    const dshAgent = { id: "dsh", name: "DeepSeek Harness", kind: "acp", capabilities: { acp: true, chat: true }, status: "stopped", builtin: true };
    const asRecord = (value: unknown) => (value && typeof value === "object" && !Array.isArray(value) ? value : {}) as Record<string, unknown>;

    const roomState = {
      tasks: new Map<string, Record<string, unknown>>(),
      knowledge: [] as Array<Record<string, unknown>>,
    };
    let nextRoomTask = 1;
    const handleRoomCommand = (frame: Extract<TunnelFrame, { type: "cmd" }>, send: (frame: TunnelFrame) => void) => {
      const payload = asRecord(frame.payload);
      const cmd = frame.cmd;
      const taskId = typeof payload.taskId === "string" ? payload.taskId : "";
      let result: Record<string, unknown> = {};
      if (cmd === "rooms.tasks.create") {
        const id = "rtask-" + String(nextRoomTask++).padStart(6, "0");
        const task = {
          id, title: String(payload.title ?? ""), prompt: payload.prompt, assignee: payload.assignee ?? null,
          model: payload.model ?? null, parentId: payload.parentId ?? null, status: "open", attempts: 0,
          maxAttempts: payload.maxAttempts ?? 3, dependsOn: [],
        };
        roomState.tasks.set(id, task);
        result = { taskId: id, title: task.title };
      } else if (cmd === "rooms.tasks.claim") {
        const task = roomState.tasks.get(taskId);
        if (task) Object.assign(task, { status: "in_progress", assignee: payload.agentId, attempts: Number(task.attempts ?? 0) + 1 });
        result = { ok: Boolean(task), taskId };
      } else if (cmd === "rooms.tasks.finish") {
        const task = roomState.tasks.get(taskId);
        if (task) Object.assign(task, { status: payload.outcome === "done" ? "done" : "error", outcome: payload.outcome, artifact: payload.artifact ?? null, summary: payload.summary ?? null });
        result = { ok: Boolean(task), taskId };
      } else if (cmd === "rooms.tasks.get") {
        result = roomState.tasks.get(taskId) ?? {};
      } else if (cmd === "rooms.tasks.list") {
        result = { tasks: [...roomState.tasks.values()] };
      } else if (cmd === "rooms.knowledge.publish") {
        roomState.knowledge.push({ filename: payload.filename, content: payload.content, source: payload.source });
        result = { file: payload.filename, source: payload.source };
      } else if (cmd === "rooms.knowledge.list") {
        result = { entries: roomState.knowledge };
      }
      send({ type: "cmd.result", id: frame.id, ok: true, payload: result });
    };
    const workerTasks = new Map<string, { agentId: string; prompt: string }>();
    const workerHostById = new Map<string, string>();
    let nextWorkerTask = 1;
    const handleWorkerCommand = (hostId: string, frame: Extract<TunnelFrame, { type: "cmd" }>, send: (frame: TunnelFrame) => void) => {
      if (frame.cmd !== "task.create") return;
      const payload = asRecord(frame.payload);
      const id = "wtask-" + nextWorkerTask++;
      workerTasks.set(id, { agentId: String(payload.agentId), prompt: String(payload.prompt) });
      workerHostById.set(id, hostId);
      send({ type: "cmd.result", id: frame.id, ok: true, payload: { taskId: id } });
    };
    const roomFake = await fakeHost(env, roomHost, (frame, send) => {
      if (frame.type !== "cmd") return;
      if (frame.cmd === "task.create") handleWorkerCommand(roomHost.hostId, frame, send);
      else if (typeof frame.cmd === "string" && frame.cmd.startsWith("rooms.")) handleRoomCommand(frame, send);
    }, [zcodeAgent, claudeAgent, dshAgent]);
    const worker = await fakeHost(env, workerHost, (frame, send) => {
      if (frame.type === "cmd") handleWorkerCommand(workerHost.hostId, frame, send);
    }, [zcodeAgent, claudeAgent]);
    const finishWorkerTask = (id: string, status: "done" | "error", output?: string) => {
      const fake = workerHostById.get(id) === roomHost.hostId ? roomFake : worker;
      if (output) {
        fake.send({ type: "event", topic: "task.output", payload: { taskId: id, stream: "stdout", data: Buffer.from(output).toString("base64") } });
      }
      fake.send({ type: "event", topic: "task.status", payload: { taskId: id, status, exitCode: status === "done" ? 0 : 1 } });
    };

    const created = await env.api("/v1/rooms", "POST", { name: "Leader room", projectPath: "/work/project", hostIds: [roomHost.hostId] }, owner.accessToken);
    const roomId = (await body<{ room: { id: string } }>(created)).room.id;
    expect((await env.api(`/v1/rooms/${roomId}/hosts/${workerHost.hostId}/enable`, "POST", {}, owner.accessToken)).status).toBe(200);
    const teamRes = await env.api(`/v1/rooms/${roomId}/team`, "POST", {
      mode: "manual", leader: `agent:${roomHost.hostId}:zcode`,
      members: [
        { kind: "agent", hostId: roomHost.hostId, agentId: "zcode" },
        { kind: "agent", hostId: workerHost.hostId, agentId: "claude" },
        { kind: "agent", hostId: roomHost.hostId, agentId: "dsh" },
      ],
    }, owner.accessToken);
    expect(teamRes.status).toBe(200);

    const taskRes = await env.api(`/v1/rooms/${roomId}/tasks`, "POST", {
      title: "Починить сборку",
      subtasks: [
        { title: "Собрать APK", assignee: `agent:${roomHost.hostId}:zcode` },
        { title: "Проверить отчёт", assignee: `agent:${workerHost.hostId}:claude` },
      ],
      maxAttempts: 2,
    }, owner.accessToken);
    expect(taskRes.status).toBe(201);
    const createdTask = await body<{ taskId: string; leader?: { started: boolean; subtasks?: Array<Record<string, unknown>> } }>(taskRes);
    expect(createdTask.leader?.started).toBe(true);
    expect(createdTask.leader?.subtasks).toHaveLength(2);
    const parent = roomState.tasks.get(createdTask.taskId)!;
    expect(parent.title).toBe("Починить сборку");
    expect(roomState.tasks.get(createdTask.taskId)).toMatchObject({ status: "open" });

    const subtasks = [...roomState.tasks.values()].filter(task => task.parentId === createdTask.taskId);
    expect(subtasks).toHaveLength(2);
    const subtaskFor = (title: string) => subtasks.find(task => task.title === title)!;
    const buildSubtask = subtaskFor("Собрать APK");
    const checkSubtask = subtaskFor("Проверить отчёт");
    expect(buildSubtask).toMatchObject({
      title: "Собрать APK", assignee: `agent:${roomHost.hostId}:zcode`, model: "GLM-5.3-Flash", maxAttempts: 2, status: "in_progress", attempts: 1,
    });
    expect(checkSubtask).toMatchObject({
      title: "Проверить отчёт", assignee: `agent:${workerHost.hostId}:claude`, model: "claude-sonnet-4.6", status: "in_progress", attempts: 1,
    });
    // Explicitly picked subtasks go to zcode and claude; dsh is not selected for these steps.
    expect(subtasks.some(task => task.assignee === `agent:${roomHost.hostId}:dsh`)).toBe(false);
    const firstWorkerTasks = [...workerTasks.entries()];
    expect(firstWorkerTasks).toHaveLength(2);
    const taskFor = (agentId: string) => firstWorkerTasks.find(([, task]) => task.agentId === agentId)!;
    const zcodeTask = taskFor("zcode");
    expect(zcodeTask[1].prompt).toContain("Общая задача: Починить сборку");
    const claudeTask = taskFor("claude");

    // First attempt of "Проверить отчёт" fails -> the leader retries once (maxAttempts 2).
    finishWorkerTask(claudeTask[0], "error", "boom");
    await vi.waitFor(() => expect(workerTasks.size).toBe(3));
    const retry = [...workerTasks.entries()].find(([id]) => !firstWorkerTasks.some(([first]) => first === id))!;
    expect(retry[1]).toEqual({ agentId: "claude", prompt: claudeTask[1].prompt });
    expect(roomState.tasks.get(checkSubtask.id as string)).toMatchObject({ attempts: 2 });

    // First subtask succeeds and publishes its result to knowledge.
    finishWorkerTask(zcodeTask[0], "done", "APK собран успешно");
    await vi.waitFor(() => expect(roomState.knowledge.length).toBe(1));
    expect(roomState.knowledge[0]).toMatchObject({ filename: `${buildSubtask.id}.md`, source: expect.stringMatching(/zcode$/) });
    expect(String(roomState.knowledge[0].content)).toContain("APK собран успешно");
    expect(roomState.tasks.get(buildSubtask.id as string)).toMatchObject({
      status: "done", artifact: `knowledge/${buildSubtask.id}.md`,
    });

    // Second attempt succeeds -> parent task is finalized with a summary and knowledge entry.
    finishWorkerTask(retry[0], "done", "Отчёт готов");
    await vi.waitFor(() => expect(roomState.knowledge.some(entry => entry.filename === `${createdTask.taskId}-summary.md`)).toBe(true));
    expect(roomState.knowledge).toHaveLength(3);
    const summaryEntry = roomState.knowledge.find(entry => entry.filename === `${createdTask.taskId}-summary.md`)!;
    expect(String(summaryEntry.content)).toContain("Собрать APK");
    expect(String(summaryEntry.content)).toContain("Проверить отчёт");
    expect(roomState.tasks.get(createdTask.taskId)).toMatchObject({
      status: "done", outcome: "done", artifact: `knowledge/${createdTask.taskId}-summary.md`,
    });
    expect(String(roomState.tasks.get(createdTask.taskId)!.summary)).toContain("выполнено 2 из 2");

    // Manual dispatch without any exec-capable team actor is refused with a clear conflict.
    const noTeamRoom = await env.api("/v1/rooms", "POST", { name: "Empty room", projectPath: "/work", hostIds: [roomHost.hostId] }, owner.accessToken);
    const emptyRoomId = (await body<{ room: { id: string } }>(noTeamRoom)).room.id;
    const emptyTask = await env.api(`/v1/rooms/${emptyRoomId}/tasks`, "POST", { title: "Никто не возьмёт", dispatch: false }, owner.accessToken);
    const emptyTaskId = (await body<{ taskId: string }>(emptyTask)).taskId;
    const refused = await env.api(`/v1/rooms/${emptyRoomId}/tasks/${emptyTaskId}/dispatch`, "POST", {}, owner.accessToken);
    expect(refused.status).toBe(409);
    // Subtasks ran as relay tasks on the exec hosting computer.
    const relayTask = (await body<{ task: TaskInfo }>(await env.api(`/v1/tasks/${zcodeTask[0]}`, "GET", undefined, owner.accessToken))).task;
    expect(relayTask).toMatchObject({ status: "done", agentId: "zcode", hostId: roomHost.hostId });
  }, 15_000);

  it("leader engine respects maxAttempts, supports manual dispatch and reports failures in task.done", async () => {
    const env = await setup();
    const owner = await env.register();
    const host = await env.pair(owner.accessToken);
    const zcodeAgent = { id: "zcode", name: "ZCode", kind: "exec", capabilities: { exec: true }, status: "stopped", builtin: true };
    const asRecord = (value: unknown) => (value && typeof value === "object" && !Array.isArray(value) ? value : {}) as Record<string, unknown>;
    const roomState = {
      tasks: new Map<string, Record<string, unknown>>(),
      knowledge: [] as Array<Record<string, unknown>>,
      claims: [] as Array<Record<string, unknown>>,
    };
    let nextRoomTask = 1;
    let execCalls = 0;
    const execIds: string[] = [];
    const fake = await fakeHost(env, host, (frame, send) => {
      if (frame.type !== "cmd") return;
      const payload = asRecord(frame.payload);
      const taskId = typeof payload.taskId === "string" ? payload.taskId : "";
      let result: Record<string, unknown> = {};
      if (frame.cmd === "task.create") {
        execCalls++;
        const id = "exec-" + execCalls;
        execIds.push(id);
        send({ type: "cmd.result", id: frame.id, ok: true, payload: { taskId: id } });
        return;
      }
      if (frame.cmd === "rooms.tasks.create") {
        const id = "rtask-" + String(nextRoomTask++).padStart(6, "0");
        const task = { id, title: String(payload.title ?? ""), prompt: payload.prompt, assignee: payload.assignee ?? null, model: payload.model ?? null, parentId: payload.parentId ?? null, status: "open", attempts: 0, maxAttempts: payload.maxAttempts ?? 3 };
        roomState.tasks.set(id, task);
        result = { taskId: id, title: task.title };
      } else if (frame.cmd === "rooms.tasks.claim") {
        const task = roomState.tasks.get(taskId);
        roomState.claims.push({ taskId, agentId: payload.agentId });
        if (task) Object.assign(task, { status: "in_progress", assignee: payload.agentId, attempts: Number(task.attempts ?? 0) + 1 });
        result = { ok: Boolean(task), taskId };
      } else if (frame.cmd === "rooms.tasks.finish") {
        const task = roomState.tasks.get(taskId);
        if (task) Object.assign(task, { status: payload.outcome === "done" ? "done" : "error", outcome: payload.outcome, artifact: payload.artifact ?? null, summary: payload.summary ?? null });
        result = { ok: Boolean(task), taskId };
      } else if (frame.cmd === "rooms.tasks.get") {
        result = roomState.tasks.get(taskId) ?? {};
      } else if (frame.cmd === "rooms.knowledge.publish") {
        roomState.knowledge.push({ filename: payload.filename, content: payload.content, source: payload.source });
        result = { file: payload.filename, source: payload.source };
      }
      send({ type: "cmd.result", id: frame.id, ok: true, payload: result });
    }, [zcodeAgent]);

    const created = await env.api("/v1/rooms", "POST", { name: "Solo room", projectPath: "/work", hostIds: [host.hostId] }, owner.accessToken);
    const roomId = (await body<{ room: { id: string } }>(created)).room.id;
    expect((await env.api(`/v1/rooms/${roomId}/team`, "POST", {
      mode: "manual", leader: `agent:${host.hostId}:zcode`,
      members: [{ kind: "agent", hostId: host.hostId, agentId: "zcode", model: "GLM-5.4" }],
    }, owner.accessToken)).status).toBe(200);

    // dispatch:false leaves the task open and does not spawn subtasks.
    const taskRes = await env.api(`/v1/rooms/${roomId}/tasks`, "POST", {
      title: "Сломать сборку", dispatch: false,
    }, owner.accessToken);
    expect(taskRes.status).toBe(201);
    const createdTask = await body<{ taskId: string; leader?: unknown }>(taskRes);
    expect(createdTask.leader).toBeUndefined();
    expect(execCalls).toBe(0);
    expect([...roomState.tasks.values()].some(task => task.parentId === createdTask.taskId)).toBe(false);

    // POST /tasks/:id/dispatch starts the leader for an existing task.
    const dispatched = await env.api(`/v1/rooms/${roomId}/tasks/${createdTask.taskId}/dispatch`, "POST", {
      subtasks: [{ title: "Только одна попытка" }], maxAttempts: 1,
    }, owner.accessToken);
    expect(dispatched.status).toBe(200);
    const started = await body<{ started: boolean; subtasks: Array<Record<string, unknown>> }>(dispatched);
    expect(started.started).toBe(true);
    expect(started.subtasks).toHaveLength(1);
    expect(execCalls).toBe(1);
    const subtask = [...roomState.tasks.values()].find(task => task.parentId === createdTask.taskId)!;
    expect(subtask).toMatchObject({ title: "Только одна попытка", assignee: `agent:${host.hostId}:zcode`, model: "GLM-5.4", maxAttempts: 1 });
    // Running the same task twice while it is still active is rejected.
    const duplicate = await env.api(`/v1/rooms/${roomId}/tasks/${createdTask.taskId}/dispatch`, "POST", {
      subtasks: [{ title: "Только одна попытка" }], maxAttempts: 1,
    }, owner.accessToken);
    expect(duplicate.status).toBe(409);

    fake.send({ type: "event", topic: "task.output", payload: { taskId: execIds[0], stream: "stderr", data: Buffer.from("build failed").toString("base64") } });
    fake.send({ type: "event", topic: "task.status", payload: { taskId: execIds[0], status: "error", exitCode: 1 } });
    await vi.waitFor(() => expect(roomState.tasks.get(createdTask.taskId)?.status).toBe("error"));
    // maxAttempts=1: no retry, failure is recorded with the CLI output tail.
    expect(execCalls).toBe(1);
    expect(roomState.claims).toHaveLength(1);
    expect(roomState.tasks.get(subtask.id as string)).toMatchObject({
      status: "error", outcome: "error",
    });
    expect(String(roomState.tasks.get(subtask.id as string)!.summary)).toContain("build failed");
    const parent = roomState.tasks.get(createdTask.taskId)!;
    expect(parent).toMatchObject({ status: "error", outcome: "error", artifact: `knowledge/${createdTask.taskId}-summary.md` });
    expect(String(parent.summary)).toContain("ошибок: 1");
    expect(roomState.knowledge.some(entry => entry.filename === `${createdTask.taskId}-summary.md`)).toBe(true);
  }, 15_000);
  it("invites users by email, lists incoming invitations and exposes agents routes", async () => {
    const env = await setup({ leaderRetryBaseDelayMs: 20 });
    const owner = await env.register();
    const ownerHost = await env.pair(owner.accessToken);
    const agentList = [{ id: "zcode", name: "ZCode", kind: "exec", capabilities: { exec: true }, status: "stopped", builtin: true }];
    await fakeHost(env, ownerHost, (frame, send) => {
      if (frame.type !== "cmd") return;
      if (frame.cmd === "rooms.agents.list") send({ type: "cmd.result", id: frame.id, ok: true, payload: { agents: [{ id: "zcode", harness: "ZCode" }] } });
      else if (frame.cmd === "rooms.agents.sync") send({ type: "cmd.result", id: frame.id, ok: true, payload: { agents: [] } });
    }, agentList);
    const friendRes = await env.api("/v1/admin/users", "POST", { email: "invited@example.com", displayName: "Invited" }, owner.accessToken);
    expect(friendRes.status).toBe(201);
    const friend = await body<{ user: { id: string; email: string }; password: string }>(friendRes);
    const friendLogin = await body<AuthResponse>(await env.api("/v1/auth/login", "POST", { email: friend.user.email, password: friend.password }));
    const created = await env.api("/v1/rooms", "POST", { name: "Invite room", projectPath: "/work", hostId: ownerHost.hostId }, owner.accessToken);
    const roomId = (await body<{ room: { id: string } }>(created)).room.id;

    expect((await env.api(`/v1/rooms/${roomId}/members`, "POST", { userId: "nobody@example.com" }, owner.accessToken)).status).toBe(404);
    expect((await env.api(`/v1/rooms/${roomId}/members`, "POST", { userId: "invited@example.com" }, owner.accessToken)).status).toBe(200);
    const invRes = await env.api("/v1/rooms/invitations", "GET", undefined, friendLogin.accessToken);
    expect(invRes.status).toBe(200);
    const invitations = (await body<{ invitations: Array<Record<string, unknown>> }>(invRes)).invitations;
    expect(invitations).toHaveLength(1);
    expect(invitations[0]).toMatchObject({ roomId, roomName: "Invite room", projectPath: "/work", invitedByName: "Owner" });
    expect((await env.api(`/v1/rooms/${roomId}/join`, "POST", {}, friendLogin.accessToken)).status).toBe(200);
    expect((await body<{ invitations: unknown[] }>(await env.api("/v1/rooms/invitations", "GET", undefined, friendLogin.accessToken))).invitations).toHaveLength(0);

    const listed = await env.api(`/v1/rooms/${roomId}/agents`, "GET", undefined, owner.accessToken);
    expect(listed.status).toBe(200);
    expect(await body<{ agents: unknown[] }>(listed)).toMatchObject({ agents: [{ id: "zcode" }] });
    const synced = await env.api(`/v1/rooms/${roomId}/agents/sync`, "POST", {}, owner.accessToken);
    expect(synced.status).toBe(200);
    expect(await body<{ agents: unknown[] }>(synced)).toEqual({ agents: [] });
  });

  it("restricts task auto-start and dispatch to room admins, limits subtasks and notifies host owners", async () => {
    const notify = vi.fn();
    const env = await setup({ notifier: { notify } as unknown as Notifier, leaderRetryBaseDelayMs: 10 });
    const owner = await env.register();
    const roomHost = await env.pair(owner.accessToken);
    const friendRes = await env.api("/v1/admin/users", "POST", { email: "member@example.com", displayName: "Member" }, owner.accessToken);
    const friend = await body<{ user: { id: string; email: string }; password: string }>(friendRes);
    const friendLogin = await body<AuthResponse>(await env.api("/v1/auth/login", "POST", { email: friend.user.email, password: friend.password }));
    const friendHost = await env.pair(friendLogin.accessToken);
    const zcodeAgent = { id: "zcode", name: "ZCode", kind: "exec", capabilities: { exec: true }, status: "stopped", builtin: true };
    const roomState = { tasks: new Map<string, Record<string, unknown>>(), knowledge: [] as Array<Record<string, unknown>> };
    let nextTask = 1;
    const handleHost = (frame: any, send: any) => {
      if (frame.type !== "cmd") return;
      const payload = frame.payload ?? {};
      const taskId = typeof payload.taskId === "string" ? payload.taskId : "";
      let result: Record<string, unknown> = {};
      if (frame.cmd === "task.create") {
        send({ type: "cmd.result", id: frame.id, ok: true, payload: { taskId: "exec-" + nextTask++ } });
        return;
      }
      if (frame.cmd === "rooms.tasks.create") {
        const id = "rtask-" + String(nextTask++).padStart(6, "0");
        roomState.tasks.set(id, { id, title: payload.title, parentId: payload.parentId ?? null, status: "open" });
        result = { taskId: id, title: payload.title };
      } else if (frame.cmd === "rooms.tasks.claim") {
        const task = roomState.tasks.get(taskId);
        if (task) task.status = "in_progress";
        result = { ok: Boolean(task), taskId };
      } else if (frame.cmd === "rooms.tasks.get") {
        result = roomState.tasks.get(taskId) ?? {};
      } else if (frame.cmd === "rooms.tasks.finish") {
        const task = roomState.tasks.get(taskId);
        if (task) Object.assign(task, { status: payload.outcome === "done" ? "done" : "error", outcome: payload.outcome, summary: payload.summary });
        result = { ok: Boolean(task), taskId };
      } else if (frame.cmd === "rooms.knowledge.publish") {
        roomState.knowledge.push(payload);
        result = { file: payload.filename };
      }
      send({ type: "cmd.result", id: frame.id, ok: true, payload: result });
    };
    await fakeHost(env, roomHost, handleHost, [zcodeAgent]);
    await fakeHost(env, friendHost, handleHost, [zcodeAgent]);
    const created = await env.api("/v1/rooms", "POST", { name: "Security room", projectPath: "/work", hostId: roomHost.hostId }, owner.accessToken);
    const roomId = (await body<{ room: { id: string } }>(created)).room.id;
    expect((await env.api(`/v1/rooms/${roomId}/members`, "POST", { userId: friend.user.id }, owner.accessToken)).status).toBe(200);
    expect((await env.api(`/v1/rooms/${roomId}/join`, "POST", {}, friendLogin.accessToken)).status).toBe(200);
    expect((await env.api(`/v1/rooms/${roomId}/hosts/${friendHost.hostId}/enable`, "POST", {}, friendLogin.accessToken)).status).toBe(200);
    const friendActor = `agent:${friendHost.hostId}:zcode`;
    expect((await env.api(`/v1/rooms/${roomId}/team`, "POST", {
      mode: "manual", leader: friendActor, members: [{ kind: "agent", hostId: friendHost.hostId, agentId: "zcode" }],
    }, owner.accessToken)).status).toBe(200);

    // A member can create an open task without dispatch, but cannot auto-start or call dispatch.
    const memberOpen = await env.api(`/v1/rooms/${roomId}/tasks`, "POST", { title: "Member open" }, friendLogin.accessToken);
    expect(memberOpen.status).toBe(201);
    expect((await body<{ leader?: unknown }>(memberOpen)).leader).toBeUndefined();
    expect((await env.api(`/v1/rooms/${roomId}/tasks`, "POST", { title: "Forbidden", dispatch: true }, friendLogin.accessToken)).status).toBe(403);
    const manual = await env.api(`/v1/rooms/${roomId}/tasks`, "POST", { title: "Manual", dispatch: false }, friendLogin.accessToken);
    expect(manual.status).toBe(201);
    const manualId = (await body<{ taskId: string }>(manual)).taskId;
    expect((await env.api(`/v1/rooms/${roomId}/tasks/${manualId}/dispatch`, "POST", {}, friendLogin.accessToken)).status).toBe(403);

    // 33 subtasks exceed the leader limit and return 400.
    const tooMany = await env.api(`/v1/rooms/${roomId}/tasks`, "POST", {
      title: "Too many", subtasks: Array.from({ length: 33 }, (_, index) => `Шаг ${index + 1}`),
    }, owner.accessToken);
    expect(tooMany.status).toBe(400);
    expect(await tooMany.text()).toContain("Слишком много подзадач");

    // The owner starts a task on the friend's host -> the host owner is notified.
    notify.mockClear();
    const started = await env.api(`/v1/rooms/${roomId}/tasks/${manualId}/dispatch`, "POST", { subtasks: [{ title: "Собрать" }] }, owner.accessToken);
    expect(started.status).toBe(200);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0][0]).toMatchObject({ kind: "task", hostName: "Test Mac" });
    expect(String(notify.mock.calls[0][0].body)).toContain("Owner");
    expect(String(notify.mock.calls[0][0].body)).toContain("Собрать");
  });

  it("completes a persisted leader subtask after relay restart", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agentdeck-relay-restart-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    let first = await createRelayServer({ port: 0, dataDir: dir, leaderRetryBaseDelayMs: 20 });
    const second: import("../src/server.ts").RelayServer[] = [];
    cleanup.push(async () => { await first.close().catch(() => undefined); for (const relay of second) await relay.close().catch(() => undefined); });
    const api = (base: string, path: string, method = "GET", data?: unknown, token?: string) =>
      fetch(base + path, {
        method, body: data === undefined ? undefined : JSON.stringify(data),
        headers: { ...(data === undefined ? {} : { "Content-Type": "application/json" }), ...(token ? { Authorization: "Bearer " + token } : {}) },
      });
    const auth = await body<AuthResponse>(await api(first.url, "/v1/auth/register", "POST", loginData));
    const ownerToken = auth.accessToken;
    const codeRes = await body<PairingCode>(await api(first.url, "/v1/pairing/codes", "POST", undefined, ownerToken));
    const paired = await body<PairingClaimResponse>(await api(first.url, "/v1/pairing/claim", "POST", { code: codeRes.code, host: meta }));
    const zcodeAgent = { id: "zcode", name: "ZCode", kind: "exec", capabilities: { exec: true }, status: "stopped", builtin: true };
    const asRecord = (value: unknown) => (value && typeof value === "object" && !Array.isArray(value) ? value : {}) as Record<string, unknown>;
    const roomState = { tasks: new Map<string, Record<string, unknown>>(), knowledge: [] as Array<Record<string, unknown>> };
    let execSeq = 0;
    const handler = (frame: TunnelFrame, send: (frame: TunnelFrame) => void) => {
      if (frame.type !== "cmd") return;
      const payload = asRecord(frame.payload);
      const taskId = typeof payload.taskId === "string" ? payload.taskId : "";
      let result: Record<string, unknown> = {};
      if (frame.cmd === "task.create") {
        execSeq += 1;
        send({ type: "cmd.result", id: frame.id, ok: true, payload: { taskId: "exec-restart-" + execSeq } });
        return;
      }
      if (frame.cmd === "rooms.tasks.create") {
        const id = "rtask-00000" + (roomState.tasks.size + 1);
        roomState.tasks.set(id, { id, title: String(payload.title ?? ""), parentId: payload.parentId ?? null, status: "open", attempts: 0 });
        result = { taskId: id, title: payload.title };
      } else if (frame.cmd === "rooms.tasks.claim") {
        const task = roomState.tasks.get(taskId);
        if (task) Object.assign(task, { status: "in_progress", attempts: Number(task.attempts ?? 0) + 1 });
        result = { ok: Boolean(task), taskId };
      } else if (frame.cmd === "rooms.tasks.get") {
        result = roomState.tasks.get(taskId) ?? {};
      } else if (frame.cmd === "rooms.tasks.finish") {
        const task = roomState.tasks.get(taskId);
        if (task) Object.assign(task, { status: payload.outcome === "done" ? "done" : "error", outcome: payload.outcome, artifact: payload.artifact ?? null, summary: payload.summary ?? null });
        result = { ok: Boolean(task), taskId };
      } else if (frame.cmd === "rooms.knowledge.publish") {
        roomState.knowledge.push(payload);
        result = { file: payload.filename };
      }
      send({ type: "cmd.result", id: frame.id, ok: true, payload: result });
    };
    const env1 = { relay: first } as Setup;
    await fakeHost(env1, paired, handler, [zcodeAgent]);
    const room = await body<{ room: { id: string } }>(await api(first.url, "/v1/rooms", "POST", { name: "Restart room", projectPath: "/work", hostId: paired.hostId }, ownerToken));
    const roomId = room.room.id;
    const team = await api(first.url, `/v1/rooms/${roomId}/team`, "POST", {
      mode: "manual", leader: `agent:${paired.hostId}:zcode`,
      members: [{ kind: "agent", hostId: paired.hostId, agentId: "zcode" }],
    }, ownerToken);
    expect(team.status).toBe(200);
    const startedRes = await api(first.url, `/v1/rooms/${roomId}/tasks`, "POST", {
      title: "Пережить рестарт", subtasks: [{ title: "Шаг после рестарта" }],
    }, ownerToken);
    expect(startedRes.status).toBe(201);
    const started = await body<{ taskId: string; leader?: { started: boolean } }>(startedRes);
    expect(started.leader?.started).toBe(true);
    const subtask = [...roomState.tasks.values()].find(task => task.parentId === started.taskId)!;
    expect(subtask.status).toBe("in_progress");
    await first.close();
    const relay2 = await createRelayServer({ port: 0, dataDir: dir, leaderRetryBaseDelayMs: 20 });
    second.push(relay2);
    const env2 = { relay: relay2 } as Setup;
    const host2 = await fakeHost(env2, paired, handler, [zcodeAgent]);
    host2.send({ type: "event", topic: "task.output", payload: { taskId: "exec-restart-1", stream: "stdout", data: Buffer.from("готово после рестарта").toString("base64") } });
    host2.send({ type: "event", topic: "task.status", payload: { taskId: "exec-restart-1", status: "done", exitCode: 0 } });
    await vi.waitFor(() => expect(roomState.tasks.get(subtask.id as string)?.status).toBe("done"), { timeout: 5_000 });
    await vi.waitFor(() => expect(roomState.tasks.get(started.taskId)?.status).toBe("done"), { timeout: 5_000 });
    expect(roomState.knowledge.some(entry => String(entry.filename).includes("summary"))).toBe(true);
  }, 20_000);

  it("wraps bare RoomSpace arrays, enforces roles/consents, supports room CRUD/chat/events and live WS", async () => {
    const env = await setup({ leaderRetryBaseDelayMs: 10 });
    const owner = await env.register();
    const ownerHost = await env.pair(owner.accessToken);
    const memberRes = await env.api("/v1/admin/users", "POST", { email: "colleague@example.com", displayName: "Colleague" }, owner.accessToken);
    const member = await body<{ user: { id: string; email: string }; password: string }>(memberRes);
    const memberLogin = await body<AuthResponse>(await env.api("/v1/auth/login", "POST", { email: member.user.email, password: member.password }));
    const memberHost = await env.pair(memberLogin.accessToken);
    const strangerRes = await env.api("/v1/admin/users", "POST", { email: "stranger@example.com", displayName: "Stranger" }, owner.accessToken);
    const stranger = await body<{ user: { id: string; email: string }; password: string }>(strangerRes);
    const strangerLogin = await body<AuthResponse>(await env.api("/v1/auth/login", "POST", { email: stranger.user.email, password: stranger.password }));

    const dshAgent = { id: "dsh", name: "DeepSeek Harness", kind: "acp", capabilities: { acp: true, chat: true }, status: "stopped", builtin: true };
    const claims: Array<Record<string, unknown>> = [];
    const docs = new Map<string, Record<string, unknown>>();
    const msgs: Array<Record<string, unknown>> = [];
    const tasks = new Map<string, Record<string, unknown>>();
    let seq = 1;
    await fakeHost(env, ownerHost, (frame, send) => {
      if (frame.type !== "cmd") return;
      const p = (frame.payload ?? {}) as Record<string, unknown>;
      // Intentionally return BARE ARRAYS for list commands just like real RoomSpace does!
      if (frame.cmd === "rooms.agents.list") return send({ type: "cmd.result", id: frame.id, ok: true, payload: [{ id: "dsh" }] });
      if (frame.cmd === "rooms.tasks.list") return send({ type: "cmd.result", id: frame.id, ok: true, payload: [...tasks.values()] });
      if (frame.cmd === "rooms.tasks.create") {
        const id = "rtask-" + String(seq++).padStart(6, "0");
        tasks.set(id, { id, title: p.title, prompt: p.prompt, status: "open" });
        return send({ type: "cmd.result", id: frame.id, ok: true, payload: { taskId: id, title: p.title } });
      }
      if (frame.cmd === "rooms.tasks.claim") {
        claims.push(p);
        const t = tasks.get(String(p.taskId));
        if (t) Object.assign(t, { status: "in_progress", assignee: p.agentId, assigneeName: p.assigneeName });
        return send({ type: "cmd.result", id: frame.id, ok: true, payload: { ok: true, taskId: p.taskId } });
      }
      if (frame.cmd === "rooms.tasks.cancel") {
        const t = tasks.get(String(p.taskId));
        if (t) Object.assign(t, { status: "cancelled", outcome: "cancelled" });
        return send({ type: "cmd.result", id: frame.id, ok: true, payload: { ok: true, taskId: p.taskId, status: "cancelled" } });
      }
      if (frame.cmd === "rooms.knowledge.list") return send({ type: "cmd.result", id: frame.id, ok: true, payload: [...docs.values()] });
      if (frame.cmd === "rooms.knowledge.publish") {
        docs.set(String(p.filename), { filename: p.filename, title: p.title, content: p.content, source: p.source, bytes: String(p.content ?? "").length });
        return send({ type: "cmd.result", id: frame.id, ok: true, payload: { file: p.filename, source: p.source } });
      }
      if (frame.cmd === "rooms.knowledge.read") {
        return send({ type: "cmd.result", id: frame.id, ok: true, payload: docs.get(String(p.filename)) ?? null });
      }
      if (frame.cmd === "rooms.knowledge.delete") {
        docs.delete(String(p.filename));
        return send({ type: "cmd.result", id: frame.id, ok: true, payload: { ok: true, file: p.filename } });
      }
      if (frame.cmd === "rooms.messages.list") return send({ type: "cmd.result", id: frame.id, ok: true, payload: msgs });
      if (frame.cmd === "rooms.messages.post") {
        const m = { id: "rmsg-" + msgs.length, ...p, createdAt: Date.now() };
        msgs.push(m);
        return send({ type: "cmd.result", id: frame.id, ok: true, payload: m });
      }
      if (frame.cmd === "rooms.events.list") return send({ type: "cmd.result", id: frame.id, ok: true, payload: [{ ts: Date.now(), type: "message.posted", agent: "Owner" }] });
      send({ type: "cmd.result", id: frame.id, ok: true, payload: {} });
    }, [dshAgent]);
    await fakeHost(env, memberHost, () => {}, [dshAgent]);

    const room = (await body<{ room: { id: string } }>(
      await env.api("/v1/rooms", "POST", { name: "Full room", projectPath: "/work", hostId: ownerHost.hostId }, owner.accessToken),
    )).room;
    const roomId = room.id;

    // Invite -> decline -> re-invite -> join.
    expect((await env.api(`/v1/rooms/${roomId}/members`, "POST", { userId: member.user.email }, owner.accessToken)).status).toBe(200);
    expect((await env.api(`/v1/rooms/${roomId}/invitations/decline`, "POST", {}, memberLogin.accessToken)).status).toBe(204);
    expect((await body<{ invitations: unknown[] }>(await env.api("/v1/rooms/invitations", "GET", undefined, memberLogin.accessToken))).invitations).toHaveLength(0);
    expect((await env.api(`/v1/rooms/${roomId}/members`, "POST", { userId: member.user.id }, owner.accessToken)).status).toBe(200);
    expect((await env.api(`/v1/rooms/${roomId}/join`, "POST", {}, memberLogin.accessToken)).status).toBe(200);

    // Role check on agents/sync and promote/demote member.
    expect((await env.api(`/v1/rooms/${roomId}/agents/sync`, "POST", {}, memberLogin.accessToken)).status).toBe(403);
    expect((await env.api(`/v1/rooms/${roomId}/members/${member.user.id}`, "PATCH", { role: "admin" }, owner.accessToken)).status).toBe(200);
    expect((await env.api(`/v1/rooms/${roomId}/members/${member.user.id}`, "PATCH", { role: "member" }, owner.accessToken)).status).toBe(200);

    // Catalog reports consented status accurately.
    const cat1 = (await body<{ catalog: { users: Array<{ id: string; hosts: Array<{ id: string; consented: boolean }> }> } }>(
      await env.api(`/v1/rooms/${roomId}/catalog`, "GET", undefined, owner.accessToken),
    )).catalog;
    expect(cat1.users.find(u => u.id === owner.user.id)?.hosts[0].consented).toBe(true);
    expect(cat1.users.find(u => u.id === member.user.id)?.hosts[0].consented).toBe(false);

    // Enable host -> add to team -> leader role persisted -> revoke host removes from team.
    expect((await env.api(`/v1/rooms/${roomId}/hosts/${memberHost.hostId}/enable`, "POST", {}, memberLogin.accessToken)).status).toBe(200);
    const savedTeam = (await body<{ team: { members: Array<{ id: string; role?: string }> } }>(
      await env.api(`/v1/rooms/${roomId}/team`, "POST", {
        mode: "manual",
        leader: `agent:${memberHost.hostId}:dsh`,
        members: [
          { kind: "agent", hostId: ownerHost.hostId, agentId: "dsh", role: "leader" },
          { kind: "agent", hostId: memberHost.hostId, agentId: "dsh", role: "member" },
        ],
      }, owner.accessToken),
    )).team;
    expect(savedTeam.members.find(m => m.id === `agent:${memberHost.hostId}:dsh`)?.role).toBe("leader");
    expect(savedTeam.members.find(m => m.id === `agent:${ownerHost.hostId}:dsh`)?.role).toBe("member");
    const fetchedTeam = (await body<{ team: { members: Array<{ id: string; role?: string }> } }>(
      await env.api(`/v1/rooms/${roomId}/team`, "GET", undefined, owner.accessToken),
    )).team;
    expect(fetchedTeam.members.find(m => m.id === `agent:${memberHost.hostId}:dsh`)?.role).toBe("leader");
    expect((await env.api(`/v1/rooms/${roomId}/hosts/${memberHost.hostId}/enable`, "DELETE", undefined, memberLogin.accessToken)).status).toBe(200);
    const afterRevoke = (await body<{ team: { members: Array<{ id: string }>; leader?: string } }>(
      await env.api(`/v1/rooms/${roomId}/team`, "GET", undefined, owner.accessToken),
    )).team;
    expect(afterRevoke.members.some(m => m.id.includes(memberHost.hostId))).toBe(false);
    expect(afterRevoke.leader).toBeUndefined();

    // Bare arrays are wrapped properly as objects.
    expect((await body<{ agents: unknown[] }>(await env.api(`/v1/rooms/${roomId}/agents`, "GET", undefined, owner.accessToken))).agents).toEqual([{ id: "dsh" }]);

    // Connect live WS as member and reject stranger.
    const wsUrl = env.relay.url.replace("http://", "ws://") + `/v1/rooms/${roomId}/stream`;
    const strangerWs = new WebSocket(wsUrl, { headers: { Authorization: `Bearer ${strangerLogin.accessToken}` } });
    strangerWs.on("error", () => {});
    const rejected = await new Promise<number>(resolve => {
      strangerWs.once("unexpected-response", (_req, res) => { res.resume(); resolve(res.statusCode ?? 0); });
      strangerWs.once("open", () => resolve(200));
    });
    expect(rejected).toBe(403);
    strangerWs.terminate();

    const ws = new WebSocket(wsUrl, { headers: { Authorization: `Bearer ${memberLogin.accessToken}` } });
    const received: Array<{ type: string }> = [];
    await new Promise<void>(resolve => {
      ws.on("message", raw => {
        received.push(JSON.parse(raw.toString()) as { type: string });
        if (received.length === 1) resolve();
      });
    });
    expect(received[0].type).toBe("connected");

    // Task claim attribution + cancel + bare array list.
    const t = await body<{ taskId: string }>(await env.api(`/v1/rooms/${roomId}/tasks`, "POST", { title: "Check claim", dispatch: false }, memberLogin.accessToken));
    expect((await env.api(`/v1/rooms/${roomId}/tasks/${t.taskId}/claim`, "POST", {}, memberLogin.accessToken)).status).toBe(200);
    expect(claims[0]).toMatchObject({ agentId: `user:${member.user.id}`, assigneeName: "Colleague" });
    expect((await env.api(`/v1/rooms/${roomId}/tasks/${t.taskId}/cancel`, "POST", {}, memberLogin.accessToken)).status).toBe(200);
    expect((await body<{ tasks: Array<{ status: string }> }>(await env.api(`/v1/rooms/${roomId}/tasks`, "GET", undefined, owner.accessToken))).tasks[0].status).toBe("cancelled");

    // Knowledge CRUD + Messages + Events.
    expect((await env.api(`/v1/rooms/${roomId}/knowledge`, "POST", { title: "Notes", content: "# Notes\nHello" }, memberLogin.accessToken)).status).toBe(201);
    const kbList = (await body<{ entries: Array<{ filename: string }> }>(await env.api(`/v1/rooms/${roomId}/knowledge`, "GET", undefined, owner.accessToken))).entries;
    expect(kbList).toHaveLength(1);
    const kbDoc = (await body<{ document: { content: string } }>(await env.api(`/v1/rooms/${roomId}/knowledge/${encodeURIComponent(kbList[0].filename)}`, "GET", undefined, owner.accessToken))).document;
    expect(kbDoc.content).toContain("Hello");
    expect((await env.api(`/v1/rooms/${roomId}/knowledge/${encodeURIComponent(kbList[0].filename)}`, "DELETE", undefined, owner.accessToken)).status).toBe(200);

    expect((await env.api(`/v1/rooms/${roomId}/messages`, "POST", { text: "Привет команде" }, memberLogin.accessToken)).status).toBe(201);
    expect((await body<{ messages: unknown[] }>(await env.api(`/v1/rooms/${roomId}/messages`, "GET", undefined, owner.accessToken))).messages).toHaveLength(1);
    expect((await body<{ events: unknown[] }>(await env.api(`/v1/rooms/${roomId}/events`, "GET", undefined, owner.accessToken))).events).toHaveLength(1);

    await vi.waitFor(() => expect(received.some(ev => ev.type === "message.created")).toBe(true));
    ws.close();
  });

});
