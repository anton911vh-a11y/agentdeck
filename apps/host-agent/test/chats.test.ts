import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { zstdCompressSync } from "node:zlib";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AcpHub, type AcpSessionUpdateParams } from "@agentdeck/acp-bridge";
import { parseJsonRpcLine, type AgentInfo, type TunnelFrame } from "@agentdeck/protocol";
import { AcpManager } from "../src/acpManager.ts";
import { AntigravityChats, antigravityMessages, parseAntigravityUsage } from "../src/chats/antigravityChats.ts";
import { stageAttachments } from "../src/chats/attachments.ts";
import { ClaudeChats, parseClaudeLines } from "../src/chats/claudeChats.ts";
import { CodexChats } from "../src/chats/codexChats.ts";
import { DshChats, isDeepSeekHarnessProcess, parseDshCredentialsGrant, parseDshLog, parseDshUserSummary } from "../src/chats/dshChats.ts";
import { OpencodeChats } from "../src/chats/opencodeChats.ts";
import { buildDshOverlayPatch, parseDesktopDshCatalog } from "../src/dshAgent.ts";
import { parseMultiToolQuota } from "../src/multitoolAgent.ts";
import { versionFrom } from "../src/util.ts";

let home: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "agentdeck-chats-test-"));
  vi.stubEnv("AGENTDECK_HOME", home);
  vi.stubEnv("CODEX_HOME", join(home, "codex-home"));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

const text = (value: string) => ({ type: "text", text: value });
const frame = (...events: unknown[]) => zstdCompressSync(events.map(event => JSON.stringify(event)).join("\n") + "\n");
const user = (value: string) => ({ type: "user/message", data: { content: [text(value)] } });

it("parses concatenated DSH frames, reasoning, and tool calls without duplicate cards", () => {
  const { messages, title } = parseDshLog(Buffer.concat([
    frame(user("What happened?"),
      { type: "user/message", data: { source: { kind: "runtime-context" }, content: [text("Internal")] } },
      { type: "assistant/message", time: 1000, data: { message: { content: [
        { type: "reasoning", text: "Think" }, { type: "tool-call", id: "c", name: "read", arguments: "{}" },
      ] } } },
      { type: "tool/call", data: { callId: "c", name: "read" } }),
    frame({ type: "tool/result", data: { message: { toolCallId: "c", content: [text("x".repeat(2200))] } } },
      { type: "tool/call", data: { callId: "other", name: "write" } },
      { type: "tool/result", data: { message: { toolCallId: "other", isError: true, content: [text("permission denied")] } } },
      { type: "assistant/message", data: { message: { content: [text("Done")] } } },
      { type: "session/title", data: { title: "Fixture title" } }),
  ]));
  expect(title).toBe("Fixture title");
  expect(messages).toMatchObject([
    { role: "user", text: "What happened?" },
    { role: "assistant", at: "1970-01-01T00:00:01.000Z", thinking: "Think", tools: [{ id: "c", name: "read", input: "{}", status: "completed" }] },
    { role: "assistant", tools: [{ id: "other", name: "write", output: "permission denied", status: "failed" }] },
    { role: "assistant", text: "Done" },
  ]);
  expect(messages[1].tools?.[0].output).toBe("x".repeat(1999) + "…");
});

it("lists DSH cache records newest-first, skips blank/partial files and opens the newest 300 messages", async () => {
  const cache = join(home, "storages", "session_projcache", "sessions");
  const sessions = join(home, "sessions", "desktop-workspace", "chat");
  await Promise.all([mkdir(cache, { recursive: true }), mkdir(join(home, "storages"), { recursive: true }), mkdir(sessions, { recursive: true })]);
  const cacheEntry = (rows: Record<string, unknown>, lastPromptAt: number, blank = false) => JSON.stringify({
    record: { rows: { ...rows, workingDirectory: { val: home }, sessionListMetadata: { val: { lastPromptAt, blank } } } },
  });
  await Promise.all([
    writeFile(join(home, "storages", "workspace.json"), JSON.stringify({ tables: { workspaces: {
      project: { path: home, title: "Project", updatedAt: "2026-01-01T00:00:00.000Z",
        sessionIds: ["chat", "older", "outline", "blank"] },
    } } })),
    writeFile(join(cache, "chat.json"), cacheEntry({ modelSelection: { val: { lastUsed: { model: "deepseek" } } } }, 5000)),
    writeFile(join(cache, "older.json"), cacheEntry({ title: { val: "Older chat" } }, 1000)),
    writeFile(join(cache, "outline.json"), cacheEntry({ turnOutline: { val: { turns: [{ prompt: "Outline prompt" }] } } }, 2000)),
    writeFile(join(cache, "blank.json"), cacheEntry({ title: { val: "Blank" } }, 9000, true)),
    writeFile(join(cache, "partial.json"), "{"),
    writeFile(join(sessions, "session.v4.jsonl.zstd"), Buffer.concat([
      frame(user("first prompt")), frame(...Array.from({ length: 302 }, (_, i) => user("prompt " + i))),
    ])),
  ]);
  const hub = {
    request: vi.fn(async () => ({ sessionId: "new" })),
    resumeSession: vi.fn(async () => ({ configOptions: [{ id: "model" }] })),
    isSessionActive: vi.fn(() => false),
  };
  const chats = new DshChats(hub, home);
  expect(await chats.list()).toMatchObject([
    { id: "chat", title: "first prompt", cwd: home, updatedAt: "1970-01-01T00:00:05.000Z", model: "deepseek", agentId: "dsh" },
    { id: "outline", title: "Outline prompt" }, { id: "older", title: "Older chat" },
  ]);
  const open = await chats.open("chat");
  expect(hub.resumeSession).toHaveBeenCalledWith("chat", home);
  expect(open).toMatchObject({ title: "first prompt", configOptions: [{ id: "model" }], truncated: true });
  expect(open.messages).toHaveLength(300);
  expect(open.messages[0].text).toBe("prompt 2");
  expect(await chats.new({ cwd: home })).toMatchObject({ sessionId: "new", cwd: home });
  expect(hub.request).toHaveBeenCalledWith("session/new", { cwd: home, mcpServers: [] });
});

