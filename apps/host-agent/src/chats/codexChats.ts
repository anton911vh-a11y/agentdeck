import { randomUUID } from "node:crypto";
import { isDangerousCommand, isWithinCwd } from "@agentdeck/acp-bridge";
import type {
  AcpInitializeResult, AcpSessionUpdate, ChatMessage, ChatNewRequest, ChatOpenResult, ChatSummary, ChatToolCall,
  PermissionMode, SubagentSettings,
} from "@agentdeck/protocol";
import { basename } from "node:path";
import { agentDeckHome, loadAgentPrefs, normalizePermissionMode, saveAgentPrefs } from "../config.ts";
import { stageAttachments } from "./attachments.ts";
import { CodexAppServer, type CodexAppServerOptions } from "./codexAppServer.ts";
import {
  asArray, asRecord, asText, isoDate, newestFirst, PERMISSION_MODE_OPTIONS, PLAN_MODE_PROMPT_PREFIX,
  recentHistory, textBlocks, toolText, type CustomChatBackend,
} from "./types.ts";

type Update = AcpSessionUpdate["update"];
type StopReason = "end_turn" | "cancelled" | "error";
type SendUpdate = (sessionId: string, update: Update) => void;

interface PendingTurn {
  turnId?: string;
  cancelled: boolean;
  interrupt?: Promise<void>;
  streamed: Set<string>;
  tools: Set<string>;
  done: Promise<StopReason>;
  finish(reason: StopReason): void;
}

interface CodexModelInfo {
  id: string;
  displayName: string;
  efforts: string[];
  defaultEffort?: string;
  isDefault?: boolean;
}

interface CodexCollabMode {
  name: string;
  mode: string;
}

export type CodexPermissionMode = PermissionMode;
export type CodexSubagentMode = "auto" | "ask" | "off";

interface SessionSettings {
  cwd?: string;
  model?: string;
  effort?: string;
  permissionMode: PermissionMode;
  mode: string;
  subagentMode: CodexSubagentMode;
}

interface PendingApproval {
  sessionId: string;
  method: string;
  params: Record<string, unknown>;
  frameParams: Record<string, unknown>;
  resolve: (decision: "accept" | "acceptForSession" | "decline" | "cancel") => void;
  timer: NodeJS.Timeout;
}

const DEFAULT_THREAD_OPTIONS = { approvalPolicy: "never", sandbox: "danger-full-access" } as const;

function userMessageContent(content: unknown): string {
  const parts: string[] = [];
  for (const block of asArray(content).map(asRecord)) {
    if (block.type === "text" && typeof block.text === "string") parts.push(block.text);
    else if (block.type === "localImage" || block.type === "image") parts.push("[Изображение]");
  }
  return parts.join("") || textBlocks(content);
}

export function codexItemMessage(value: unknown): ChatMessage | undefined {
  const item = asRecord(value);
  const id = asText(item.id);
  if (!id) return;
  const at = isoDate(item.startedAtMs ?? item.completedAtMs);
  switch (item.type) {
    case "userMessage":
      return { id, at, role: "user", text: userMessageContent(item.content) };
    case "agentMessage":
      return { id, at, role: "assistant", text: asText(item.text) ?? "" };
    case "reasoning": {
      const thinking = asText(item.text) || [item.summary, item.content].flatMap(asArray).filter(part => typeof part === "string").join("\n");
      return { id, at, role: "assistant", text: "", thinking };
    }
    case "commandExecution":
    case "fileChange":
    case "mcpToolCall": {
      const status = asText(item.status);
      const tool: ChatToolCall = {
        id, name: item.type, status: status === "inProgress" || status === "pending" ? "running"
          : status === "declined" ? "cancelled" : status,
      };
      if (item.type === "commandExecution") {
        tool.input = toolText(item.command);
        tool.title = asText(item.title) ?? tool.input ?? "Run command";
        tool.output = toolText(item.aggregatedOutput ?? item.output);
      } else if (item.type === "fileChange") {
        tool.title = asText(item.title) ?? "Apply changes";
        tool.input = toolText(asArray(item.changes).map(change => asRecord(change).path).filter(path => typeof path === "string").join("\n"));
        tool.output = toolText(item.output ?? (asArray(item.changes).map(change => asText(asRecord(change).diff) ?? "").join("\n") || undefined));
      } else {
        tool.title = asText(item.title) ?? [item.server, item.tool].filter(part => typeof part === "string").join("/");
        tool.input = toolText(item.arguments);
        tool.output = toolText(item.output ?? item.error ?? (textBlocks(asRecord(item.result).content) || item.result));
      }
      return { id, at, role: "assistant", text: "", tools: [tool] };
    }
  }
}

