import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createReadStream } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { createInterface } from "node:readline";
import type {
  AcpInitializeResult, ChatBranchRequest, ChatImageAttachment, ChatMessage, ChatNewRequest, ChatOpenResult,
  ChatSummary, ChatToolCall, PermissionMode, SubagentSettings,
} from "@agentdeck/protocol";
import type { Logger } from "@agentdeck/acp-bridge";
import { agentDeckHome, loadAgentPrefs, normalizePermissionMode, saveAgentPrefs } from "../config.ts";
import { detached, prepareSpawn, stopChild } from "../util.ts";
import { stageAttachments, uploadsDir } from "./attachments.ts";
import {
  asArray, asRecord, asText, isoDate, isTemporaryCwd, newestFirst, PERMISSION_MODE_OPTIONS,
  recentHistory, sliceMessagesForBranch, toolText, type CustomChatBackend, type UpdateCallback,
} from "./types.ts";

export type ClaudePermissionMode = PermissionMode;
export type ClaudeSubagentMode = "allow" | "restrict";

interface ClaudeSessionPref {
  cwd?: string;
  model?: string;
  permissionMode: PermissionMode;
  subagentMode: ClaudeSubagentMode;
}

interface ActiveRun {
  child: ChildProcessWithoutNullStreams;
  cancelled: boolean;
}

export interface ClaudeChatsOptions {
  command: string;
  cwd?: string;
  env?: Record<string, string>;
  version?: string;
  claudeHome?: string;
  deckHome?: string;
  includeTempWorkspaces?: boolean;
  logger?: Logger;
  validateCwd?: (cwd: string) => Promise<unknown>;
  onTurnFinished?: (sessionId: string, stopReason: "end_turn" | "cancelled" | "error") => void;
}

interface ParsedClaudeSession {
  cwd?: string;
  title?: string;
  preview?: string;
  model?: string;
  updatedAt?: string;
  hasMainContent: boolean;
  messages: ChatMessage[];
}