it("groups Antigravity chunks, ignores bookkeeping, and merges tool updates by call ID", async () => {
  const chunk = (sessionUpdate: string, value: string) => ({ sessionUpdate, content: text(value) });
  const updates: AcpSessionUpdateParams[] = [
    chunk("user_message_chunk", "Q"), chunk("user_message_chunk", "?"),
    chunk("agent_thought_chunk", "think"), { sessionUpdate: "plan", entries: [] },
    chunk("agent_message_chunk", "One"), { sessionUpdate: "usage_update", used: 2 },
    chunk("agent_message_chunk", " two"),
    { sessionUpdate: "tool_call", toolCallId: "c", kind: "read", title: "Read a file", status: "in_progress", rawInput: { path: "x" } },
    { sessionUpdate: "tool_call_update", toolCallId: "c", status: "completed", content: [{ type: "content", content: text("contents") }] },
    chunk("agent_message_chunk", "last"),
  ].map(update => ({ sessionId: "agy", update }));
  expect(antigravityMessages(updates)).toMatchObject([
    { role: "user", text: "Q?" }, { role: "assistant", text: "One two", thinking: "think" },
    { role: "assistant", tools: [{ id: "c", name: "read", title: "Read a file", status: "completed", input: '{"path":"x"}', output: "contents" }] },
    { role: "assistant", text: "last" },
  ]);
  expect(antigravityMessages([
    { sessionId: "agy", update: { sessionUpdate: "user_message_chunk", content: { type: "image", data: "AQID", mimeType: "image/png" } } },
    { sessionId: "agy", update: { sessionUpdate: "user_message_chunk", content: text("Check photo") } },
  ])).toMatchObject([
    { role: "user", text: "Check photo", images: [{ data: "AQID", mimeType: "image/png" }] },
  ]);
  const hub = {
    request: vi.fn(async (method: string) => method === "session/new"
      ? { sessionId: "agy-branch", configOptions: [] }
      : { sessions: [{ sessionId: "agy", cwd: home, title: "Chat", updatedAt: "2026-01-01" }] }),
    loadSession: vi.fn(async () => ({ result: { configOptions: [], models: { currentModelId: "gemini" } }, updates })),
  };
  const agy = new AntigravityChats(hub);
  expect(await agy.open("agy")).toMatchObject({
    sessionId: "agy", cwd: home, title: "Chat", messages: antigravityMessages(updates), configOptions: [],
    models: { currentModelId: "gemini" },
  });
  expect(hub.loadSession).toHaveBeenCalledWith("agy", home);

  const branched = await agy.branch({ chatId: "agy", quote: "One two", messageText: "One two" });
  expect(branched).toMatchObject({ sessionId: "agy-branch", forkedFrom: "agy", seedQuote: "One two" });
  expect(agy.promptPrefix("agy-branch")).toContain("One two");

  const agyQuota = parseAntigravityUsage({
    command: {
      data: {
        groups: [
          {
            name: "Gemini Models",
            buckets: [
              { id: "gemini-5h", window: "5h", remaining_fraction: 0.29, reset_time: "2026-12-15T14:00:39Z" },
              { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.13, reset_time: "2026-12-20T09:55:34Z" },
            ],
          },
          {
            name: "Claude and GPT models",
            buckets: [{ id: "3p-weekly", window: "weekly", remaining_fraction: 0.07, reset_time: "2026-12-16T22:10:35Z" }],
          },
        ],
      },
    },
  });
  expect(agyQuota).toMatchObject({
    exhausted: false,
    planType: "Antigravity",
    windows: [
      { group: "Gemini", label: "Gemini · 5 ч", usedPercent: 71 },
      { group: "Gemini", label: "Gemini · Неделя", usedPercent: 87 },
      { group: "Claude/GPT", label: "Claude/GPT · Неделя", usedPercent: 93 },
    ],
  });

  // A disabled 5h bucket is not enforced once the weekly limit is hit; it must
  // be ignored instead of showing a bogus live limit.
  const disabledQuota = parseAntigravityUsage({
    command: {
      data: {
        groups: [
          {
            name: "Gemini Models",
            buckets: [
              { id: "gemini-weekly", window: "weekly", remaining_fraction: 0, reset_time: "2026-12-20T09:55:34Z" },
              { id: "gemini-5h", window: "5h", disabled: true, remaining_fraction: 0.9999 },
            ],
          },
          {
            name: "Claude and GPT models",
            buckets: [
              { id: "3p-weekly", window: "weekly", remaining_fraction: 1 },
              { id: "3p-5h", window: "5h", remaining_fraction: 1 },
            ],
          },
        ],
      },
    },
  });
  expect(disabledQuota?.windows).toMatchObject([
    { group: "Gemini", label: "Gemini · Неделя", usedPercent: 100, resetsAt: "2026-12-20T09:55:34Z" },
    { group: "Claude/GPT", label: "Claude/GPT · Неделя", usedPercent: 0 },
    { group: "Claude/GPT", label: "Claude/GPT · 5 ч", usedPercent: 0 },
  ]);
  expect(disabledQuota?.exhausted).toBe(false);

  // `agy usage --json` can take longer than the default 3 s probe timeout.
  const agyFixture = fileURLToPath(new URL("./fixtures/fake-agy.mjs", import.meta.url));
  const slowAgy = new AntigravityChats(hub, { command: agyFixture, env: { FAKE_AGY_DELAY_MS: "3500" } });
  const slowQuota = (await slowAgy.options(true)).quota;
  expect(slowQuota).toMatchObject({ planType: "Antigravity" });
  expect(slowQuota?.windows[0]).toMatchObject({ group: "Gemini", usedPercent: 50 });

  const grant = parseDshCredentialsGrant('version: 1\nrecords:\n  deepseek-account-platform/default:\n    token: "tok-123"\n    issuer: "https://platform.deepseek.com"\n');
  expect(grant).toEqual({ token: "tok-123", issuer: "https://platform.deepseek.com" });
  const dshQuota = parseDshUserSummary({
    data: {
      biz_data: {
        normal_wallets: [{ currency: "USD", balance: "7.152" }],
        bonus_wallets: [{ currency: "USD", balance: "0" }],
        total_costs: [{ currency: "USD", amount: "12.848" }],
      },
    },
  });
  expect(dshQuota).toMatchObject({
    exhausted: false,
    creditsBalance: "$7.15",
    summary: "Баланс DeepSeek: $7.15 · потрачено $12.85",
  });
});