export class CodexChats implements CustomChatBackend {
  private readonly server: CodexAppServer;
  private readonly sessions = new Set<string>();
  private readonly sessionPrefs = new Map<string, SessionSettings>();
  private readonly turns = new Map<string, PendingTurn>();
  private readonly pendingApprovals = new Map<string, PendingApproval>();
  private readonly deckHome: string;
  private models: CodexModelInfo[] = [];
  private collabModes: CodexCollabMode[] = [];
  private defaultModel?: string;
  private defaultEffort?: string;
  private catalogLoaded = false;

  constructor(
    private readonly opts: Omit<CodexAppServerOptions, "onNotification" | "onDisconnect" | "onServerRequest"> & {
      validateCwd?: (cwd: string) => Promise<unknown>;
      onDisconnect?: (error: Error) => void;
      onPermissionRequest?: (rpcFrame: string, sessionId: string, title: string) => void;
      onPermissionResolved?: (id: string, sessionId: string, outcome: string) => void;
      onTurnFinished?: (sessionId: string, stopReason: StopReason) => void;
      permissionTimeoutMs?: number;
      version?: string;
      deckHome?: string;
    },
    private readonly update: SendUpdate,
  ) {
    this.deckHome = opts.deckHome ?? agentDeckHome();
    this.server = new CodexAppServer({
      ...opts,
      onNotification: (method, params) => this.notification(method, params),
      onServerRequest: (method, params) => this.handleServerRequest(method, params),
      onDisconnect: error => {
        this.sessions.clear();
        for (const turn of this.turns.values()) turn.finish("error");
        this.turns.clear();
        for (const [id, approval] of [...this.pendingApprovals.entries()]) {
          clearTimeout(approval.timer);
          this.pendingApprovals.delete(id);
          approval.resolve("cancel");
          opts.onPermissionResolved?.(id, approval.sessionId, "cancelled");
        }
        opts.onDisconnect?.(error);
      },
    });
  }

  private savedPrefDefaults(): { permissionMode: PermissionMode; subagentMode: CodexSubagentMode; model?: string; effort?: string } {
    const prefs = loadAgentPrefs(this.deckHome).codex;
    return {
      permissionMode: normalizePermissionMode(prefs?.permissionMode, "full"),
      subagentMode: prefs?.subagentMode ?? "auto",
      model: prefs?.defaultModel,
      effort: prefs?.defaultEffort,
    };
  }

  private ensureSessionSettings(sessionId: string, overrides: Partial<SessionSettings> = {}): SessionSettings {
    const existing = this.sessionPrefs.get(sessionId);
    if (existing) {
      Object.assign(existing, Object.fromEntries(Object.entries(overrides).filter(([, v]) => v !== undefined)));
      return existing;
    }
    const saved = this.savedPrefDefaults();
    const created: SessionSettings = {
      cwd: overrides.cwd,
      model: overrides.model ?? saved.model ?? this.defaultModel ?? this.models.find(m => m.isDefault)?.id ?? this.models[0]?.id,
      effort: overrides.effort ?? saved.effort ?? this.defaultEffort,
      permissionMode: overrides.permissionMode ?? saved.permissionMode,
      mode: overrides.mode ?? "default",
      subagentMode: overrides.subagentMode ?? saved.subagentMode,
    };
    this.sessionPrefs.set(sessionId, created);
    return created;
  }

