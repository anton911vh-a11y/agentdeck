import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { Logger } from "@agentdeck/acp-bridge";
import {
  HARNESS_MODEL_CATALOG,
  type AcpInitializeResult,
  type ChatBranchRequest,
  type ChatMessage,
  type ChatNewRequest,
  type ChatOpenResult,
  type ChatSummary,
  type PermissionMode,
  type SubagentSettings,
} from "@agentdeck/protocol";
import { agentDeckHome, loadAgentPrefs, normalizePermissionMode, saveAgentPrefs } from "../config.ts";
import { detached, prepareSpawn, stopChild } from "../util.ts";
import { stageAttachments } from "./attachments.ts";
import {
  asArray, asRecord, asText, formatBranchContext, newestFirst, PERMISSION_MODE_OPTIONS,
  PLAN_MODE_PROMPT_PREFIX, recentHistory, sliceMessagesForBranch,
  type CustomChatBackend, type UpdateCallback,
} from "./types.ts";

interface StoredZcodeSession {
  id: string;
  cwd: string;
  title: string;
  model: string;
  updatedAt: string;
  zcodeSessionId?: string;
  messages: ChatMessage[];
}

interface ActiveZcodeRun {
  child: ChildProcessWithoutNullStreams;
  cancelled: boolean;
}

export interface ZCodeChatsOptions {
  command: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  version?: string;
  deckHome?: string;
  logger?: Logger;
  validateCwd?: (cwd: string) => Promise<unknown>;
  onTurnFinished?: (sessionId: string, stopReason: "end_turn" | "cancelled" | "error") => void;
}

function zcodeNativeMode(mode: PermissionMode): string {
  switch (mode) {
    case "plan": return "plan";
    case "ask_all": return "guarded";
    case "ask_major": return "edit";
    case "project": return "build";
    case "full": return "yolo";
  }
}

function zcodeModelOptions(currentModel: string): unknown[] {
  const catalog = HARNESS_MODEL_CATALOG.zcode;
  const models = catalog?.models ?? ["GLM-5.3-Flash", "GLM-5.4", "GLM-5.3", "GLM-5.1", "GLM-4.7", "GLM-4.6"];
  const all = [...new Set([currentModel, ...models].filter(Boolean))];
  return all.map(model => ({ value: model, name: model }));
}

function extractTextFromZcodeJsonLine(line: string): { text?: string; sessionId?: string; thinking?: string } {
  const trimmed = line.trim();
  if (!trimmed) return {};
  if (!trimmed.startsWith("{")) return { text: line + "\n" };
  try {
    const rec = asRecord(JSON.parse(trimmed));
    const sid = asText(rec.sessionId ?? rec.session_id ?? asRecord(rec.session).id);
    const type = asText(rec.type ?? rec.event);
    if (type === "thinking" || type === "reasoning") {
      return { thinking: asText(rec.text ?? rec.delta ?? rec.content), sessionId: sid };
    }
    if (type === "assistant" || type === "message" || type === "text" || type === "delta" || type === "content_block_delta") {
      const content = asText(rec.text ?? rec.delta ?? asRecord(rec.delta).text ?? rec.content);
      return { text: content, sessionId: sid };
    }
    if (type === "result" || type === "done" || type === "final") {
      const resultText = asText(rec.result ?? rec.text ?? rec.output ?? rec.message);
      return { text: resultText, sessionId: sid };
    }
    const directText = asText(rec.text ?? rec.output);
    return { ...(directText ? { text: directText } : {}), ...(sid ? { sessionId: sid } : {}) };
  } catch {
    return { text: line + "\n" };
  }
}

/**
 * Full chat backend for ZCode CLI (`zcode --prompt ... --resume ... --mode ... --json`).
 * Persists conversation history in `~/.agentdeck/zcode-sessions.json` so chats,
 * titles, model selection, permission modes, attachments and branches work
 * uniformly across Android and Desktop.
 */
export class ZCodeChats implements CustomChatBackend {
  private readonly deckHome: string;
  private readonly file: string;
  private sessions = new Map<string, StoredZcodeSession>();
  private readonly active = new Map<string, ActiveZcodeRun>();
  private readonly pendingBranchPrefix = new Map<string, string>();
  private readonly sessionModes = new Map<string, PermissionMode>();