const codexFixture = fileURLToPath(new URL("./fixtures/fake-codex-app-server.mjs", import.meta.url));

it("maps Codex history and streaming items and correlates completed, failed and interrupted turns", async () => {
  const updates = vi.fn();
  const codex = new CodexChats({ command: codexFixture, cwd: home }, updates);
  try {
    expect(await codex.initialize()).toMatchObject({ protocolVersion: 1 });
    expect((await codex.options()).quota).toMatchObject({
      exhausted: false,
      planType: "plus",
      windows: [{ label: "5 ч", usedPercent: 42 }, { label: "Неделя", usedPercent: 63 }],
    });
    expect((await codex.list()).map(chat => chat.id)).toEqual(["recorded", "older"]);
    const open = await codex.open("recorded");
    expect(open.messages).toMatchObject([
      { role: "user", text: "Question" }, { thinking: "Summary\nDetails" },
      { tools: [{ name: "commandExecution", input: "hostname", output: "localhost" }] },
      { tools: [{ name: "fileChange", input: "file.txt", output: "+line" }] },
      { tools: [{ name: "mcpToolCall", title: "test/read", output: "result" }] },
      { role: "assistant", text: "Answer" },
    ]);
    const olderOpen = await codex.open("older");
    expect(olderOpen.messages).toMatchObject([
      { role: "user", text: "как дела" },
      { role: "assistant", text: expect.stringContaining("⚠️ Превышен лимит запросов") },
    ]);
    const { sessionId } = await codex.new({ cwd: home });
    expect(await codex.prompt(sessionId, "prompt")).toEqual({ stopReason: "end_turn" });
    expect(updates.mock.calls).toMatchObject([
      [sessionId, { sessionUpdate: "agent_thought_chunk", content: text("Think") }],
      [sessionId, { sessionUpdate: "tool_call", toolCallId: "tool-live", kind: "execute", status: "in_progress" }],
      [sessionId, { sessionUpdate: "tool_call_update", status: "completed", content: [{ type: "content", content: text("localhost") }] }],
      [sessionId, { sessionUpdate: "agent_message_chunk", content: text("O") }],
      [sessionId, { sessionUpdate: "agent_message_chunk", content: text("K") }],
    ]);
    expect(await codex.prompt(sessionId, "fail")).toMatchObject({ stopReason: "error" });
    const waiting = codex.prompt(sessionId, "wait");
    await codex.cancel(sessionId);
    expect(await waiting).toEqual({ stopReason: "cancelled" });
    await expect(codex.prompt(sessionId, "crash")).rejects.toThrow("exited");
    expect((await codex.list()).map(chat => chat.id)).toEqual(["recorded", "older"]);
    expect(await codex.prompt(sessionId, "prompt")).toEqual({ stopReason: "end_turn" });
    await expect(codex.prompt("nonexistent-thread", "prompt")).rejects.toThrow();
    const quotaFail = await codex.prompt(sessionId, "quota-fail");
    expect(quotaFail.stopReason).toBe("error");
    expect(quotaFail.quota?.exhausted).toBe(true);
    expect(quotaFail.error).toContain("Превышен лимит запросов");
    expect(quotaFail.error).toContain("5 ч: 100%");
    expect(quotaFail.error).toContain("Лимит обновится");
    expect(updates.mock.calls.some(([, u]) => String((u as any).content?.text ?? "").includes("Превышен лимит запросов"))).toBe(true);
    await expect(codex.closeSession(sessionId)).resolves.toBeUndefined();
  } finally {
    await codex.stop();
  }
});