  private async ensureCatalog(): Promise<void> {
    if (this.catalogLoaded) return;
    this.catalogLoaded = true;
    const [modelsRes, modesRes, configRes] = await Promise.all([
      this.server.request("model/list", { limit: 50, includeHidden: false }).catch(() => undefined),
      this.server.request("collaborationMode/list", {}).catch(() => undefined),
      this.server.request("config/read", {}).catch(() => undefined),
    ]);
    const modelData = asArray(asRecord(modelsRes).data).map(asRecord);
    this.models = modelData
      .map((m): CodexModelInfo | undefined => {
        const id = asText(m.id ?? m.model);
        if (!id) return undefined;
        const efforts = asArray(m.supportedReasoningEfforts)
          .map(e => asText(asRecord(e).reasoningEffort))
          .filter((e): e is string => Boolean(e));
        return {
          id,
          displayName: asText(m.displayName) ?? id,
          efforts: efforts.length ? efforts : ["low", "medium", "high"],
          defaultEffort: asText(m.defaultReasoningEffort),
          isDefault: m.isDefault === true,
        };
      })
      .filter((m): m is CodexModelInfo => m !== undefined);

    this.collabModes = asArray(asRecord(modesRes).data)
      .map(asRecord)
      .map(m => {
        const mode = asText(m.mode);
        const name = asText(m.name) ?? mode;
        return mode && name ? { mode, name } : undefined;
      })
      .filter((m): m is CodexCollabMode => m !== undefined);

    const cfg = asRecord(asRecord(configRes).config);
    this.defaultModel = asText(cfg.model) ?? this.defaultModel;
    this.defaultEffort = asText(cfg.model_reasoning_effort) ?? this.defaultEffort;
  }

  optionsFor(sessionId?: string): Record<string, unknown>[] {
    const saved = this.savedPrefDefaults();
    const pref = sessionId ? this.ensureSessionSettings(sessionId) : {
      model: saved.model ?? this.defaultModel ?? this.models.find(m => m.isDefault)?.id ?? this.models[0]?.id,
      effort: saved.effort ?? this.defaultEffort,
      permissionMode: saved.permissionMode,
      mode: "default",
      subagentMode: saved.subagentMode,
    };
    const out: Record<string, unknown>[] = [];
    if (this.models.length > 0) {
      const currentModel = pref.model && this.models.some(m => m.id === pref.model)
        ? pref.model
        : this.models.find(m => m.isDefault)?.id ?? this.models[0].id;
      const modelInfo = this.models.find(m => m.id === currentModel) ?? this.models[0];
      out.push({
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: currentModel,
        options: this.models.map(m => ({ value: m.id, name: m.displayName })),
      });
      const efforts = modelInfo.efforts;
      const effortCurrent = pref.effort && efforts.includes(pref.effort)
        ? pref.effort
        : modelInfo.defaultEffort && efforts.includes(modelInfo.defaultEffort)
          ? modelInfo.defaultEffort
          : efforts[0];
      out.push({
        id: "reasoning_effort",
        name: "Reasoning effort",
        category: "thought_level",
        type: "select",
        currentValue: effortCurrent,
        options: efforts.map(e => ({ value: e, name: e.toUpperCase() })),
      });
    }

    out.push({
      id: "permission_mode",
      name: "Разрешения",
      category: "permission",
      type: "select",
      currentValue: pref.permissionMode,
      options: PERMISSION_MODE_OPTIONS.map(o => ({ value: o.value, name: o.name, description: o.description })),
    });

    const modes = this.collabModes.length ? this.collabModes : [
      { mode: "default", name: "Default" },
      { mode: "plan", name: "Plan" },
    ];
    out.push({
      id: "mode",
      name: "Режим",
      category: "mode",
      type: "select",
      currentValue: pref.mode,
      options: modes.map(m => ({ value: m.mode, name: m.name })),
    });

    out.push({
      id: "subagent_mode",
      name: "Субагенты",
      category: "subagents",
      type: "select",
      currentValue: pref.subagentMode,
      options: [
        { value: "auto", name: "Разрешены (авто)" },
        { value: "ask", name: "Спрашивать разрешение" },
        { value: "off", name: "Отключены" },
      ],
    });
    return out;
  }

  async initialize(): Promise<AcpInitializeResult> {
    await this.server.start();
    await this.ensureCatalog();
    return {
      protocolVersion: 1,
      agentInfo: { name: "Codex", version: this.opts.version ?? "1.0.0" },
      agentCapabilities: { loadSession: false, promptCapabilities: { image: true }, mcpCapabilities: {} },
      authMethods: [],
    };
  }

  stop(): Promise<void> {
    return this.server.stop();
  }

  async options(): Promise<{ configOptions?: unknown[]; subagentSettings?: SubagentSettings }> {
    await this.server.start();
    await this.ensureCatalog();
    return { configOptions: this.optionsFor() };
  }

