/**
 * Verify a deployed AgentDeck relay end-to-end through the public internet.
 *
 * Usage:
 *   RELAY_URL=https://relay.example.com EMAIL=... PASSWORD=... \
 *     [AGENT=dsh] [REAL_PROMPT=1] npx tsx scripts/verify-production.ts
 *
 * Checks: login, hosts online, ACP initialize + session/new + session/list,
 * optional real prompt, DSH web UI bootstrap (303 -> cookie -> 200).
 */
import WebSocket from "ws";

const RELAY = (process.env.RELAY_URL ?? "").replace(/\/$/, "");
const EMAIL = process.env.EMAIL ?? "";
const PASSWORD = process.env.PASSWORD ?? "";
const WANTED_AGENT = process.env.AGENT ?? "dsh";
const REAL_PROMPT = process.env.REAL_PROMPT === "1";

if (!RELAY || !EMAIL || !PASSWORD) {
  console.error("Set RELAY_URL, EMAIL and PASSWORD");
  process.exit(2);
}

const log = (s: string) => console.log("[verify] " + s);
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

async function api(path: string, init: RequestInit = {}, token?: string): Promise<Response> {
  const headers = new Headers(init.headers);
  if (token) headers.set("authorization", "Bearer " + token);
  if (init.body && !headers.has("content-type")) headers.set("content-type", "application/json");
  return fetch(RELAY + path, { ...init, headers });
}

async function main() {
  const login = await api("/v1/auth/login", { method: "POST", body: JSON.stringify({ email: EMAIL, password: PASSWORD }) });
  if (!login.ok) throw new Error("login " + login.status + ": " + (await login.text()).slice(0, 200));
  const auth = await login.json() as { accessToken: string };
  const token = auth.accessToken;
  const cookie = (login.headers.getSetCookie?.() ?? []).map(c => c.split(";")[0]).join("; ");
  log("login ok, cookie=" + (cookie ? "yes" : "no"));

  const hostsRes = await api("/v1/hosts", {}, token);
  const { hosts } = await hostsRes.json() as { hosts: Array<{ id: string; name: string; online: boolean; agents: Array<{ id: string; kind: string }> }> };
  const host = hosts.find(h => h.online && h.agents.some(a => a.id === WANTED_AGENT));
  if (!host) throw new Error("no online host with agent " + WANTED_AGENT + "; hosts=" + JSON.stringify(hosts.map(h => ({ name: h.name, online: h.online }))));
  log("host online: " + host.name + " (" + host.id + ")");

  await acp(host.id, WANTED_AGENT, token);
  if (host.agents.some(a => a.id === "dsh")) await dshUi(host.id, token, cookie);
  log("PASS");
}

async function acp(hostId: string, agentId: string, token: string) {
  const url = RELAY.replace(/^http/, "ws") + "/v1/acp/" + hostId + "/" + agentId;
  const ws = new WebSocket(url, { headers: { authorization: "Bearer " + token } });
  let id = 0;
  const pending = new Map<number, (m: any) => void>();
  const updates: any[] = [];
  const send = (method: string, params: unknown) => new Promise<any>((resolve, reject) => {
    const n = ++id; pending.set(n, resolve);
    ws.send(JSON.stringify({ jsonrpc: "2.0", id: n, method, params }));
    setTimeout(() => { if (pending.has(n)) { pending.delete(n); reject(new Error("timeout " + method)); } }, 180_000);
  });
  ws.on("message", raw => {
    const m = JSON.parse(raw.toString());
    if (m.id && pending.has(m.id)) { pending.get(m.id)!(m); pending.delete(m.id); return; }
    if (m.method === "session/update") updates.push(m.params);
    if (m.method === "session/request_permission") {
      ws.send(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { outcome: { outcome: "selected", optionId: m.params?.options?.[0]?.optionId ?? "allow-once" } } }));
    }
  });
  await new Promise<void>((resolve, reject) => { ws.once("open", resolve); ws.once("error", reject); });
  try {
    const init = await send("initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: "agentdeck-verify", version: "1.0.0" } });
    if (init.error) throw new Error(agentId + " initialize: " + JSON.stringify(init.error));
    log(agentId + " ACP initialize: " + (init.result?.agentInfo?.name ?? "ok"));
    const cwd = process.env.WORKSPACE ?? process.env.HOME ?? "/tmp";
    const created = await send("session/new", { cwd, mcpServers: [] });
    if (created.error) throw new Error(agentId + " session/new: " + JSON.stringify(created.error));
    log(agentId + " session/new: " + created.result.sessionId);
    const list = await send("session/list", {});
    if (!list.error) log(agentId + " session/list: " + (list.result?.sessions?.length ?? 0) + " session(s)");
    if (REAL_PROMPT) {
      const result = await send("session/prompt", { sessionId: created.result.sessionId, prompt: [{ type: "text", text: "Reply with exactly: OK" }] });
      if (result.error) throw new Error(agentId + " prompt: " + JSON.stringify(result.error));
      log(agentId + " prompt stopReason=" + result.result?.stopReason + ", updates=" + updates.length);
      if (updates.length === 0) throw new Error(agentId + " no streaming updates");
      await send("session/close", { sessionId: created.result.sessionId }).catch(() => undefined);
    }
  } finally {
    ws.close();
  }
}

async function dshUi(hostId: string, token: string, cookie: string) {
  const boot = await api("/v1/hosts/" + hostId + "/ui/bootstrap", { method: "POST", body: JSON.stringify({ agentId: "dsh" }) }, token);
  if (!boot.ok) throw new Error("ui bootstrap " + boot.status + ": " + (await boot.text()).slice(0, 200));
  const { enterPath } = await boot.json() as { enterPath: string };
  const enter = await fetch(RELAY + enterPath, { headers: { cookie }, redirect: "manual" });
  const dshCookie = (enter.headers.getSetCookie?.() ?? []).find(c => c.startsWith("dsh-auth-"));
  if (enter.status !== 303 || !dshCookie) throw new Error("ui enter failed: " + enter.status);
  if (!/Path=\/ui\//i.test(dshCookie)) throw new Error("dsh cookie path not rewritten");
  const page = await fetch(RELAY + "/ui/" + hostId + "/", { headers: { cookie: cookie + "; " + dshCookie.split(";")[0] } });
  const html = await page.text();
  if (!page.ok) throw new Error("ui page " + page.status + ": " + html.slice(0, 120));
  log("DSH Web UI through public relay: 200, " + html.length + " bytes");
}

main().catch(e => { console.error("[verify] FAIL", e); process.exit(1); });