it("intercepts x/chats at the ACP channel and routes Codex without a hub", async () => {
  const fixture = fileURLToPath(new URL("../../../packages/acp-bridge/test/fixtures/fake-acp-agent.mjs", import.meta.url));
  const factory = vi.fn(options => new AcpHub(options));
  const manager = new AcpManager(home, [home], vi.fn(), undefined, factory);
  const frames: TunnelFrame[] = [];
  const send = (frame: TunnelFrame) => { frames.push(frame); };
  const open = async (id: string, kind: AgentInfo["kind"], command: string, args: string[]) => {
    await manager.open({
      info: { id, kind, name: id, status: "stopped", builtin: true, capabilities: { acp: kind === "acp", webUi: false, chat: true } },
      command, args, enabled: true,
    }, id, send);
    return async (method: string, params: object = {}) => {
      await manager.receive(id, JSON.stringify({ jsonrpc: "2.0", id: "request", method, params }));
      const response = frames.at(-1);
      expect(response).toMatchObject({ type: "acp.frame", channelId: id });
      return response?.type === "acp.frame" ? parseJsonRpcLine(response.data) : undefined;
    };
  };
  try {
    const acp = await open("antigravity", "acp", process.execPath, [fixture]);
    expect(await acp("x/chats/new", { cwd: home })).toMatchObject({ result: { sessionId: "session-1" } });
    expect(await acp("x/chats/list")).toMatchObject({ result: { chats: [{ id: "session-1", source: "antigravity" }] } });
    const start = frames.length;
    expect(await acp("x/chats/open", { chatId: "session-1" })).toMatchObject({
      result: { messages: [{ text: "Old question" }, { text: "Old answer continued" }] },
    });
    const responses = frames.slice(start)
      .filter((frame): frame is Extract<TunnelFrame, { type: "acp.frame" }> => frame.type === "acp.frame")
      .map(frame => parseJsonRpcLine(frame.data))
      .filter(message => message !== undefined && "id" in message);
    expect(responses).toHaveLength(1);
    expect(await acp("x/chats/open", { chatId: "missing" })).toMatchObject({ error: { code: -32000 } });
    expect(await acp("fixture/inspect")).toMatchObject({ result: { calls: [
      { method: "initialize" }, { method: "session/new" }, { method: "session/list" }, { method: "session/list" },
      { method: "session/load" }, { method: "session/list" }, { method: "fixture/inspect" },
    ] } });
    const codex = await open("codex", "exec", codexFixture, []);
    expect(await codex("initialize")).toMatchObject({ result: { agentInfo: { name: "Codex" } } });
    expect(await codex("x/chats/list")).toMatchObject({ result: { chats: [{ id: "recorded" }, { id: "older" }] } });
    expect(await codex("x/chats/new", { cwd: home })).toMatchObject({ result: { sessionId: "new" } });
    expect(await codex("session/prompt", { sessionId: "new", prompt: [text("prompt")] })).toMatchObject({ result: { stopReason: "end_turn" } });
    expect(factory).toHaveBeenCalledTimes(1);
  } finally {
    await manager.shutdown();
  }
});

it("syncs Desktop DSH models & subagents safely without UI or external plugins", () => {
  const desktopYaml = `
- id: ui-settings-account
  name: "@deepseek-ai/dsh-client-ui-settings-account"
  config:
    version: 1
- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    providers:
      sber:
        displayName: Sber GigaChat
        models:
          - id: GigaChat-3-Ultra
            name: GigaChat 3 Ultra
      nvidia:
        displayName: NVIDIA
        models:
          - id: "nvidia/nemotron-3-ultra-550b-a55b"
            name: "Nemotron 3 Ultra"
- id: llm-qwen
  name: dsh-llm-qwen
  config:
    baseURL: http://127.0.0.1:3000
- id: subagent-model-selection-settings
  name: "@deepseek-ai/dsh-tool-subagent/model-selection-settings"
  config:
    enabled: true
    allowedModels:
      - provider: sber
        model: GigaChat-3-Ultra
`;
  const catalog = parseDesktopDshCatalog(desktopYaml);
  expect(catalog.subagentEnabled).toBe(true);
  expect(catalog.subagentAllowedModels).toEqual([{ provider: "sber", model: "GigaChat-3-Ultra" }]);
  expect(catalog.models).toEqual([
    { provider: "sber", providerName: "Sber GigaChat", model: "GigaChat-3-Ultra", label: "GigaChat 3 Ultra" },
    { provider: "nvidia", providerName: "NVIDIA", model: "nvidia/nemotron-3-ultra-550b-a55b", label: "Nemotron 3 Ultra" },
  ]);

  const overlay = buildDshOverlayPatch({
    desktopPatchRaw: desktopYaml,
    hasAccountGrant: true,
    prefs: { subagentModelSelection: true, subagentAllowedModels: [{ provider: "nvidia", model: "nvidia/nemotron-3-ultra-550b-a55b" }] },
  })!;
  expect(overlay).toContain("llm-pi-ai");
  expect(overlay).toContain("deepseek-account");
  expect(overlay).toContain("modelSelection: true");
  expect(overlay).not.toContain("ui-settings-account");
  expect(overlay).not.toContain("dsh-llm-qwen");
});

it("caches DSH configOptions, forks locked chats natively and via fallback, and updates subagents", async () => {
  const cache = join(home, "storages", "session_projcache", "sessions");
  const sessions = join(home, "sessions", "desktop-workspace", "locked-chat");
  await Promise.all([mkdir(cache, { recursive: true }), mkdir(join(home, "storages"), { recursive: true }), mkdir(sessions, { recursive: true })]);
  await Promise.all([
    writeFile(join(home, "storages", "workspace.json"), JSON.stringify({ tables: { workspaces: {
      project: { path: home, title: "Project", updatedAt: "2026-01-01T00:00:00.000Z", sessionIds: ["locked-chat"] },
    } } })),
    writeFile(join(cache, "locked-chat.json"), JSON.stringify({
      record: { rows: { title: { val: "Locked" }, workingDirectory: { val: home }, sessionListMetadata: { val: { lastPromptAt: 5000, blank: false } } } },
    })),
    writeFile(join(sessions, "session.v4.jsonl.zstd"), frame(
      { type: "session", version: 4, id: "locked-chat", cwd: home },
      user("Prior question"),
      { type: "assistant/message", data: { message: { content: [text("Prior answer")] } } },
    )),
  ]);

  let failCloneResume = false;
  const hub = {
    request: vi.fn(async () => ({ sessionId: "fallback-1", configOptions: [{ id: "model", options: [] }] })),
    resumeSession: vi.fn(async (id: string) => {
      if (id === "locked-chat") throw new Error("Session is locked by another process");
      if (failCloneResume) throw new Error("Clone rejected");
      return { configOptions: [{ id: "model", currentValue: "m1", options: [{ value: "m1", name: "M1" }] }] };
    }),
    isSessionActive: vi.fn(() => false),
    setSessionAutoApprove: vi.fn(),
    isSessionAutoApprove: vi.fn(() => false),
  };

  const dsh = new DshChats(hub, home, { deckHome: home, syntheticOptions: true });
  const locked = await dsh.open("locked-chat");
  expect(locked).toMatchObject({ readOnly: true, canFork: true });

  const nativeFork = await dsh.fork("locked-chat");
  expect(nativeFork.forkedFrom).toBe("locked-chat");
  expect(nativeFork.sessionId).not.toBe("locked-chat");
  expect(nativeFork.configOptions?.some((o: any) => o.id === "permission_mode")).toBe(true);
  expect(nativeFork.messages.map(m => m.text)).toEqual(["Prior question", "Prior answer"]);

  failCloneResume = true;
  const fallbackFork = await dsh.fork("locked-chat");
  expect(fallbackFork.sessionId).toBe("fallback-1");
  expect(dsh.consumePromptPrefix("fallback-1")).toContain("Prior question");

  const updatedSub = await dsh.updateSubagentSettings({ enabled: true, allowedModels: [{ provider: "sber", model: "GigaChat-3-Ultra" }] });
  expect(updatedSub.enabled).toBe(true);
  expect(updatedSub.allowedModels).toEqual([{ provider: "sber", model: "GigaChat-3-Ultra" }]);
});