  async setConfigOption(sessionId: string, configId: string, value: string): Promise<{ configOptions: unknown[] }> {
    await this.ensureCatalog();
    const pref = this.ensureSessionSettings(sessionId);
    const persistPrefs = loadAgentPrefs(this.deckHome);
    switch (configId) {
      case "model":
        pref.model = value;
        const modelInfo = this.models.find(m => m.id === value);
        if (modelInfo && pref.effort && !modelInfo.efforts.includes(pref.effort)) {
          pref.effort = modelInfo.defaultEffort ?? modelInfo.efforts[0];
        }
        persistPrefs.codex = { ...persistPrefs.codex, defaultModel: value, defaultEffort: pref.effort };
        saveAgentPrefs(persistPrefs, this.deckHome);
        break;
      case "reasoning_effort":
        pref.effort = value;
        persistPrefs.codex = { ...persistPrefs.codex, defaultEffort: value };
        saveAgentPrefs(persistPrefs, this.deckHome);
        break;
      case "permission_mode": {
        const normalized = normalizePermissionMode(value);
        await this.setPermissionMode(sessionId, normalized, true);
        break;
      }
      case "mode":
        pref.mode = value;
        if (value === "plan") {
          await this.setPermissionMode(sessionId, "plan", false);
        }
        break;
      case "subagent_mode":
        if (value === "auto" || value === "ask" || value === "off") {
          pref.subagentMode = value;
          persistPrefs.codex = { ...persistPrefs.codex, subagentMode: value };
          saveAgentPrefs(persistPrefs, this.deckHome);
        }
        break;
    }
    return { configOptions: this.optionsFor(sessionId) };
  }

  setPermissionMode(sessionId: string | undefined, mode: PermissionMode, all = true): void {
    if (sessionId) {
      const pref = this.ensureSessionSettings(sessionId);
      pref.permissionMode = mode;
      if (mode === "plan") pref.mode = "plan";
      else if (pref.mode === "plan") pref.mode = "default";
      if (mode === "full") this.flushApprovals(sessionId, "acceptForSession");
    }
    if (all || !sessionId) {
      const persistPrefs = loadAgentPrefs(this.deckHome);
      persistPrefs.codex = { ...persistPrefs.codex, permissionMode: mode };
      saveAgentPrefs(persistPrefs, this.deckHome);
    }
  }

  setAutoApprove(sessionId: string, enabled: boolean): void {
    this.setPermissionMode(sessionId, enabled ? "full" : "ask_all", true);
  }

  private flushApprovals(sessionId: string, decision: "acceptForSession" | "accept" | "decline"): void {
    for (const [id, pending] of [...this.pendingApprovals.entries()]) {
      if (pending.sessionId !== sessionId) continue;
      this.pendingApprovals.delete(id);
      clearTimeout(pending.timer);
      pending.resolve(decision);
      this.opts.onPermissionResolved?.(id, pending.sessionId, decision === "decline" ? "cancelled" : "selected");
    }
  }

  pendingPermissions(sessionId?: string): Array<{ id: string; sessionId: string; params: Record<string, unknown> }> {
    const out: Array<{ id: string; sessionId: string; params: Record<string, unknown> }> = [];
    for (const [id, pending] of this.pendingApprovals.entries()) {
      if (sessionId && pending.sessionId !== sessionId) continue;
      out.push({ id, sessionId: pending.sessionId, params: pending.frameParams });
    }
    return out;
  }

  answerPermission(rpcId: string, response: unknown): boolean {
    const pending = this.pendingApprovals.get(rpcId);
    if (!pending) return false;
    this.pendingApprovals.delete(rpcId);
    clearTimeout(pending.timer);
    const outcome = asRecord(asRecord(response).outcome);
    const kind = asText(outcome.outcome);
    const optionId = asText(outcome.optionId);
    if (kind === "selected" && optionId === "allow_always") {
      this.setAutoApprove(pending.sessionId, true);
      pending.resolve("acceptForSession");
    } else if (kind === "selected" && (optionId === "allow_once" || optionId === "allow")) {
      pending.resolve("accept");
    } else {
      pending.resolve("decline");
    }
    this.opts.onPermissionResolved?.(rpcId, pending.sessionId, kind ?? "resolved");
    return true;
  }