const DEFAULT_CLAUDE_MODELS = [
  { id: "", label: "По умолчанию" },
  { id: "claude-opus-4-6", label: "Claude Opus 4.6" },
  { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6" },
  { id: "claude-haiku-4-5", label: "Claude Haiku 4.5" },
];

function extractUserContent(content: unknown): { text: string; images: ChatImageAttachment[] } {
  if (typeof content === "string") return { text: content, images: [] };
  const parts: string[] = [];
  const images: ChatImageAttachment[] = [];
  for (const block of asArray(content).map(asRecord)) {
    if (block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    } else if (block.type === "image") {
      const src = asRecord(block.source);
      const data = asText(src.data ?? block.data);
      if (data) {
        images.push({ data, mimeType: asText(src.media_type ?? block.mimeType) ?? "image/jpeg" });
      } else {
        parts.push("[Изображение]");
      }
    }
  }
  return { text: parts.join("\n").trim(), images };
}

function cleanUserTitle(text: string): string {
  const stripped = text
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return stripped;
}

export function parseClaudeLines(lines: Iterable<string>): ParsedClaudeSession {
  const messages: ChatMessage[] = [];
  const tools = new Map<string, ChatToolCall>();
  let cwd: string | undefined;
  let customTitle: string | undefined;
  let firstPrompt: string | undefined;
  let model: string | undefined;
  let updatedAt: string | undefined;
  let hasMainContent = false;
  let index = 0;

  for (const rawLine of lines) {
    if (!rawLine.trim()) continue;
    let rec: Record<string, unknown>;
    try {
      rec = asRecord(JSON.parse(rawLine));
    } catch {
      continue;
    }
    const idx = index++;
    const ts = isoDate(rec.timestamp);
    if (ts) updatedAt = ts;
    if (!cwd) {
      const recCwd = asText(rec.cwd);
      if (recCwd) cwd = recCwd;
    }

    const type = asText(rec.type);
    if (type === "custom-title") {
      customTitle = asText(rec.customTitle)?.trim() || customTitle;
      continue;
    }
    if (rec.isSidechain === true) continue;

    if (type === "user") {
      if (rec.isMeta === true) continue;
      hasMainContent = true;
      const msg = asRecord(rec.message);
      const content = msg.content;
      if (Array.isArray(content)) {
        for (const block of content.map(asRecord)) {
          if (block.type === "tool_result") {
            const toolId = asText(block.tool_use_id);
            const tool = toolId ? tools.get(toolId) : undefined;
            if (tool) {
              const outText = typeof block.content === "string"
                ? block.content
                : asArray(block.content).map(asRecord).map(b => asText(b.text) ?? "").filter(Boolean).join("\n");
              tool.output = toolText(outText) ?? tool.output;
              tool.status = block.is_error === true ? "failed" : "completed";
            }
          }
        }
      }
      const { text, images } = extractUserContent(content);
      if (text || images.length) {
        const cleaned = cleanUserTitle(text || "[Изображение]");
        if (!firstPrompt && cleaned) firstPrompt = cleaned;
        messages.push({ id: asText(rec.uuid) ?? `cl-u-${idx}`, role: "user", text, ...(images.length ? { images } : {}), at: ts });
      }
      continue;
    }

    if (type === "assistant") {
      hasMainContent = true;
      const msg = asRecord(rec.message);
      const recModel = asText(msg.model);
      if (recModel && !recModel.startsWith("<")) model = recModel;
      const blocks = asArray(msg.content).map(asRecord);
      const textParts: string[] = [];
      const thinkingParts: string[] = [];
      const calls: ChatToolCall[] = [];
      for (const block of blocks) {
        if (block.type === "text" && typeof block.text === "string" && block.text) {
          textParts.push(block.text);
        } else if (block.type === "thinking" && typeof block.thinking === "string" && block.thinking) {
          thinkingParts.push(block.thinking);
        } else if (block.type === "tool_use") {
          const id = asText(block.id);
          if (!id || tools.has(id)) continue;
          const name = asText(block.name) ?? "Tool";
          const input = toolText(block.input);
          const tool: ChatToolCall = { id, name, title: name, input, status: "running" };
          tools.set(id, tool);
          calls.push(tool);
        }
      }
      const text = textParts.join("\n");
      const thinking = thinkingParts.join("\n") || undefined;
      if (text || thinking || calls.length) {
        messages.push({
          id: asText(rec.uuid) ?? `cl-a-${idx}`,
          role: "assistant",
          text,
          thinking,
          tools: calls.length ? calls : undefined,
          at: ts,
        });
      }
    }
  }

  return {
    cwd,
    title: customTitle || firstPrompt?.slice(0, 120),
    preview: firstPrompt?.slice(0, 240),
    model,
    updatedAt,
    hasMainContent,
    messages,
  };
}

export class ClaudeChats implements CustomChatBackend {
  private readonly claudeHome: string;
  private readonly deckHome: string;
  private readonly freshSessions = new Set<string>();
  private readonly sessionPrefs = new Map<string, ClaudeSessionPref>();
  private readonly activeRuns = new Map<string, ActiveRun>();
  private readonly observedModels = new Set<string>();
  private readonly forkParents = new Map<string, string>();

  constructor(
    private readonly opts: ClaudeChatsOptions,
    private readonly update: UpdateCallback,
  ) {
    this.claudeHome = opts.claudeHome || process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
    this.deckHome = opts.deckHome || agentDeckHome();
  }

  private savedDefaults(): Omit<ClaudeSessionPref, "cwd"> {
    const prefs = loadAgentPrefs(this.deckHome).claude;
    return {
      model: prefs?.defaultModel,
      permissionMode: normalizePermissionMode(prefs?.permissionMode, "full"),
      subagentMode: prefs?.subagentMode ?? "allow",
    };
  }

  private ensurePref(sessionId: string, overrides: Partial<ClaudeSessionPref> = {}): ClaudeSessionPref {
    const existing = this.sessionPrefs.get(sessionId);
    if (existing) {
      Object.assign(existing, Object.fromEntries(Object.entries(overrides).filter(([, v]) => v !== undefined)));
      return existing;
    }
    const defaults = this.savedDefaults();
    const created: ClaudeSessionPref = {
      cwd: overrides.cwd,
      model: overrides.model ?? defaults.model ?? "",
      permissionMode: overrides.permissionMode ?? defaults.permissionMode,
      subagentMode: overrides.subagentMode ?? defaults.subagentMode,
    };
    this.sessionPrefs.set(sessionId, created);
    return created;
  }

  optionsFor(sessionId?: string): Record<string, unknown>[] {
    const defaults = this.savedDefaults();
    const pref = sessionId ? this.ensurePref(sessionId) : {
      model: defaults.model ?? "",
      permissionMode: defaults.permissionMode,
      subagentMode: defaults.subagentMode,
    };
    const modelMap = new Map<string, string>();
    for (const m of DEFAULT_CLAUDE_MODELS) modelMap.set(m.id, m.label);
    for (const id of this.observedModels) {
      if (id && !modelMap.has(id)) modelMap.set(id, id);
    }
    if (pref.model && !modelMap.has(pref.model)) modelMap.set(pref.model, pref.model);

    return [
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: pref.model ?? "",
        options: [...modelMap.entries()].map(([value, name]) => ({ value, name })),
      },
      {
        id: "permission_mode",
        name: "Разрешения",
        category: "permission",
        type: "select",
        currentValue: pref.permissionMode,
        options: PERMISSION_MODE_OPTIONS.map(o => ({ value: o.value, name: o.name, description: o.description })),
      },
      {
        id: "subagent_mode",
        name: "Субагенты",
        category: "subagents",
        type: "select",
        currentValue: pref.subagentMode,
        options: [
          { value: "allow", name: "Разрешены" },
          { value: "restrict", name: "Отключены" },
        ],
      },
    ];
  }

  async initialize(): Promise<AcpInitializeResult> {
    return {
      protocolVersion: 1,
      agentInfo: { name: "Claude Code", version: this.opts.version ?? "1.0.0" },
      agentCapabilities: { loadSession: false, promptCapabilities: { image: true }, mcpCapabilities: {} },
      authMethods: [],
    };
  }

  async stop(): Promise<void> {
    await Promise.all([...this.activeRuns.keys()].map(id => this.cancel(id)));
  }

  async options(): Promise<{ configOptions?: unknown[]; subagentSettings?: SubagentSettings }> {
    return { configOptions: this.optionsFor() };
  }

  async setConfigOption(sessionId: string, configId: string, value: string): Promise<{ configOptions: unknown[] }> {
    const pref = this.ensurePref(sessionId);
    const saved = loadAgentPrefs(this.deckHome);
    if (configId === "model") {
      pref.model = value;
      saved.claude = { ...saved.claude, defaultModel: value || undefined };
      saveAgentPrefs(saved, this.deckHome);
    } else if (configId === "permission_mode") {
      const normalized = normalizePermissionMode(value);
      this.setPermissionMode(sessionId, normalized, true);
    } else if (configId === "subagent_mode" && (value === "allow" || value === "restrict")) {
      pref.subagentMode = value;
      saved.claude = { ...saved.claude, subagentMode: value };
      saveAgentPrefs(saved, this.deckHome);
    }
    return { configOptions: this.optionsFor(sessionId) };
  }

  setPermissionMode(sessionId: string | undefined, mode: PermissionMode, all = true): void {
    if (sessionId) this.ensurePref(sessionId).permissionMode = mode;
    if (all || !sessionId) {
      const saved = loadAgentPrefs(this.deckHome);
      saved.claude = { ...saved.claude, permissionMode: mode };
      saveAgentPrefs(saved, this.deckHome);
    }
  }

  setAutoApprove(sessionId: string, enabled: boolean): void {
    this.setPermissionMode(sessionId, enabled ? "full" : "ask_all", true);
  }

  private async scanSessionFiles(): Promise<Array<{ sessionId: string; filePath: string; mtimeMs: number }>> {
    const root = join(this.claudeHome, "projects");
    const dirs = await readdir(root, { withFileTypes: true }).catch(() => []);
    const files: Array<{ sessionId: string; filePath: string; mtimeMs: number }> = [];
    for (const dir of dirs) {
      if (!dir.isDirectory()) continue;
      const dirPath = join(root, dir.name);
      const entries = await readdir(dirPath, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith(".jsonl") || entry.name.startsWith("agent-")) continue;
        const filePath = join(dirPath, entry.name);
        const st = await stat(filePath).catch(() => undefined);
        if (!st || st.size === 0) continue;
        files.push({ sessionId: entry.name.slice(0, -".jsonl".length), filePath, mtimeMs: st.mtimeMs });
      }
    }
    files.sort((a, b) => b.mtimeMs - a.mtimeMs);
    return files;
  }

  private async readSessionMetadata(filePath: string, mtimeMs: number): Promise<ParsedClaudeSession> {
    const lines: string[] = [];
    const rl = createInterface({ input: createReadStream(filePath, { encoding: "utf8" }), crlfDelay: Infinity });
    for await (const line of rl) {
      if (line.trim()) lines.push(line);
    }
    const parsed = parseClaudeLines(lines);
    if (!parsed.updatedAt) parsed.updatedAt = isoDate(mtimeMs);
    return parsed;
  }

  async list(): Promise<ChatSummary[]> {
    const files = await this.scanSessionFiles();
    const chats: ChatSummary[] = [];
    for (const file of files.slice(0, 120)) {
      try {
        const parsed = await this.readSessionMetadata(file.filePath, file.mtimeMs);
        if (!parsed.hasMainContent || !parsed.cwd || (!this.opts.includeTempWorkspaces && isTemporaryCwd(parsed.cwd))) continue;
        if (!parsed.title && !parsed.preview) continue;
        if (parsed.model) this.observedModels.add(parsed.model);
        chats.push({
          id: file.sessionId,
          title: parsed.title || "Untitled chat",
          preview: parsed.preview,
          cwd: parsed.cwd,
          updatedAt: parsed.updatedAt,
          source: "claude",
          agentId: "claude",
          model: parsed.model,
          project: basename(parsed.cwd),
          projectPath: parsed.cwd,
          main: true,
        });
      } catch {
        // Ignore unreadable or partially written files.
      }
    }
    return newestFirst(chats);
  }

  async open(sessionId: string): Promise<ChatOpenResult> {
    if (!sessionId || /[/\\\0]/.test(sessionId) || sessionId === "." || sessionId === "..") {
      throw new Error("Invalid Claude session ID");
    }
    if (this.freshSessions.has(sessionId)) {
      const pref = this.ensurePref(sessionId);
      if (!pref.cwd) throw new Error("Claude session workspace is unknown");
      return {
        sessionId,
        cwd: pref.cwd,
        title: "Новый чат",
        messages: [],
        configOptions: this.optionsFor(sessionId),
        permissionMode: pref.permissionMode,
        autoApprove: pref.permissionMode === "full" || undefined,
      };
    }

    const files = await this.scanSessionFiles();
    const match = files.find(f => f.sessionId === sessionId);
    if (!match) throw new Error("Claude chat was not found");
    const raw = await readFile(match.filePath, "utf8");
    const parsed = parseClaudeLines(raw.split(/\r?\n/));
    if (!parsed.cwd) throw new Error("Claude chat workspace was not found");
    await this.opts.validateCwd?.(parsed.cwd);
    if (parsed.model) this.observedModels.add(parsed.model);
    const pref = this.ensurePref(sessionId, { cwd: parsed.cwd, model: parsed.model });
    return {
      sessionId,
      cwd: parsed.cwd,
      title: parsed.title || "Untitled chat",
      ...recentHistory(parsed.messages),
      configOptions: this.optionsFor(sessionId),
      permissionMode: pref.permissionMode,
      autoApprove: pref.permissionMode === "full" || undefined,
    };
  }

  async branch(req: ChatBranchRequest): Promise<ChatOpenResult> {
    const orig = await this.open(req.chatId);
    const sliced = sliceMessagesForBranch(orig.messages, req.messageText);
    const forkId = randomUUID();
    const origPref = this.ensurePref(req.chatId, { cwd: orig.cwd });
    this.ensurePref(forkId, { ...origPref, cwd: orig.cwd });
    this.forkParents.set(forkId, req.chatId);
    this.freshSessions.delete(forkId);
    return {
      sessionId: forkId,
      cwd: orig.cwd,
      title: `${orig.title || "Чат"} · ветка`,
      ...recentHistory(sliced),
      configOptions: this.optionsFor(forkId),
      permissionMode: origPref.permissionMode,
      autoApprove: origPref.permissionMode === "full" || undefined,
      forkedFrom: req.chatId,
      ...(req.quote ? { seedQuote: req.quote } : {}),
      notice: "Создана ветка чата Claude Code от выбранного фрагмента.",
    };
  }

  async new({ cwd, model }: ChatNewRequest): Promise<{
    sessionId: string; cwd: string; configOptions?: unknown[]; permissionMode?: PermissionMode; autoApprove?: boolean;
  }> {
    await this.opts.validateCwd?.(cwd);
    const sessionId = randomUUID();
    this.freshSessions.add(sessionId);
    const pref = this.ensurePref(sessionId, { cwd, model: model ?? undefined });
    return {
      sessionId,
      cwd,
      configOptions: this.optionsFor(sessionId),
      permissionMode: pref.permissionMode,
      autoApprove: pref.permissionMode === "full" || undefined,
    };
  }

  async prompt(sessionId: string, promptInput: string | unknown[]): Promise<{ stopReason: "end_turn" | "cancelled" | "error" }> {
    if (this.activeRuns.has(sessionId)) throw new Error("Claude is already responding in this chat");
    const pref = this.ensurePref(sessionId);
    const cwd = pref.cwd ?? this.opts.cwd;
    if (!cwd) throw new Error("Open the Claude chat before sending a prompt");
    await this.opts.validateCwd?.(cwd);

    const rawBlocks = typeof promptInput === "string" ? [{ type: "text", text: promptInput }] : promptInput;
    const { blocks, stagedPaths } = await stageAttachments(this.deckHome, rawBlocks, "claude");
    const hasImages = blocks.some(b => asRecord(b).type === "image");

    const forkParent = this.forkParents.get(sessionId);
    const isFresh = this.freshSessions.has(sessionId);
    const args = [
      "-p",
      "--output-format", "stream-json",
      "--verbose",
      "--include-partial-messages",
      ...(forkParent
        ? ["--resume", forkParent, "--fork-session", "--session-id", sessionId]
        : isFresh ? ["--session-id", sessionId] : ["--resume", sessionId]),
    ];
    if (pref.model) args.push("--model", pref.model);
    if (pref.permissionMode === "full") {
      args.push("--permission-mode", "bypassPermissions", "--dangerously-skip-permissions");
    } else if (pref.permissionMode === "project") {
      args.push("--permission-mode", "acceptEdits", "--allowedTools", "Read,Edit,Write,MultiEdit,Glob,Grep,LS,Bash");
    } else if (pref.permissionMode === "ask_major") {
      args.push("--permission-mode", "acceptEdits");
    } else if (pref.permissionMode === "plan") {
      args.push("--permission-mode", "plan");
    } else {
      args.push("--permission-mode", "default");
    }
    if (pref.subagentMode === "restrict") {
      args.push("--disallowedTools", "Task");
    }
    if (stagedPaths.length > 0) {
      args.push("--add-dir", uploadsDir(this.deckHome));
    }
    if (hasImages) {
      args.push("--input-format", "stream-json");
    }

    const prepared = prepareSpawn(this.opts.command, args);
    const child = spawn(prepared.command, prepared.args, {
      cwd,
      env: { ...process.env, ...this.opts.env },
      detached,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      windowsVerbatimArguments: prepared.windowsVerbatimArguments,
    });
    this.freshSessions.delete(sessionId);
    this.forkParents.delete(sessionId);

    const active: ActiveRun = { child, cancelled: false };
    this.activeRuns.set(sessionId, active);

    const streamedText = new Set<string>();
    const streamedThinking = new Set<string>();
    const emittedTools = new Set<string>();
    const blockKinds = new Map<number, { type: string; toolId?: string }>();
    let currentMsgId = "";
    let terminalResult: "end_turn" | "error" | undefined;

    const handleLine = (line: string) => {
      if (!line.trim()) return;
      let ev: Record<string, unknown>;
      try {
        ev = asRecord(JSON.parse(line));
      } catch {
        return;
      }
      const evType = asText(ev.type);
      if (evType === "stream_event") {
        const inner = asRecord(ev.event);
        const innerType = asText(inner.type);
        if (innerType === "message_start") {
          currentMsgId = asText(asRecord(inner.message).id) ?? currentMsgId;
        } else if (innerType === "content_block_start") {
          const index = typeof inner.index === "number" ? inner.index : -1;
          const cb = asRecord(inner.content_block);
          const cbType = asText(cb.type) ?? "";
          if (cbType === "tool_use") {
            const toolId = asText(cb.id) ?? `cl-tool-${index}`;
            const name = asText(cb.name) ?? "Tool";
            blockKinds.set(index, { type: cbType, toolId });
            if (!emittedTools.has(toolId)) {
              emittedTools.add(toolId);
              this.update(sessionId, {
                sessionUpdate: "tool_call",
                toolCallId: toolId,
                title: name,
                kind: "other",
                status: "in_progress",
              });
            }
          } else {
            blockKinds.set(index, { type: cbType });
          }
        } else if (innerType === "content_block_delta") {
          const delta = asRecord(inner.delta);
          const dType = asText(delta.type);
          if (dType === "text_delta" && typeof delta.text === "string" && delta.text) {
            if (currentMsgId) streamedText.add(currentMsgId);
            this.update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: delta.text } });
          } else if (dType === "thinking_delta" && typeof delta.thinking === "string" && delta.thinking) {
            if (currentMsgId) streamedThinking.add(currentMsgId);
            this.update(sessionId, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: delta.thinking } });
          }
        }
        return;
      }

      if (evType === "assistant") {
        const msg = asRecord(ev.message);
        const msgId = asText(msg.id) ?? "";
        for (const block of asArray(msg.content).map(asRecord)) {
          if (block.type === "thinking" && typeof block.thinking === "string" && block.thinking && !(msgId && streamedThinking.has(msgId))) {
            this.update(sessionId, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: block.thinking } });
          } else if (block.type === "text" && typeof block.text === "string" && block.text && !(msgId && streamedText.has(msgId))) {
            this.update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: block.text } });
          } else if (block.type === "tool_use") {
            const toolId = asText(block.id);
            const name = asText(block.name) ?? "Tool";
            if (toolId) {
              const eventType = emittedTools.has(toolId) ? "tool_call_update" : "tool_call";
              emittedTools.add(toolId);
              this.update(sessionId, {
                sessionUpdate: eventType,
                toolCallId: toolId,
                title: name,
                status: "in_progress",
                rawInput: toolText(block.input),
              });
            }
          }
        }
        return;
      }

      if (evType === "user") {
        const msg = asRecord(ev.message);
        for (const block of asArray(msg.content).map(asRecord)) {
          if (block.type === "tool_result") {
            const toolId = asText(block.tool_use_id);
            if (!toolId) continue;
            const outText = typeof block.content === "string"
              ? block.content
              : asArray(block.content).map(asRecord).map(b => asText(b.text) ?? "").filter(Boolean).join("\n");
            this.update(sessionId, {
              sessionUpdate: "tool_call_update",
              toolCallId: toolId,
              status: block.is_error === true ? "failed" : "completed",
              content: outText ? [{ type: "content", content: { type: "text", text: toolText(outText) ?? "" } }] : [],
            });
          }
        }
        return;
      }

      if (evType === "result") {
        terminalResult = ev.is_error === true ? "error" : "end_turn";
        const resultText = asText(ev.result);
        if (ev.is_error === true && resultText) {
          this.update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `\n\nОшибка Claude: ${resultText}` } });
        }
      }
    };

    try {
      const payload = hasImages
        ? JSON.stringify({ type: "user", message: { role: "user", content: blocks } }) + "\n"
        : blocks.map(b => asText(asRecord(b).text) ?? "").filter(Boolean).join("\n\n");
      child.stdin.on("error", () => {});
      child.stdin.end(payload);

      let stderr = "";
      child.stderr.setEncoding("utf8").on("data", chunk => {
        if (stderr.length < 4096) stderr += chunk;
      });

      const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
      rl.on("line", handleLine);
      const rlClosed = once(rl, "close");

      const exitCode = await new Promise<number | null>((resolve, reject) => {
        child.once("error", reject);
        child.once("close", code => resolve(code));
      });
      await rlClosed;

      const stopReason: "end_turn" | "cancelled" | "error" = active.cancelled
        ? "cancelled"
        : terminalResult ?? (exitCode === 0 ? "end_turn" : "error");
      if (stopReason === "error" && !terminalResult && stderr.trim()) {
        this.update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: stderr.trim() } });
      }
      this.opts.onTurnFinished?.(sessionId, stopReason);
      return { stopReason };
    } finally {
      if (this.activeRuns.get(sessionId) === active) this.activeRuns.delete(sessionId);
    }
  }

  async cancel(sessionId: string): Promise<void> {
    const active = this.activeRuns.get(sessionId);
    if (!active) return;
    active.cancelled = true;
    await stopChild(active.child);
  }
}