it("persists DSH phone copies across provider instances, uses active fast-path, retries after stopping Web UI, and sets canTakeover", async () => {
  const cache = join(home, "storages", "session_projcache", "sessions");
  const sessions = join(home, "sessions", "desktop-workspace", "orig-chat");
  await Promise.all([mkdir(cache, { recursive: true }), mkdir(join(home, "storages"), { recursive: true }), mkdir(sessions, { recursive: true })]);
  await Promise.all([
    writeFile(join(home, "storages", "workspace.json"), JSON.stringify({ tables: { workspaces: {
      project: { path: home, title: "Project", updatedAt: "2026-01-01T00:00:00.000Z", sessionIds: ["orig-chat"] },
    } } })),
    writeFile(join(cache, "orig-chat.json"), JSON.stringify({
      record: { rows: { title: { val: "Orig" }, workingDirectory: { val: home }, sessionListMetadata: { val: { lastPromptAt: 5000, blank: false } } } },
    })),
    writeFile(join(sessions, "session.v4.jsonl.zstd"), frame(
      { type: "session", version: 4, id: "orig-chat", cwd: home },
      user("Hello desktop"),
    )),
  ]);

  let webLocked = true;
  let activeSet = new Set<string>();
  const stopWebUi = vi.fn(async () => { webLocked = false; });
  const hub = {
    request: vi.fn(async () => ({ sessionId: "created-phone" })),
    resumeSession: vi.fn(async (id: string) => {
      if (id === "orig-chat" && webLocked) throw new Error("Session is locked by web");
      activeSet.add(id);
      return { configOptions: [{ id: "model", currentValue: '["deepseek-account","deepseek-flash"]', options: [{ value: '["deepseek-account","deepseek-flash"]', name: "Flash" }] }] };
    }),
    isSessionActive: vi.fn((id: string) => activeSet.has(id)),
    setSessionPermissionMode: vi.fn(),
    setDefaultPermissionMode: vi.fn(),
    getSessionPermissionMode: vi.fn(() => "ask_major" as const),
  };

  // First provider opens after auto-stopping Web UI
  const dsh1 = new DshChats(hub, home, { deckHome: home, syntheticOptions: true, stopWebUi });
  const unlocked = await dsh1.open("orig-chat");
  expect(stopWebUi).toHaveBeenCalledTimes(1);
  expect(unlocked.readOnly).toBeUndefined();

  // Active fast-path avoids another resumeSession RPC
  const fast = await dsh1.open("orig-chat");
  expect(fast.readOnly).toBeUndefined();
  expect(hub.resumeSession).toHaveBeenCalledTimes(2);

  // Fork and verify a brand-new DshChats instance lists and opens the fork persistently
  const forked = await dsh1.fork("orig-chat");
  const dsh2 = new DshChats(hub, home, { deckHome: home, syntheticOptions: true });
  const listed = await dsh2.list();
  expect(listed.some(c => c.id === forked.sessionId)).toBe(true);
  activeSet.clear();
  const reopenedFork = await dsh2.open(forked.sessionId);
  expect(reopenedFork.sessionId).toBe(forked.sessionId);

  // Locked chat without unlockable WebUI sets both canTakeover and canFork
  const lockedHub = {
    request: vi.fn(async () => ({ sessionId: "x" })),
    resumeSession: vi.fn(async () => { throw new Error("Session locked by desktop"); }),
    isSessionActive: vi.fn(() => false),
  };
  const dshLocked = new DshChats(lockedHub, home, { deckHome: home, syntheticOptions: true });
  const ro = await dshLocked.open("orig-chat");
  expect(ro).toMatchObject({ readOnly: true, canTakeover: true, canFork: true });
});

