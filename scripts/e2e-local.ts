/**
 * End-to-end smoke test: Relay + Host Agent + real ACP agents on this machine.
 *
 * Usage: npx tsx scripts/e2e-local.ts
 * Env: E2E_PORT (default 8899), E2E_REAL_PROMPT=1 to actually prompt agents,
 *      E2E_AGENTS=dsh,antigravity (default both), KEEP=1 to keep processes on failure.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";

const REPO = new URL("..", import.meta.url).pathname;
const PORT = Number(process.env.E2E_PORT ?? 18000 + Math.floor(Math.random() * 10000));
const BASE = "http://127.0.0.1:" + PORT;
const DATA_DIR = mkdtempSync(join(tmpdir(), "agentdeck-e2e-relay-"));
const HOST_HOME = mkdtempSync(join(tmpdir(), "agentdeck-e2e-host-"));
// host agent only allows workspaces under $HOME by default
const WORKSPACE = join(homedir(), "agentdeck-e2e-workspace");
mkdirSync(WORKSPACE, { recursive: true });
const children: ChildProcess[] = [];
let accessToken = "";
let cookie = "";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function log(section: string, msg: string) {
  console.log("[" + section + "] " + msg);
}

async function waitFor<T>(what: string, fn: () => Promise<T | undefined>, timeoutMs = 90_000): Promise<T> {
  const started = Date.now();
  let lastErr: unknown;
  while (Date.now() - started < timeoutMs) {
    try {
      const v = await fn();
      if (v !== undefined && v !== null) return v;
    } catch (e) { lastErr = e; }
    await sleep(500);
  }
  throw new Error("timeout waiting for " + what + (lastErr ? ": " + String(lastErr) : ""));
}

async function api(path: string, init: RequestInit = {}, token = accessToken): Promise<Response> {
  const headers = new Headers(init.headers);
  if (token) headers.set("authorization", "Bearer " + token);
  if (init.body && !headers.has("content-type")) headers.set("content-type", "application/json");
  return fetch(BASE + path, { ...init, headers });
}

function spawnProc(label: string, args: string[], env: Record<string, string>): ChildProcess {
  const child = spawn("npx", ["tsx", ...args], {
    cwd: REPO,
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  children.push(child);
  child.stdout?.on("data", (d) => process.env.E2E_VERBOSE && process.stdout.write("[" + label + "] " + d));
  child.stderr?.on("data", (d) => process.env.E2E_VERBOSE && process.stderr.write("[" + label + "!] " + d));
  return child;
}

async function main() {
  log("e2e", "repo=" + REPO + " port=" + PORT);
  await waitForPort();

  // 1. relay
  spawnProc("relay", ["packages/relay/src/main.ts"], {
    PORT: String(PORT), HOST: "127.0.0.1", DATA_DIR, PUBLIC_URL: BASE,
    RELAY_SECRET: "e2e-secret-not-for-production", ALLOW_REGISTRATION: "true", LOG_LEVEL: "warn",
  });
  await waitFor("relay health", async () => {
    const r = await api("/v1/healthz", {}, "");
    return r.ok ? await r.json() : undefined;
  }, 30_000);
  log("e2e", "relay ready");

  // 2. register
  const email = "e2e-" + Date.now() + "@agentdeck.local";
  const reg = await api("/v1/auth/register", { method: "POST", body: JSON.stringify({ email, password: "e2e-password-123", displayName: "E2E" }) }, "");
  if (!reg.ok) throw new Error("register failed: " + reg.status + " " + (await reg.text()));
  const auth = await reg.json() as { accessToken: string };
  accessToken = auth.accessToken;
  cookie = (reg.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]).join("; ");
  if (!cookie) throw new Error("no ad_sess cookie from register");
  log("e2e", "registered " + email);

  // 3. pairing code
  const codeRes = await api("/v1/pairing/codes", { method: "POST", body: "{}" });
  if (!codeRes.ok) throw new Error("pairing code failed: " + codeRes.status + " " + (await codeRes.text()));
  const { code } = await codeRes.json() as { code: string };
  log("e2e", "pairing code " + code);

  // 4. host pair
  const pair = spawnProc("host-pair", ["apps/host-agent/src/main.ts", "pair", code, "--relay", BASE], { AGENTDECK_HOME: HOST_HOME });
  await new Promise<void>((resolve, reject) => {
    pair.on("exit", (c) => (c === 0 ? resolve() : reject(new Error("pair exited " + c))));
    setTimeout(() => reject(new Error("pair timeout")), 60_000);
  });
  log("e2e", "host paired");

  // 5. host run
  spawnProc("host-run", ["apps/host-agent/src/main.ts", "run"], { AGENTDECK_HOME: HOST_HOME, LOG_LEVEL: "warn" });

  const hosts = await waitFor("host online", async () => {
    const r = await api("/v1/hosts");
    if (!r.ok) return undefined;
    const body = await r.json() as { hosts: Array<{ id: string; online: boolean; agents: Array<{ id: string; name: string; kind: string }> }> };
    const h = body.hosts[0];
    if (h && h.online) return body.hosts;
    return undefined;
  }, 120_000);
  const host = hosts[0]!;
  log("e2e", "host online: " + host.id + " agents=" + host.agents.map((a) => a.id + ":" + a.kind).join(","));
  if (!host.agents.some((a) => a.kind === "acp")) throw new Error("no acp agents discovered");

  // 6. ACP sessions for each requested agent
  const wanted = (process.env.E2E_AGENTS ?? "dsh,antigravity").split(",");
  for (const agentId of wanted) {
    const agent = host.agents.find((a) => a.id === agentId);
    if (!agent) { log("acp", agentId + ": not discovered, skipping"); continue; }
    await testAcp(host.id, agentId);
  }

  // 7. DSH web UI bootstrap
  if (host.agents.some((a) => a.id === "dsh")) await testUi(host.id);

  log("e2e", "PASS");
}

async function testAcp(hostId: string, agentId: string) {
  const ws = new WebSocket("ws://127.0.0.1:" + PORT + "/v1/acp/" + hostId + "/" + agentId, {
    headers: { authorization: "Bearer " + accessToken },
  });
  let nextId = 1;
  const pending = new Map<number, (msg: any) => void>();
  const updates: any[] = [];
  const send = (method: string, params: unknown) => new Promise<any>((resolve, reject) => {
    const id = nextId++;
    pending.set(id, resolve);
    ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    setTimeout(() => { if (pending.has(id)) { pending.delete(id); reject(new Error("timeout " + method)); } }, 180_000);
  });
  ws.on("message", (raw) => {
    const msg = JSON.parse(raw.toString());
    if (msg.id && pending.has(msg.id)) { pending.get(msg.id)!(msg); pending.delete(msg.id); return; }
    if (msg.method === "session/update") updates.push(msg.params);
    if (msg.method === "session/request_permission") {
      ws.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { outcome: { outcome: "selected", optionId: msg.params?.options?.[0]?.optionId ?? "allow-once" } } }));
    }
  });
  await new Promise<void>((resolve, reject) => { ws.once("open", resolve); ws.once("error", reject); });
  log("acp", agentId + ": ws connected");

  const init = await send("initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: "agentdeck-e2e", version: "1.0.0" } });
  if (init.error) throw new Error(agentId + " initialize error: " + JSON.stringify(init.error));
  log("acp", agentId + ": initialized " + JSON.stringify(init.result?.agentInfo ?? {}));

  const cwd = WORKSPACE;
  const created = await send("session/new", { cwd, mcpServers: [] });
  if (created.error) throw new Error(agentId + " session/new error: " + JSON.stringify(created.error));
  const sessionId = created.result?.sessionId;
  log("acp", agentId + ": session " + sessionId);

  const listed = await send("session/list", {});
  if (!listed.error) log("acp", agentId + ": sessions listed=" + (listed.result?.sessions?.length ?? 0));

  if (process.env.E2E_REAL_PROMPT === "1") {
    const prompt = await send("session/prompt", { sessionId, prompt: [{ type: "text", text: "Reply with exactly: OK" }] });
    log("acp", agentId + ": prompt stopReason=" + (prompt.result?.stopReason ?? JSON.stringify(prompt.error)));
    if (updates.length === 0) throw new Error(agentId + ": no session/update notifications received");
    log("acp", agentId + ": updates=" + updates.length + " last=" + JSON.stringify(updates[updates.length - 1]).slice(0, 200));
    await send("session/close", { sessionId }).catch(() => undefined);
  }
  ws.close();
}

async function testUi(hostId: string) {
  const boot = await api("/v1/hosts/" + hostId + "/ui/bootstrap", { method: "POST", body: JSON.stringify({ agentId: "dsh" }) });
  if (!boot.ok) throw new Error("ui bootstrap failed: " + boot.status + " " + (await boot.text()));
  const { enterPath } = await boot.json() as { enterPath: string };
  log("ui", "bootstrap " + enterPath);
  const enter = await fetch(BASE + enterPath, { headers: { cookie }, redirect: "manual" });
  const redirected = enter.status === 303 || enter.status === 302;
  log("ui", "enter status=" + enter.status + " -> " + enter.headers.get("location"));
  if (!redirected) throw new Error("expected redirect from UI enter, got " + enter.status);
  const setCookies = enter.headers.getSetCookie?.() ?? [];
  const dshCookie = setCookies.find(c => c.startsWith("dsh-auth-"));
  if (!dshCookie) throw new Error("UI enter did not set a dsh-auth cookie: " + JSON.stringify(setCookies));
  if (!/Path=\/ui\//i.test(dshCookie)) throw new Error("DSH cookie path was not rewritten to the UI mount: " + dshCookie);
  const jar = cookie + "; " + dshCookie.split(";")[0];
  const page = await fetch(BASE + "/ui/" + hostId + "/", { headers: { cookie: jar } });
  const html = await page.text();
  log("ui", "page status=" + page.status + " bytes=" + html.length);
  if (!page.ok) throw new Error("UI page failed: " + page.status + " " + html.slice(0, 300));
}

function killGroup(child: ChildProcess, signal: NodeJS.Signals) {
  if (!child.pid) return;
  try { process.kill(-child.pid, signal); } catch { try { child.kill(signal); } catch {} }
}

const cleanup = () => {
  if (process.env.KEEP === "1") return;
  for (const c of children) killGroup(c, "SIGTERM");
};

async function waitForPort(): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const server = createServer();
    server.once("error", (error: NodeJS.ErrnoException) => {
      reject(new Error("port " + PORT + " is already in use (" + error.code + "); another AgentDeck e2e run is probably active"));
    });
    server.listen(PORT, "127.0.0.1", () => server.close(() => resolve()));
  });
}
process.on("exit", cleanup);
process.on("SIGINT", () => { cleanup(); process.exit(130); });

main().catch((e) => {
  console.error("[e2e] FAIL", e);
  cleanup();
  setTimeout(() => process.exit(1), 1500);
});