  private async handleServerRequest(method: string, params: Record<string, unknown>): Promise<unknown> {
    const threadId = asText(params.threadId) ?? "";
    const saved = this.savedPrefDefaults();
    const pref = threadId ? this.ensureSessionSettings(threadId) : { cwd: undefined, permissionMode: saved.permissionMode, subagentMode: saved.subagentMode };
    const isSubagent = Boolean(asText(params.subagentThreadId) || /subagent/i.test(asText(params.reason) ?? "") || method === "item/permissions/requestApproval");
    const isFileChange = method === "item/fileChange/requestApproval";
    const isCommandExec = method === "item/commandExecution/requestApproval";

    const candidatePaths: string[] = [];
    for (const key of ["filePath", "path", "grantRoot", "cwd"]) {
      const val = asText(params[key]);
      if (val) candidatePaths.push(val);
    }
    for (const change of asArray(params.changes)) {
      const p = asText(asRecord(change).path);
      if (p) candidatePaths.push(p);
    }
    const outsideProject = Boolean(pref.cwd && candidatePaths.some(p => !isWithinCwd(p, pref.cwd!)));
    const rawCmd = params.command;
    const cmdText = typeof rawCmd === "string"
      ? rawCmd
      : Array.isArray(rawCmd) ? rawCmd.map(x => String(x)).join(" ") : "";
    const cmdAnalysis = cmdText ? isDangerousCommand(cmdText, pref.cwd) : { dangerous: false, outsideProject: false };
    const cmdUnsafe = cmdAnalysis.dangerous || cmdAnalysis.outsideProject;

    let decisionKind: "allow_always" | "allow_once" | "deny" | "ask" = "ask";
    if (isSubagent && pref.subagentMode === "off") {
      decisionKind = "deny";
    } else if (isSubagent && pref.subagentMode === "ask") {
      decisionKind = "ask";
    } else if (pref.permissionMode === "full") {
      decisionKind = "allow_always";
    } else if (pref.permissionMode === "project") {
      if (!outsideProject && (isFileChange || (isCommandExec && !cmdUnsafe))) {
        decisionKind = "allow_once";
      }
    } else if (pref.permissionMode === "ask_major") {
      if (!outsideProject && isFileChange) {
        decisionKind = "allow_once";
      }
    }

    if (decisionKind === "allow_always" || decisionKind === "allow_once") {
      return method === "item/permissions/requestApproval"
        ? { permissions: params.permissions ?? {}, scope: decisionKind === "allow_always" ? "session" : "turn" }
        : { decision: "accept" };
    }
    if (decisionKind === "deny" || !this.opts.onPermissionRequest) {
      return method === "item/permissions/requestApproval"
        ? { permissions: {}, scope: "turn" }
        : { decision: "cancel" };
    }

    const rpcId = "codexperm:" + randomUUID();
    const command = asText(params.command);
    const reason = asText(params.reason);
    const title = command ? `Codex: ${command}` : reason ? `Codex: ${reason}` : `Codex: ${method}`;
    const frameParams: Record<string, unknown> = {
      sessionId: threadId,
      toolCall: { toolCallId: asText(params.itemId) ?? rpcId, title },
      options: [
        { optionId: "allow_once", name: "Разрешить один раз", kind: "allow_once" },
        { optionId: "allow_always", name: "Разрешать полностью", kind: "allow_always" },
        { optionId: "reject", name: "Отклонить", kind: "reject_once" },
      ],
    };
    const timeoutMs = this.opts.permissionTimeoutMs ?? 86_400_000;
    const decision = await new Promise<"accept" | "acceptForSession" | "decline" | "cancel">(resolve => {
      const timer = setTimeout(() => {
        if (!this.pendingApprovals.delete(rpcId)) return;
        resolve("decline");
        this.opts.onPermissionResolved?.(rpcId, threadId, "cancelled");
      }, timeoutMs);
      this.pendingApprovals.set(rpcId, { sessionId: threadId, method, params, frameParams, resolve, timer });
      const frame = JSON.stringify({
        jsonrpc: "2.0",
        id: rpcId,
        method: "session/request_permission",
        params: frameParams,
      });
      this.opts.onPermissionRequest?.(frame, threadId, title);
    });

    if (method === "item/permissions/requestApproval") {
      if (decision === "accept" || decision === "acceptForSession") {
        return { permissions: params.permissions ?? {}, scope: decision === "acceptForSession" ? "session" : "turn" };
      }
      return { permissions: {}, scope: "turn" };
    }
    return { decision };
  }