it("exposes Codex model/list options, changes config, stages localImage attachments, and bridges approvals", async () => {
  const updates = vi.fn();
  const perms: string[] = [];
  const codex = new CodexChats({
    command: codexFixture,
    cwd: home,
    deckHome: home,
    onPermissionRequest: (frameLine, _sid, title) => {
      perms.push(title);
      const parsed = JSON.parse(frameLine);
      codex.answerPermission(parsed.id, { outcome: { outcome: "selected", optionId: "allow_once" } });
    },
  }, updates);
  try {
    await codex.initialize();
    const opts = await codex.options();
    expect(opts.configOptions?.map((o: any) => o.id)).toEqual(["model", "reasoning_effort", "permission_mode", "mode", "subagent_mode"]);

    const created = await codex.new({ cwd: home });
    const updated = await codex.setConfigOption(created.sessionId, "model", "gpt-6.2-astra");
    expect((updated.configOptions.find((o: any) => o.id === "model") as any).currentValue).toBe("gpt-6.2-astra");
    await codex.setConfigOption(created.sessionId, "permission_mode", "ask");

    const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    expect(await codex.prompt(created.sessionId, [
      { type: "text", text: "ask-perm" },
      { type: "image", data: pngBase64, mimeType: "image/png" },
    ])).toEqual({ stopReason: "end_turn" });
    expect(perms).toEqual(["Codex: ls -la"]);
    expect(updates.mock.calls.some(([, u]) => (u as any).content?.text === "accept")).toBe(true);
  } finally {
    await codex.stop();
  }
});

it("lists, opens and streams Claude Code JSONL sessions with attachments and subagent flags", async () => {
  const projDir = join(home, "projects", "-tmp-demo");
  await mkdir(projDir, { recursive: true });
  await writeFile(join(projDir, "sess-1.jsonl"), [
    JSON.stringify({ type: "custom-title", customTitle: "Claude Fix", sessionId: "sess-1" }),
    JSON.stringify({ type: "user", cwd: home, uuid: "u1", timestamp: "2026-12-10T10:00:00Z", message: { role: "user", content: "Inspect bug" } }),
    JSON.stringify({ type: "assistant", uuid: "a1", timestamp: "2026-12-10T10:00:05Z", message: {
      model: "claude-opus-4-6",
      content: [
        { type: "thinking", thinking: "Checking file" },
        { type: "tool_use", id: "tu-1", name: "Read", input: { path: "app.ts" } },
      ],
    } }),
    JSON.stringify({ type: "user", cwd: home, uuid: "u2", message: { role: "user", content: [
      { type: "tool_result", tool_use_id: "tu-1", content: "const x = 1;" },
    ] } }),
    JSON.stringify({ type: "assistant", uuid: "a2", message: { model: "claude-opus-4-6", content: [{ type: "text", text: "Fixed it." }] } }),
    JSON.stringify({ type: "assistant", isSidechain: true, message: { content: [{ type: "text", text: "Subagent secret" }] } }),
  ].join("\n") + "\n");

  const parsed = parseClaudeLines((await readFile(join(projDir, "sess-1.jsonl"), "utf8")).split("\n"));
  expect(parsed.title).toBe("Claude Fix");
  expect(parsed.messages).toHaveLength(3);
  expect(parsed.messages[1].tools?.[0]).toMatchObject({ name: "Read", status: "completed", output: "const x = 1;" });

  const fakeClaude = join(home, "fake-claude.mjs");
  await writeFile(fakeClaude, `#!${process.execPath}
import fs from "node:fs";
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
let inputText = "";
rl.on("line", line => { inputText += (inputText ? "\\n" : "") + line; });
rl.on("close", () => {
  fs.writeFileSync(${JSON.stringify(join(home, "claude-args.json"))}, JSON.stringify({ argv: process.argv.slice(2), line: inputText }));
  console.log(JSON.stringify({ type: "stream_event", event: { type: "message_start", message: { id: "m1" } } }));
  console.log(JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Hi " } } }));
  console.log(JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "from Claude" } } }));
  console.log(JSON.stringify({ type: "result", is_error: false }));
  process.exit(0);
});
`, { mode: 0o700 });

  const updates = vi.fn();
  const claude = new ClaudeChats({ command: fakeClaude, claudeHome: home, deckHome: home, includeTempWorkspaces: true }, updates);
  const list = await claude.list();
  expect(list).toMatchObject([{ id: "sess-1", title: "Claude Fix", source: "claude", model: "claude-opus-4-6" }]);
  const opened = await claude.open("sess-1");
  expect(opened.messages).toHaveLength(3);

  await claude.setConfigOption("sess-1", "subagent_mode", "restrict");
  const res = await claude.prompt("sess-1", [
    { type: "text", text: "Check file" },
    { type: "resource", resource: { uri: "file:///notes.txt", name: "notes.txt", mimeType: "text/plain", text: "hello" } },
  ]);
  expect(res).toEqual({ stopReason: "end_turn" });
  expect(updates.mock.calls.map(([, u]) => (u as any).content?.text).join("")).toBe("Hi from Claude");
  const invoked = JSON.parse(await readFile(join(home, "claude-args.json"), "utf8"));
  expect(invoked.argv).toContain("--disallowedTools");
  expect(invoked.argv).toContain("Task");
  expect(invoked.argv).toContain("--resume");

  const staged = await stageAttachments(home, [{ type: "resource", resource: { uri: "file:///a.bin", name: "a.bin", mimeType: "application/pdf", blob: Buffer.from("PDF").toString("base64") } }], "acp-image");
  expect(staged.stagedPaths).toHaveLength(1);
});

