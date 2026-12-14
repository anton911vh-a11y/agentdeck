import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { AcpManager } from "../apps/host-agent/src/acpManager.ts";
import { discoverAgents, type Agent } from "../apps/host-agent/src/agentRegistry.ts";
import { CodexChats } from "../apps/host-agent/src/chats/codexChats.ts";
import { parseLine } from "@agentdeck/acp-bridge";
import { isNotification, type ChatListResult, type ChatNewResult, type ChatOpenResult } from "@agentdeck/protocol";

const home = await mkdtemp(join(tmpdir(), "agentdeck-chats-"));
const previousHome = process.env.AGENTDECK_HOME;
process.env.AGENTDECK_HOME = home;
const logger = { debug() {}, info() {}, warn: console.warn, error: console.error };
const manager = new AcpManager(home, [homedir(), tmpdir()], () => {}, logger);
const realPrompt = process.env.AGENTDECK_REAL_PROMPT === "1";

function snippet(text: string | undefined) {
  return JSON.stringify((text ?? "").replace(/\s+/g, " ").trim().slice(0, 76));
}

async function channel(agent: Agent) {
  const id = "probe-" + agent.info.id;
  const replies = new Map<number, (line: string) => void>();
  const updates: Array<Record<string, unknown>> = [];
  let requestId = 0;
  await manager.open(agent, id, frame => {
    if (frame.type !== "acp.frame") return;
    const message = parseLine(frame.data);
    if (!message) return;
    if (typeof message.id === "number") replies.get(message.id)?.(frame.data);
    if (isNotification(message) && message.method === "session/update") {
      updates.push((message.params as { update: Record<string, unknown> }).update);
    }
  });
  return {
    updates,
    close: () => manager.close(id),
    async request<T>(method: string, params: object = {}): Promise<T> {
      const current = ++requestId;
      let response: string | undefined;
      replies.set(current, line => { response = line; });
      try {
        await manager.receive(id, JSON.stringify({ jsonrpc: "2.0", id: current, method, params }));
        const parsed = response && parseLine(response);
        if (!parsed || "method" in parsed) throw new Error(method + " produced no response");
        if (parsed.error) throw new Error(parsed.error.message);
        return parsed.result as T;
      } finally {
        replies.delete(current);
      }
    },
  };
}

function printHistory(id: string, chat: ChatOpenResult) {
  const user = chat.messages.find(message => message.role === "user" && message.text);
  const assistant = chat.messages.find(message => message.role === "assistant" && message.text);
  console.log(id + " open: messages=" + chat.messages.length + " truncated=" + Boolean(chat.truncated) +
    " user=" + snippet(user?.text) + " assistant=" + snippet(assistant?.text));
  if (!user || !assistant) throw new Error("History does not contain both user and assistant text");
}

async function probe(agent: Agent) {
  const id = agent.info.id;
  const client = await channel(agent);
  try {
    await client.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
    const { chats } = await client.request<ChatListResult>("x/chats/list");
    console.log(id + " list: " + chats.length + " chats");
    for (const chat of chats.slice(0, 3)) {
      console.log("  " + (chat.updatedAt ?? "unknown date") + " " + snippet(chat.title));
    }
    if (!chats.length) throw new Error("No chats found");
    if (id !== "codex") {
      let opened = false;
      for (const chat of chats.slice(0, 8)) {
        const previousUpdates = client.updates.length;
        let result: ChatOpenResult;
        try {
          result = await client.request<ChatOpenResult>("x/chats/open", { chatId: chat.id });
        } catch (error) {
          console.warn(id + " open skipped " + chat.id + ": " + (error as Error).message);
          continue;
        }
        if (id === "antigravity" && client.updates.length !== previousUpdates) {
          throw new Error("Antigravity load replay was broadcast");
        }
        if (!result.messages.some(message => message.role === "user" && message.text) ||
            !result.messages.some(message => message.role === "assistant" && message.text)) continue;
        printHistory(id, result);
        opened = true;
        break;
      }
      if (!opened) throw new Error("No readable chat with user and assistant text among the newest eight");
    }
    if (id === "dsh" && realPrompt) {
      const chat = await client.request<ChatNewResult>("x/chats/new", { cwd: home });
      const firstUpdate = client.updates.length;
      const result = await client.request<{ stopReason: string }>("session/prompt", {
        sessionId: chat.sessionId, prompt: [{ type: "text", text: "Reply with exactly: OK" }],
      });
      const text = answerText(client.updates.slice(firstUpdate));
      console.log("dsh new prompt: stopReason=" + result.stopReason + " text=" + snippet(text));
      if (result.stopReason !== "end_turn" || text.trim() !== "OK") throw new Error("Unexpected DSH prompt result");
    }
  } finally {
    client.close();
    await manager.stop(id);
  }

  if (id === "codex" && realPrompt) {
    const updates: Array<Record<string, unknown>> = [];
    const codex = new CodexChats({ command: agent.command, env: agent.env, logger }, (_, update) => updates.push(update));
    try {
      const chat = await codex.new({ cwd: home }, true);
      const result = await codex.prompt(chat.sessionId, "Reply with exactly: OK");
      const text = answerText(updates);
      console.log("codex ephemeral prompt: stopReason=" + result.stopReason + " text=" + snippet(text));
      if (result.stopReason !== "end_turn" || text.trim() !== "OK") throw new Error("Unexpected Codex prompt result");
    } finally {
      await codex.stop();
    }
  }
}

function answerText(updates: Array<Record<string, unknown>>) {
  return updates.filter(update => update.sessionUpdate === "agent_message_chunk")
    .map(update => (update.content as { text: string }).text).join("");
}

try {
  const agents = await discoverAgents();
  for (const id of ["dsh", "antigravity", "codex"]) {
    try {
      const agent = agents.find(agent => agent.info.id === id);
      if (!agent) throw new Error("Executable was not discovered");
      await probe(agent);
    } catch (error) {
      console.error(id + " probe failed: " + (error as Error).message);
      process.exitCode = 1;
    }
  }
} finally {
  await manager.shutdown();
  if (previousHome === undefined) delete process.env.AGENTDECK_HOME;
  else process.env.AGENTDECK_HOME = previousHome;
  await rm(home, { recursive: true, force: true });
}