  async list() {
    await this.ensureCatalog();
    const chats: ChatSummary[] = [];
    const seen = new Set<string>();
    const cursors = new Set<string>();
    let cursor: string | undefined;
    do {
      const result = asRecord(await this.server.request("thread/list", cursor ? { limit: 100, cursor } : { limit: 100 }));
      for (const thread of asArray(result.data).map(asRecord)) {
        const id = asText(thread.id);
        const cwd = asText(thread.cwd);
        if (!id || !cwd || seen.has(id)) continue;
        // Only main user threads: hide subagent/ephemeral threads and phone-created copies.
        if (thread.ephemeral === true || asText(thread.parentThreadId) ||
            asText(thread.threadSource) === "subagent") continue;
        if (asText(thread.name)?.endsWith(" · телефон")) continue;
        seen.add(id);
        const preview = asText(thread.preview);
        const time = typeof thread.updatedAt === "number" ? thread.updatedAt * 1000 : thread.updatedAt;
        chats.push({
          id, cwd, title: asText(thread.name) || preview?.slice(0, 120) || "Untitled chat", preview,
          updatedAt: isoDate(time), model: asText(thread.model), source: "codex", agentId: "codex",
          project: basename(cwd), projectPath: cwd, main: true,
        });
      }
      cursor = asText(result.nextCursor);
      if (!cursor || cursors.has(cursor)) break;
      cursors.add(cursor);
    } while (cursor);
    return newestFirst(chats);
  }

  private threadOptionsFor(pref: SessionSettings) {
    if (pref.permissionMode === "plan") return { approvalPolicy: "on-request", sandbox: "read-only" } as const;
    if (pref.permissionMode === "ask_all") return { approvalPolicy: "untrusted", sandbox: "workspace-write" } as const;
    if (pref.permissionMode === "ask_major" || pref.permissionMode === "project") {
      return { approvalPolicy: "on-request", sandbox: "workspace-write" } as const;
    }
    return DEFAULT_THREAD_OPTIONS;
  }

  private sandboxPolicyFor(pref: SessionSettings, cwd?: string): Record<string, unknown> {
    if (pref.permissionMode === "plan") return { type: "readOnly", networkAccess: false };
    if (pref.permissionMode === "ask_all" || pref.permissionMode === "ask_major" || pref.permissionMode === "project") {
      return {
        type: "workspaceWrite",
        writableRoots: cwd ? [cwd] : [],
        networkAccess: true,
        excludeTmpdirEnvVar: false,
        excludeSlashTmp: false,
      };
    }
    return { type: "dangerFullAccess" };
  }