it("preserves DSH model selection when session/resume omits models and supports 5 permission modes across chats", async () => {
  const cache = join(home, "storages", "session_projcache", "sessions");
  const sessions = join(home, "sessions", "desktop-workspace", "empty-resume");
  await Promise.all([
    mkdir(cache, { recursive: true }),
    mkdir(join(home, "storages"), { recursive: true }),
    mkdir(join(home, "profiles", "desktop"), { recursive: true }),
    mkdir(sessions, { recursive: true }),
  ]);
  await Promise.all([
    writeFile(join(home, "storages", "workspace.json"), JSON.stringify({ tables: { workspaces: {
      project: { path: home, title: "Project", updatedAt: "2026-01-01T00:00:00.000Z", sessionIds: ["empty-resume"] },
    } } })),
    writeFile(join(cache, "empty-resume.json"), JSON.stringify({
      record: { rows: {
        title: { val: "Empty Resume" },
        workingDirectory: { val: home },
        sessionListMetadata: { val: { lastPromptAt: 5000, blank: false } },
        modelSelection: { val: { lastUsed: { model: "GigaChat-3-Ultra" } } },
      } },
    })),
    writeFile(join(home, "profiles", "desktop", "cordis.patch.yml"), `- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    providers:
      sber:
        displayName: Sber GigaChat
        models:
          - id: GigaChat-3-Ultra
            name: GigaChat 3 Ultra
`),
    writeFile(join(sessions, "session.v4.jsonl.zstd"), frame(
      { type: "session", version: 4, id: "empty-resume", cwd: home },
      user("Hello"),
      { type: "assistant/message", data: { message: { content: [text("World")] } } },
    )),
  ]);

  const setPermMock = vi.fn();
  const dshHub = {
    request: vi.fn(async () => ({ sessionId: "probe-1" })),
    resumeSession: vi.fn(async () => ({})),
    isSessionActive: vi.fn(() => false),
    setSessionPermissionMode: setPermMock,
    setDefaultPermissionMode: vi.fn(),
    getSessionPermissionMode: vi.fn(() => "ask_major" as const),
  };

  const dsh = new DshChats(dshHub, home, { deckHome: home, syntheticOptions: true });
  const opened = await dsh.open("empty-resume");
  const modelOpt = (opened.configOptions as any[])?.find(o => o.id === "model");
  expect(modelOpt).toBeTruthy();
  expect(modelOpt.currentValue).toBe('["sber","GigaChat-3-Ultra"]');
  const permOpt = (opened.configOptions as any[])?.find(o => o.id === "permission_mode");
  expect(permOpt.options.map((o: any) => o.value)).toEqual(["plan", "ask_all", "ask_major", "project", "full"]);

  const afterPerm = await dsh.setSyntheticOption("empty-resume", "permission_mode", "project");
  expect(setPermMock).toHaveBeenCalledWith("empty-resume", "project");
  expect((afterPerm?.configOptions as any[])?.some(o => o.id === "model")).toBe(true);
});

it("maps OpenCode ACP sessions, history, models, permission mode, branch and fork", async () => {
  const cwd = "/workspace/project";
  const updates: AcpSessionUpdateParams[] = [
    { sessionId: "oc1", update: { sessionUpdate: "user_message_chunk", content: text("Привет") } },
    { sessionId: "oc1", update: { sessionUpdate: "agent_thought_chunk", content: text("Думаю") } },
    { sessionId: "oc1", update: { sessionUpdate: "agent_message_chunk", content: text("Готово") } },
  ];
  const configOptions = [
    { id: "model", name: "Model", category: "model", type: "select", currentValue: "opencode/deepseek", options: [{ value: "opencode/deepseek", name: "DeepSeek" }] },
    { id: "effort", name: "Effort", category: "thought_level", type: "select", currentValue: "default", options: [{ value: "default", name: "Default" }] },
    { id: "mode", name: "Session Mode", category: "mode", type: "select", currentValue: "build", options: [{ value: "build", name: "Build" }, { value: "plan", name: "Plan" }] },
  ];
  const ocHub = {
    request: vi.fn(async (method: string, params: any = {}) => {
      if (method === "session/list") return { sessions: [
        { sessionId: "oc1", cwd, title: "OpenCode chat", updatedAt: "2026-12-16T10:00:00Z" },
        { sessionId: "oc-temp", cwd: join(tmpdir(), "agentdeck-temp"), title: "temp", updatedAt: "2026-12-16T11:00:00Z" },
      ] };
      if (method === "session/new") return { sessionId: "oc-new", configOptions };
      if (method === "session/fork") return { sessionId: "oc-fork", configOptions };
      if (method === "session/set_config_option") return { configOptions: configOptions.map(o => o.id === "mode" ? { ...o, currentValue: params.value } : o) };
      return {};
    }),
    loadSession: vi.fn(async (id: string) => ({ result: { configOptions }, updates: id === "oc-fork" ? [] : updates })),
    setSessionPermissionMode: vi.fn(),
    setDefaultPermissionMode: vi.fn(),
    getSessionPermissionMode: vi.fn(() => "ask_major" as const),
  };
  const oc = new OpencodeChats(ocHub as any, { deckHome: home, syntheticOptions: true });
  expect(await oc.list()).toMatchObject([{ id: "oc1", cwd, title: "OpenCode chat", source: "opencode", agentId: "opencode" }]);
  const opened = await oc.open("oc1");
  expect(ocHub.loadSession).toHaveBeenCalledWith("oc1", cwd);
  expect(opened).toMatchObject({
    sessionId: "oc1", title: "OpenCode chat", permissionMode: "ask_major",
    messages: [{ role: "user", text: "Привет" }, { role: "assistant", text: "Готово", thinking: "Думаю" }],
  });
  expect((opened.configOptions as any[]).find(o => o.id === "permission_mode")?.options.map((o: any) => o.value))
    .toEqual(["plan", "ask_all", "ask_major", "project", "full"]);
  expect((opened.configOptions as any[]).find(o => o.id === "mode")?.currentValue).toBe("build");

  const afterPerm = await oc.setSyntheticOption("oc1", "permission_mode", "plan");
  expect(ocHub.request).toHaveBeenCalledWith("session/set_config_option", { sessionId: "oc1", configId: "mode", value: "plan" });
  expect((afterPerm?.configOptions as any[]).find(o => o.id === "permission_mode")?.currentValue).toBe("plan");
  expect(oc.promptPrefix("oc1")).toContain("Режим плана");
  expect(ocHub.setSessionPermissionMode).toHaveBeenCalledWith("oc1", "plan");

  const created = await oc.new({ cwd });
  expect(created).toMatchObject({ sessionId: "oc-new", cwd });
  expect((created.configOptions as any[]).find(o => o.id === "permission_mode")).toBeTruthy();
  const branched = await oc.branch({ chatId: "oc1", messageText: "Привет", quote: "Привет" });
  expect(branched).toMatchObject({ sessionId: "oc-new", forkedFrom: "oc1", seedQuote: "Привет" });
  expect(oc.promptPrefix("oc-new")).toContain("Привет");
  const forked = await oc.fork("oc1");
  expect(ocHub.request).toHaveBeenCalledWith("session/fork", { sessionId: "oc1", cwd, mcpServers: [] });
  expect(forked).toMatchObject({ sessionId: "oc-fork", forkedFrom: "oc1" });
  expect(versionFrom("opencode v2.5.1")).toBe("2.5.1");
});