  constructor(
    private readonly opts: ZCodeChatsOptions,
    private readonly emitUpdate: UpdateCallback,
  ) {
    this.deckHome = opts.deckHome ?? agentDeckHome();
    this.file = join(this.deckHome, "zcode-sessions.json");
    this.load();
  }

  private load(): void {
    try {
      if (!existsSync(this.file)) return;
      const raw = JSON.parse(readFileSync(this.file, "utf8")) as unknown;
      if (!Array.isArray(raw)) return;
      for (const item of raw) {
        const rec = item as Partial<StoredZcodeSession>;
        if (rec && typeof rec.id === "string" && typeof rec.cwd === "string") {
          this.sessions.set(rec.id, {
            id: rec.id,
            cwd: rec.cwd,
            title: typeof rec.title === "string" && rec.title.trim() ? rec.title : "Новый чат ZCode",
            model: typeof rec.model === "string" && rec.model ? rec.model : (HARNESS_MODEL_CATALOG.zcode?.defaultModel ?? "GLM-5.3-Flash"),
            updatedAt: typeof rec.updatedAt === "string" ? rec.updatedAt : new Date().toISOString(),
            ...(typeof rec.zcodeSessionId === "string" ? { zcodeSessionId: rec.zcodeSessionId } : {}),
            messages: Array.isArray(rec.messages) ? rec.messages : [],
          });
        }
      }
    } catch {
      this.sessions.clear();
    }
  }