  async open(sessionId: string): Promise<ChatOpenResult> {
    await this.ensureCatalog();
    const history = asRecord(await this.server.request("thread/read", { threadId: sessionId, includeTurns: true }));
    const thread = asRecord(history.thread);
    const cwd = asText(thread.cwd);
    if (!cwd) throw new Error("Codex chat or its workspace was not found");
    await this.opts.validateCwd?.(cwd);
    const messages = asArray(thread.turns).flatMap(turn => asArray(asRecord(turn).items))
      .map(codexItemMessage).filter(message => message !== undefined);
    const base = { sessionId, cwd, title: asText(thread.name) || asText(thread.preview)?.slice(0, 120), ...recentHistory(messages) };
    const pref = this.ensureSessionSettings(sessionId, { cwd, model: asText(thread.model) });
    const threadOpts = this.threadOptionsFor(pref);

    try {
      const resumed = asRecord(await this.server.request("thread/resume", { threadId: sessionId, ...threadOpts }));
      this.sessions.add(sessionId);
      const resumedThread = asRecord(resumed.thread);
      const modelFromResume = asText(resumed.model ?? resumedThread.model);
      if (modelFromResume) pref.model = modelFromResume;
      const effortFromResume = asText(resumed.reasoningEffort);
      if (effortFromResume) pref.effort = effortFromResume;
      const configOptions = this.optionsFor(sessionId);
      return {
        ...base,
        title: asText(resumedThread.name) || asText(resumed.thread) || base.title,
        ...(configOptions.length ? { configOptions } : {}),
        permissionMode: pref.permissionMode,
        autoApprove: pref.permissionMode === "full" || undefined,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!/active writer|already has an active|is already open|in use/i.test(message)) throw error;
      try {
        const forked = asRecord(await this.server.request("thread/fork", { threadId: sessionId, ...threadOpts }));
        const forkId = asText(asRecord(forked.thread).id);
        if (forkId) {
          this.ensureSessionSettings(forkId, { ...pref, cwd });
          await this.server.request("thread/resume", { threadId: forkId, ...threadOpts });
          await this.server.request("thread/name/set", { threadId: forkId, name: (base.title || "Чат") + " · телефон" }).catch(() => undefined);
          this.sessions.add(forkId);
          const configOptions = this.optionsFor(forkId);
          return {
            ...base,
            sessionId: forkId,
            forkedFrom: sessionId,
            ...(configOptions.length ? { configOptions } : {}),
            permissionMode: pref.permissionMode,
            autoApprove: pref.permissionMode === "full" || undefined,
            notice: "Оригинал открыт в Codex на компьютере. Создана копия чата — продолжайте здесь; изменения не затронут исходный тред.",
          };
        }
      } catch {
        // Fall back to the read-only view below.
      }
      return {
        ...base,
        readOnly: true,
        notice: "Этот чат открыт в Codex на компьютере. История доступна, но продолжить можно после закрытия чата или из Codex Desktop.",
      };
    }
  }

  async fork(sessionId: string): Promise<ChatOpenResult> {
    return this.open(sessionId);
  }

  async new({ cwd, model }: ChatNewRequest, ephemeral = false) {
    await this.ensureCatalog();
    await this.opts.validateCwd?.(cwd);
    const saved = this.savedPrefDefaults();
    const initialPref: SessionSettings = {
      cwd,
      model: model ?? saved.model ?? this.defaultModel,
      effort: saved.effort ?? this.defaultEffort,
      permissionMode: saved.permissionMode,
      mode: "default",
      subagentMode: saved.subagentMode,
    };
    const result = asRecord(await this.server.request("thread/start", {
      cwd, ...this.threadOptionsFor(initialPref), ...(model ? { model } : {}), ...(ephemeral ? { ephemeral: true } : {}),
    }));
    const thread = asRecord(result.thread);
    const sessionId = asText(thread.id);
    if (!sessionId) throw new Error("Codex did not return a thread ID");
    this.sessions.add(sessionId);
    const pref = this.ensureSessionSettings(sessionId, {
      ...initialPref,
      cwd: asText(thread.cwd) ?? cwd,
      model: model ?? asText(result.model ?? thread.model) ?? initialPref.model,
      effort: asText(result.reasoningEffort) ?? initialPref.effort,
    });
    const configOptions = this.optionsFor(sessionId);
    return {
      sessionId,
      cwd: pref.cwd ?? cwd,
      ...(configOptions.length ? { configOptions } : {}),
      permissionMode: pref.permissionMode,
      autoApprove: pref.permissionMode === "full" || undefined,
    };
  }