it("only treats DeepSeek Harness desktop processes as lock-holder takeover targets", () => {
  expect(isDeepSeekHarnessProcess("/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness --type=renderer")).toBe(true);
  expect(isDeepSeekHarnessProcess("/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh")).toBe(true);
  expect(isDeepSeekHarnessProcess("/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh --profile acp")).toBe(false);
  expect(isDeepSeekHarnessProcess("node\n/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh\0--profile\0acp")).toBe(false);
  expect(isDeepSeekHarnessProcess("vim /home/user/.dsh/sessions/work/s1/session.lock")).toBe(false);
  expect(isDeepSeekHarnessProcess("/usr/bin/less /tmp/session.lock")).toBe(false);
  expect(isDeepSeekHarnessProcess("code -r /tmp/session.lock")).toBe(false);
});

it("lists Codex chats from the local ~/.codex store, including unindexed rollouts", async () => {
  const codexHome = join(home, "codex-home");
  await mkdir(join(codexHome, "sessions", "2026", "12", "17"), { recursive: true });
  await writeFile(join(codexHome, "session_index.jsonl"), [
    JSON.stringify({ id: "indexed-1", thread_name: "Индексированный чат", updated_at: "2026-12-17T10:00:00Z" }),
    JSON.stringify({ id: "indexed-2", thread_name: "Копия · телефон", updated_at: "2026-12-17T11:00:00Z" }),
  ].join("\n") + "\n");
  const rollout = (id: string, cwd: string, model = "gpt-6.2-sol") => JSON.stringify({
    timestamp: "2026-12-17T12:00:00Z", type: "session_meta",
    payload: { id, session_id: id, cwd, model, timestamp: "2026-12-17T12:00:00Z" },
  }) + "\n" + JSON.stringify({ type: "user_message", message: { text: "Привет" } }) + "\n";
  await writeFile(join(codexHome, "sessions", "2026", "12", "17", "rollout-indexed-1.jsonl"),
    rollout("indexed-1", "/work/one"));
  await writeFile(join(codexHome, "sessions", "2026", "12", "17", "rollout-unindexed.jsonl"),
    rollout("unindexed-1", "/work/two"));
  const codex = new CodexChats({ command: codexFixture, cwd: home }, vi.fn());
  try {
    await codex.initialize();
    const list = await codex.list();
    const byId = new Map(list.map(chat => [chat.id, chat]));
    expect(byId.get("indexed-1")).toMatchObject({ title: "Индексированный чат", cwd: "/work/one" });
    expect(byId.get("unindexed-1")).toMatchObject({ cwd: "/work/two", project: "two", source: "codex" });
    // Phone-created copies stay hidden.
    expect(byId.has("indexed-2")).toBe(false);
  } finally {
    await codex.stop();
  }
});

it("maps MultiTool daily budgets to quota windows and a summary", () => {
  const quota = parseMultiToolQuota({
    budgets: {
      resetAt: "2026-12-19T00:00:00.000Z",
      deepseekModelAllowances: {
        flash4: { limit: 100, used: 0, reserved: 0, scope: "fleet" },
        flash41: { limit: 100, used: 12, reserved: 0, scope: "fleet", available: true },
      },
      deepseekAllowance: { limit: 100, used: 0, scope: "fleet" },
      deepseekTokens: { limit: null, used: 0, scope: "per-host" },
      gigachatChat: { limit: 10000, used: 0, scope: "per-host" },
    },
  });
  expect(quota).toMatchObject({
    exhausted: false,
    planType: "MultiTool",
    resetsAt: "2026-12-19T00:00:00.000Z",
    windows: [
      { id: "flash41", label: "DeepSeek Flash 4.1 · День", usedPercent: 12, windowMinutes: 1440, resetsAt: "2026-12-19T00:00:00.000Z" },
      { id: "flash4", label: "DeepSeek Flash 4 · День", usedPercent: 0, windowMinutes: 1440 },
    ],
  });
  expect(quota?.summary).toContain("DeepSeek Flash 4.1: 88%");
  expect(quota?.summary).toContain("Токены DeepSeek");

  // Legacy gateway without per-model allowances falls back to deepseekAllowance.
  const legacy = parseMultiToolQuota({
    budgets: { resetAt: "2026-12-19T00:00:00.000Z", deepseekAllowance: { limit: 100, used: 65, scope: "fleet" } },
  });
  expect(legacy?.windows).toMatchObject([{ id: "flash4", label: "DeepSeek Flash 4 · День", usedPercent: 65 }]);

  // Reserved units count towards the used percentage.
  const reserved = parseMultiToolQuota({
    budgets: { deepseekModelAllowances: { flash41: { limit: 100, used: 50, reserved: 50 } } },
  });
  expect(reserved).toMatchObject({ exhausted: true, windows: [{ id: "flash41", usedPercent: 100 }] });

  expect(parseMultiToolQuota(undefined)).toBeUndefined();
  expect(parseMultiToolQuota({ budgets: {} })).toBeUndefined();
});