  private save(): void {
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.tmp.${process.pid}.${Date.now()}`;
    const list = [...this.sessions.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, 150);
    writeFileSync(tmp, JSON.stringify(list, null, 2) + "\n", { mode: 0o600 });
    renameSync(tmp, this.file);
  }

  private defaultPermissionMode(): PermissionMode {
    const prefs = loadAgentPrefs(this.deckHome).zcode;
    if (prefs?.autoApproveAll) return "full";
    return normalizePermissionMode(prefs?.permissionMode, "project");
  }

  private currentPermissionMode(sessionId?: string): PermissionMode {
    return (sessionId && this.sessionModes.get(sessionId)) || this.defaultPermissionMode();
  }

  private configOptions(sessionId?: string, modelOverride?: string): unknown[] {
    const session = sessionId ? this.sessions.get(sessionId) : undefined;
    const model = modelOverride || session?.model || HARNESS_MODEL_CATALOG.zcode?.defaultModel || "GLM-5.3-Flash";
    const mode = this.currentPermissionMode(sessionId);
    return [
      {
        id: "model",
        name: "Модель",
        category: "model",
        type: "select",
        currentValue: model,
        options: zcodeModelOptions(model),
      },
      {
        id: "permission_mode",
        name: "Разрешения",
        category: "permission",
        type: "select",
        currentValue: mode,
        options: PERMISSION_MODE_OPTIONS.map(o => ({ value: o.value, name: o.name, description: o.description })),
      },
    ];
  }

  async initialize(): Promise<AcpInitializeResult> {
    return {
      protocolVersion: 1,
      agentCapabilities: { loadSession: true, promptCapabilities: { image: true } },
      agentInfo: { name: "ZCode", version: this.opts.version ?? "0.18" },
    };
  }

  async stop(): Promise<void> {
    await Promise.allSettled([...this.active.keys()].map(id => this.cancel(id)));
  }

  hasActiveWork(): boolean {
    return this.active.size > 0;
  }

  async list(): Promise<ChatSummary[]> {
    const chats: ChatSummary[] = [...this.sessions.values()].map(session => {
      const lastMsg = [...session.messages].reverse().find(m => m.text.trim());
      return {
        id: session.id,
        title: session.title,
        preview: lastMsg?.text.slice(0, 120),
        cwd: session.cwd,
        updatedAt: session.updatedAt,
        source: "custom",
        agentId: "zcode",
        model: session.model,
        project: basename(session.cwd),
        projectPath: session.cwd,
        main: true,
      };
    });
    return newestFirst(chats);
  }

  async open(chatId: string): Promise<ChatOpenResult> {
    const session = this.sessions.get(chatId);
    if (!session) throw new Error("Чат ZCode не найден");
    const mode = this.currentPermissionMode(chatId);
    return {
      sessionId: session.id,
      title: session.title,
      cwd: session.cwd,
      ...recentHistory(session.messages),
      configOptions: this.configOptions(session.id, session.model),
      permissionMode: mode,
      autoApprove: mode === "full" || undefined,
    };
  }

  async new(req: ChatNewRequest): Promise<ChatOpenResult> {
    if (this.opts.validateCwd) await this.opts.validateCwd(req.cwd);
    const id = `zc_${randomUUID().slice(0, 12)}`;
    const model = req.model?.trim() || HARNESS_MODEL_CATALOG.zcode?.defaultModel || "GLM-5.3-Flash";
    const session: StoredZcodeSession = {
      id,
      cwd: req.cwd,
      title: "Новый чат ZCode",
      model,
      updatedAt: new Date().toISOString(),
      messages: [],
    };
    this.sessions.set(id, session);
    this.save();
    const mode = this.defaultPermissionMode();
    this.sessionModes.set(id, mode);
    return {
      sessionId: id,
      title: session.title,
      cwd: req.cwd,
      messages: [],
      configOptions: this.configOptions(id, model),
      permissionMode: mode,
      autoApprove: mode === "full" || undefined,
    };
  }

  async branch(req: ChatBranchRequest): Promise<ChatOpenResult> {
    const orig = await this.open(req.chatId);
    const sliced = sliceMessagesForBranch(orig.messages, req.messageText);
    const created = await this.new({ cwd: orig.cwd, model: this.sessions.get(req.chatId)?.model });
    const session = this.sessions.get(created.sessionId);
    if (session) {
      session.title = `${orig.title || "Чат ZCode"} · ветка`;
      session.messages = sliced.map(m => ({ ...m }));
      this.save();
    }
    const ctx = formatBranchContext(sliced, orig.title, req.quote);
    if (ctx) this.pendingBranchPrefix.set(created.sessionId, ctx);
    return {
      ...created,
      title: session?.title ?? created.title,
      ...recentHistory(sliced),
      forkedFrom: req.chatId,
      ...(req.quote ? { seedQuote: req.quote } : {}),
      notice: "Создана ветка чата ZCode с контекстом до выбранного фрагмента.",
    };
  }

  async options(): Promise<{ configOptions?: unknown[]; subagentSettings?: SubagentSettings }> {
    return { configOptions: this.configOptions() };
  }

  async setConfigOption(sessionId: string, configId: string, value: string): Promise<{ configOptions: unknown[] }> {
    const session = this.sessions.get(sessionId);
    if (configId === "model" && session && value.trim()) {
      session.model = value.trim();
      session.updatedAt = new Date().toISOString();
      this.save();
    } else if (configId === "permission_mode") {
      this.setPermissionMode(sessionId, normalizePermissionMode(value, "project"), true);
    }
    return { configOptions: this.configOptions(sessionId, session?.model) };
  }

  setAutoApprove(sessionId: string, enabled: boolean): void {
    this.setPermissionMode(sessionId, enabled ? "full" : "ask_all", true);
  }

  setPermissionMode(sessionId: string | undefined, mode: PermissionMode, all = false): void {
    if (sessionId) this.sessionModes.set(sessionId, mode);
    if (all || !sessionId) {
      const prefs = loadAgentPrefs(this.deckHome);
      prefs.zcode = { ...prefs.zcode, permissionMode: mode, autoApproveAll: mode === "full" };
      saveAgentPrefs(prefs, this.deckHome);
    }
  }

  async cancel(sessionId: string): Promise<void> {
    const running = this.active.get(sessionId);
    if (!running) return;
    running.cancelled = true;
    await stopChild(running.child);
  }

  async prompt(sessionId: string, blocks: unknown[]): Promise<{ stopReason: "end_turn" | "cancelled" | "error"; error?: string }> {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error("Чат ZCode не найден");
    const staged = await stageAttachments(this.deckHome, blocks, "claude");
    const textParts: string[] = [];
    const attachPaths: string[] = [...staged.stagedPaths];
    for (const block of asArray(staged.blocks).map(asRecord)) {
      if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
        textParts.push(block.text);
      }
    }
    const rawPrompt = textParts.join("\n").trim();
    if (!rawPrompt && !attachPaths.length) {
      return { stopReason: "error", error: "Пустое сообщение" };
    }

    const mode = this.currentPermissionMode(sessionId);
    const branchCtx = this.pendingBranchPrefix.get(sessionId);
    if (branchCtx) this.pendingBranchPrefix.delete(sessionId);
    const prefix = `${mode === "plan" ? PLAN_MODE_PROMPT_PREFIX : ""}${branchCtx ?? ""}`;
    const fullPrompt = `${prefix}${rawPrompt || "Проанализируй прикреплённые файлы."}`;

    const userMsg: ChatMessage = {
      id: `u_${Date.now()}`,
      role: "user",
      text: rawPrompt || "[Вложение]",
      at: new Date().toISOString(),
    };
    if (session.messages.length === 0 && rawPrompt) {
      session.title = rawPrompt.replace(/\s+/g, " ").slice(0, 80);
    }
    session.messages.push(userMsg);
    session.updatedAt = userMsg.at!;
    this.save();

    const baseArgs = (this.opts.args ?? []).filter(arg => arg !== "--prompt" && arg !== "{prompt}");
    const args: string[] = [...baseArgs];
    if (session.zcodeSessionId) args.push("--resume", session.zcodeSessionId);
    args.push("--cwd", session.cwd, "--mode", zcodeNativeMode(mode), "--json", "--no-color");
    for (const path of attachPaths) args.push("--attach", path);
    args.push("--prompt", fullPrompt);

    const prepared = prepareSpawn(this.opts.command, args);
    const child = spawn(prepared.command, prepared.args, {
      cwd: session.cwd,
      env: { ...process.env, ...this.opts.env },
      detached,
      shell: false,
      stdio: "pipe",
      windowsHide: true,
      windowsVerbatimArguments: prepared.windowsVerbatimArguments,
    });
    const run: ActiveZcodeRun = { child, cancelled: false };
    this.active.set(sessionId, run);

    let assistantText = "";
    let thinkingText = "";
    let stderrText = "";
    let stdoutBuf = "";

    const handleLine = (line: string) => {
      const parsed = extractTextFromZcodeJsonLine(line);
      if (parsed.sessionId && !session.zcodeSessionId) {
        session.zcodeSessionId = parsed.sessionId;
      }
      if (parsed.thinking) {
        thinkingText += parsed.thinking;
        this.emitUpdate(sessionId, {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: parsed.thinking },
        });
      }
      if (parsed.text) {
        assistantText += parsed.text;
        this.emitUpdate(sessionId, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: parsed.text },
        });
      }
    };

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBuf += chunk.toString("utf8");
      const lines = stdoutBuf.split("\n");
      stdoutBuf = lines.pop() ?? "";
      for (const line of lines) handleLine(line);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderrText += chunk.toString("utf8");
    });

    const exitCode = await new Promise<number | null>(resolve => {
      child.once("error", err => {
        stderrText += "\n" + err.message;
        resolve(1);
      });
      child.once("close", code => resolve(code));
    });
    if (stdoutBuf.trim()) handleLine(stdoutBuf);
    this.active.delete(sessionId);

    const stopReason: "end_turn" | "cancelled" | "error" = run.cancelled
      ? "cancelled"
      : exitCode === 0 ? "end_turn" : "error";

    if (assistantText.trim() || thinkingText.trim()) {
      session.messages.push({
        id: `a_${Date.now()}`,
        role: "assistant",
        text: assistantText.trim(),
        ...(thinkingText.trim() ? { thinking: thinkingText.trim() } : {}),
        at: new Date().toISOString(),
      });
      session.updatedAt = new Date().toISOString();
      this.save();
    }

    this.opts.onTurnFinished?.(sessionId, stopReason);
    if (stopReason === "error") {
      const errMsg = stderrText.trim().slice(-500) || `ZCode завершился с кодом ${exitCode ?? "unknown"}`;
      return { stopReason: "error", error: errMsg };
    }
    return { stopReason };
  }
}
