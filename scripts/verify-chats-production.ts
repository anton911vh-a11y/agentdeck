/**
 * Verify unified chat history/continue through a deployed relay.
 *
 * Usage:
 *   RELAY_URL=https://... EMAIL=... PASSWORD=... npx tsx scripts/verify-chats-production.ts
 * Env: AGENTS=dsh,antigravity,codex (default all), NEW_CHAT=1 to create a new DSH chat and prompt.
 */
import WebSocket from "ws";

const RELAY = (process.env.RELAY_URL ?? "").replace(/\/$/, "");
const EMAIL = process.env.EMAIL ?? "";
const PASSWORD = process.env.PASSWORD ?? "";
const AGENTS = (process.env.AGENTS ?? "dsh,antigravity,codex").split(",").map(s => s.trim()).filter(Boolean);
const NEW_CHAT = process.env.NEW_CHAT === "1";
if (!RELAY || !EMAIL || !PASSWORD) { console.error("Set RELAY_URL, EMAIL, PASSWORD"); process.exit(2); }
const log = (s: string) => console.log("[chats] " + s);

async function api(path: string, init: RequestInit = {}, token?: string): Promise<Response> {
  const headers = new Headers(init.headers);
  if (token) headers.set("authorization", "Bearer " + token);
  if (init.body && !headers.has("content-type")) headers.set("content-type", "application/json");
  return fetch(RELAY + path, { ...init, headers });
}

async function main() {
  const login = await api("/v1/auth/login", { method: "POST", body: JSON.stringify({ email: EMAIL, password: PASSWORD }) });
  if (!login.ok) throw new Error("login " + login.status);
  const { accessToken } = await login.json() as { accessToken: string };
  const { hosts } = await (await api("/v1/hosts", {}, accessToken)).json() as { hosts: Array<{ id: string; name: string; online: boolean; agents: Array<{ id: string; capabilities?: { chat?: boolean } }> }> };
  const host = hosts.find(h => h.online);
  if (!host) throw new Error("no online host");
  log("host " + host.name + " agents: " + host.agents.map(a => a.id + (a.capabilities?.chat ? "(chat)" : "")).join(","));
  for (const agentId of AGENTS) {
    if (!host.agents.some(a => a.id === agentId)) { log(agentId + ": not discovered, skip"); continue; }
    await testAgent(host.id, agentId, accessToken);
  }
  log("PASS");
}

async function testAgent(hostId: string, agentId: string, token: string) {
  const url = RELAY.replace(/^http/, "ws") + "/v1/acp/" + hostId + "/" + agentId;
  const ws = new WebSocket(url, { headers: { authorization: "Bearer " + token } });
  let id = 0;
  const pending = new Map<number, (m: any) => void>();
  const notes: any[] = [];
  const send = (method: string, params: unknown, timeout = 120_000) => new Promise<any>((resolve, reject) => {
    const n = ++id; pending.set(n, resolve);
    ws.send(JSON.stringify({ jsonrpc: "2.0", id: n, method, params }));
    setTimeout(() => { if (pending.has(n)) { pending.delete(n); reject(new Error("timeout " + method)); } }, timeout);
  });
  ws.on("message", raw => {
    const m = JSON.parse(raw.toString());
    if (m.id && pending.has(m.id)) { pending.get(m.id)!(m); pending.delete(m.id); return; }
    if (m.method) notes.push(m);
    if (m.method === "session/request_permission") {
      ws.send(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { outcome: { outcome: "selected", optionId: m.params?.options?.[0]?.optionId ?? "allow-once" } } }));
    }
  });
  await new Promise<void>((resolve, reject) => { ws.once("open", resolve); ws.once("error", reject); });
  try {
    const init = await send("initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: "agentdeck-chats-verify", version: "1.0.0" } });
    if (init.error) throw new Error(agentId + " initialize: " + JSON.stringify(init.error));
    log(agentId + ": initialized " + (init.result?.agentInfo?.name ?? ""));
    const list = await send("x/chats/list", {});
    if (list.error) throw new Error(agentId + " x/chats/list: " + JSON.stringify(list.error));
    const chats = list.result?.chats ?? [];
    log(agentId + ": chats=" + chats.length + " first=" + chats.slice(0, 3).map((c: any) => JSON.stringify(c.title)).join(", "));
    if (chats.length === 0) throw new Error(agentId + ": empty chat list");
    const target = chats.find((c: any) => c.title && !c.title.toLowerCase().includes("acknowledge")) ?? chats[0];
    const open = await send("x/chats/open", { chatId: target.id }, 180_000);
    if (open.error) throw new Error(agentId + " x/chats/open: " + JSON.stringify(open.error));
    const messages = open.result?.messages ?? [];
    const user = messages.find((m: any) => m.role === "user" && m.text);
    const assistant = messages.find((m: any) => m.role === "assistant" && m.text);
    const assistantChars = messages.filter((m: any) => m.role === "assistant").reduce((n: number, m: any) => n + (m.text?.length ?? 0), 0);
    log(agentId + ": opened " + JSON.stringify(target.title) + " messages=" + messages.length
      + " assistantChars=" + assistantChars
      + " user=" + JSON.stringify((user?.text ?? "").slice(0, 80))
      + " assistant=" + JSON.stringify((assistant?.text ?? "").slice(0, 80)));
    if (messages.length === 0) throw new Error(agentId + ": opened chat has no messages");
    if (!user && !assistant) throw new Error(agentId + ": no user/assistant text messages");
    if (NEW_CHAT && agentId === "dsh") {
      const created = await send("x/chats/new", { cwd: process.env.WORKSPACE ?? process.env.HOME });
      if (created.error) throw new Error("new chat: " + JSON.stringify(created.error));
      log("new chat: " + created.result.sessionId + " cwd=" + created.result.cwd);
      const prompt = await send("session/prompt", { sessionId: created.result.sessionId, prompt: [{ type: "text", text: "Reply with exactly: OK" }] }, 180_000);
      log("prompt: " + JSON.stringify(prompt.result ?? prompt.error).slice(0, 200));
    }
  } finally {
    ws.close();
  }
}

main().catch(e => { console.error("[chats] FAIL", e); process.exit(1); });