  async prompt(sessionId: string, promptInput: string | unknown[]): Promise<{ stopReason: StopReason }> {
    if (!this.sessions.has(sessionId)) throw new Error("Open the Codex chat before sending a prompt");
    if (this.turns.has(sessionId)) throw new Error("Codex is already responding in this chat");
    const pref = this.ensureSessionSettings(sessionId);
    let finish!: PendingTurn["finish"];
    const done = new Promise<StopReason>(resolve => { finish = resolve; });
    const turn: PendingTurn = { done, finish, cancelled: false, streamed: new Set(), tools: new Set() };
    this.turns.set(sessionId, turn);
    try {
      const rawBlocks = typeof promptInput === "string" ? [{ type: "text", text: promptInput }] : promptInput;
      const { blocks: staged } = await stageAttachments(this.deckHome, rawBlocks, "codex");
      if (turn.cancelled) {
        this.opts.onTurnFinished?.(sessionId, "cancelled");
        return { stopReason: "cancelled" };
      }
      const input = staged.map(block => asRecord(block));
      const extraPrefix = [
        pref.permissionMode === "plan" ? PLAN_MODE_PROMPT_PREFIX : "",
        pref.subagentMode === "off" ? "[Do not spawn subagents for this turn.]\n" : "",
      ].join("");
      if (extraPrefix) {
        const firstText = input.find(item => item.type === "text" && typeof item.text === "string");
        if (firstText) firstText.text = `${extraPrefix}${firstText.text}`;
        else input.unshift({ type: "text", text: extraPrefix.trimEnd() });
      }
      const extra: Record<string, unknown> = {
        approvalPolicy: this.threadOptionsFor(pref).approvalPolicy,
        sandboxPolicy: this.sandboxPolicyFor(pref, pref.cwd),
      };
      if (pref.model) extra.model = pref.model;
      if (pref.effort) extra.effort = pref.effort;
      const result = asRecord(await this.server.request("turn/start", {
        threadId: sessionId, input, ...extra,
      }));
      turn.turnId = asText(asRecord(result.turn).id) ?? turn.turnId;
      if (!turn.turnId) throw new Error("Codex did not return a turn ID");
      if (turn.cancelled && this.turns.get(sessionId) === turn) await this.interrupt(sessionId, turn);
      const stopReason = await turn.done;
      this.opts.onTurnFinished?.(sessionId, stopReason);
      return { stopReason };
    } finally {
      if (this.turns.get(sessionId) === turn) this.turns.delete(sessionId);
    }
  }

  async cancel(sessionId: string): Promise<void> {
    const turn = this.turns.get(sessionId);
    if (!turn) return;
    turn.cancelled = true;
    if (turn.turnId) await this.interrupt(sessionId, turn);
  }

  private interrupt(threadId: string, turn: PendingTurn): Promise<void> {
    turn.interrupt ??= this.server.request("turn/interrupt", { threadId, turnId: turn.turnId }).then(() => {});
    return turn.interrupt;
  }

  private notification(method: string, params: Record<string, unknown>): void {
    const sessionId = asText(params.threadId);
    if (!sessionId) return;
    const pending = this.turns.get(sessionId);
    if (!pending) return;
    const turn = asRecord(params.turn);
    const turnId = asText(turn.id ?? params.turnId);
    if (!turnId || (pending.turnId && pending.turnId !== turnId)) return;
    switch (method) {
      case "turn/started":
        pending.turnId = turnId;
        break;
      case "turn/completed":
        this.turns.delete(sessionId);
        pending.finish(turn.status === "completed" ? "end_turn" : turn.status === "interrupted" ? "cancelled" : "error");
        break;
      case "item/agentMessage/delta":
      case "item/reasoning/summaryTextDelta":
      case "item/reasoning/textDelta": {
        const id = asText(params.itemId);
        const delta = asText(params.delta);
        const kind = method === "item/agentMessage/delta" ? "agent_message_chunk" : "agent_thought_chunk";
        if (!id || !delta) break;
        pending.streamed.add(id);
        this.chunk(sessionId, kind, delta);
        break;
      }
      case "item/started":
      case "item/completed": {
        const message = codexItemMessage(params.item);
        if (!message || message.role !== "assistant") break;
        const completed = method === "item/completed";
        const tool = message.tools?.[0];
        if (tool) {
          if (!pending.tools.has(tool.id)) {
            pending.tools.add(tool.id);
            this.update(sessionId, {
              sessionUpdate: "tool_call", toolCallId: tool.id, title: tool.title,
              kind: ({ commandExecution: "execute", fileChange: "edit", mcpToolCall: "other" } as Record<string, string>)[tool.name],
              status: "in_progress", rawInput: tool.input,
            });
          }
          if (completed) this.update(sessionId, {
            sessionUpdate: "tool_call_update", toolCallId: tool.id, status: tool.status ?? "completed",
            content: tool.output ? [{ type: "content", content: { type: "text", text: tool.output } }] : [],
          });
        } else if (completed && !pending.streamed.has(message.id)) {
          if (message.thinking) this.chunk(sessionId, "agent_thought_chunk", message.thinking);
          if (message.text) this.chunk(sessionId, "agent_message_chunk", message.text);
        }
        break;
      }
    }
  }

  private chunk(sessionId: string, sessionUpdate: string, text: string): void {
    this.update(sessionId, { sessionUpdate, content: { type: "text", text } });
  }
}
