import { randomUUID } from "node:crypto";
import { readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { isDangerousCommand, isWithinCwd } from "@agentdeck/acp-bridge";
import type {
  AcpInitializeResult, AcpSessionUpdate, AgentQuotaInfo, ChatBranchRequest, ChatImageAttachment, ChatMessage,
  ChatNewRequest, ChatOpenResult, ChatSummary, ChatToolCall, PermissionMode, SubagentSettings, UsageLimitWindow,
} from "@agentdeck/protocol";
import { homedir } from "node:os";
import { basename, extname, join, sep } from "node:path";
import { agentDeckHome, loadAgentPrefs, normalizePermissionMode, saveAgentPrefs } from "../config.ts";
import { stageAttachments, uploadsDir } from "./attachments.ts";
import { CodexAppServer, type CodexAppServerOptions } from "./codexAppServer.ts";
import {
  asArray, asRecord, asText, formatBranchContext, isoDate, newestFirst, PERMISSION_MODE_OPTIONS,
  PLAN_MODE_PROMPT_PREFIX, recentHistory, sliceMessagesForBranch, textBlocks, toolText, type CustomChatBackend,
} from "./types.ts";

type Update = AcpSessionUpdate["update"];
type StopReason = "end_turn" | "cancelled" | "error";
type SendUpdate = (sessionId: string, update: Update) => void;

interface PendingTurn {
  turnId?: string;
  cancelled: boolean;
  interrupt?: Promise<void>;
  errorMessage?: string;
  rawErrorMessage?: string;
  errorInfo?: string;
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
const QUOTA_CACHE_TTL_MS = 15_000;
const RU_MONTHS = ["янв.", "фев.", "мар.", "апр.", "мая", "июн.", "июл.", "авг.", "сен.", "окт.", "ноя.", "дек."];

function windowLabelRu(mins?: number, customName?: string): string {
  if (customName) return customName;
  if (mins === 300) return "5 ч";
  if (mins === 1440) return "Сутки";
  if (mins === 10080) return "Неделя";
  if (mins && mins >= 60 && mins % 60 === 0) return `${mins / 60} ч`;
  if (mins && mins > 0) return `${mins} мин`;
  return "Лимит";
}

function formatResetTimeRu(iso?: string, nowMs = Date.now()): string | undefined {
  const targetMs = iso ? Date.parse(iso) : Number.NaN;
  if (!Number.isFinite(targetMs)) return undefined;
  const target = new Date(targetMs);
  const now = new Date(nowMs);
  const hm = `${String(target.getHours()).padStart(2, "0")}:${String(target.getMinutes()).padStart(2, "0")}`;
  const isSameDay = target.getFullYear() === now.getFullYear() && target.getMonth() === now.getMonth() && target.getDate() === now.getDate();
  const tom = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  const isTomorrow = target.getFullYear() === tom.getFullYear() && target.getMonth() === tom.getMonth() && target.getDate() === tom.getDate();
  const datePart = isSameDay ? `в ${hm}` : isTomorrow ? `завтра в ${hm}` : `${target.getDate()} ${RU_MONTHS[target.getMonth()]} в ${hm}`;
  if (targetMs <= nowMs) return datePart;
  const mins = Math.max(1, Math.ceil((targetMs - nowMs) / 60_000));
  let rel: string;
  if (mins < 60) rel = `через ${mins} мин`;
  else if (mins < 24 * 60) {
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    rel = m > 0 ? `через ${h} ч ${m} мин` : `через ${h} ч`;
  } else {
    const d = Math.floor(mins / 1440);
    const h = Math.floor((mins % 1440) / 60);
    rel = h > 0 ? `через ${d} дн. ${h} ч` : `через ${d} дн.`;
  }
  return `${datePart} (${rel})`;
}

function parseQuotaWindow(raw: unknown, id: string, customLabel?: string): UsageLimitWindow | undefined {
  const w = asRecord(raw);
  if (typeof w.usedPercent !== "number" || !Number.isFinite(w.usedPercent)) return undefined;
  const usedPercent = Math.max(0, Math.min(100, Math.round(w.usedPercent)));
  const windowMinutes = typeof w.windowDurationMins === "number" && Number.isFinite(w.windowDurationMins)
    ? Math.round(w.windowDurationMins)
    : undefined;
  const resetsAt = typeof w.resetsAt === "number" && Number.isFinite(w.resetsAt)
    ? new Date(w.resetsAt * 1000).toISOString()
    : undefined;
  return {
    id,
    label: windowLabelRu(windowMinutes, customLabel),
    usedPercent,
    ...(windowMinutes !== undefined ? { windowMinutes } : {}),
    ...(resetsAt ? { resetsAt } : {}),
  };
}

function parseRateLimitsPayload(raw: unknown, prev?: AgentQuotaInfo): AgentQuotaInfo | undefined {
  const r = asRecord(raw);
  const directLimits = asRecord(r.rateLimits);
  const rateLimits = Object.keys(directLimits).length > 0
    ? directLimits
    : ("primary" in r || "secondary" in r || "limitId" in r ? r : {});
  const ordinaryUsageAllowed = typeof r.ordinaryUsageAllowed === "boolean" ? r.ordinaryUsageAllowed : undefined;
  const upsell = asRecord(r.rateLimitUpsell);
  const byId = asRecord(r.rateLimitsByLimitId);

  const windows: UsageLimitWindow[] = [];
  const primary = parseQuotaWindow(rateLimits.primary, "primary");
  if (primary) windows.push(primary);
  const secondary = parseQuotaWindow(rateLimits.secondary, "secondary");
  if (secondary) windows.push(secondary);
  for (const [key, val] of Object.entries(byId)) {
    if (key === "codex") continue;
    const bucket = asRecord(val);
    const extraLabel = asText(bucket.limitName) ?? asText(bucket.normalModelSlug);
    if (extraLabel && bucket.primary) {
      const extraWin = parseQuotaWindow(bucket.primary, key, extraLabel);
      if (extraWin) windows.push(extraWin);
    }
  }

  const finalWindows = windows.length ? windows : prev?.windows ?? [];
  if (finalWindows.length === 0 && !prev) return undefined;

  const planType = asText(rateLimits.planType) ?? prev?.planType;
  const creditsBalance = asText(asRecord(rateLimits.credits).balance) ?? prev?.creditsBalance;
  const rateLimitReachedType = asText(rateLimits.rateLimitReachedType);
  const exhausted = ordinaryUsageAllowed === false
    || Boolean(rateLimitReachedType)
    || rateLimits.spendControlReached === true
    || finalWindows.some(w => (w.id === "primary" || w.id === "secondary") && w.usedPercent >= 100);

  let resetsAt: string | undefined;
  if (typeof upsell.reset_at === "number" && Number.isFinite(upsell.reset_at)) {
    resetsAt = new Date(upsell.reset_at * 1000).toISOString();
  } else if (exhausted) {
    const maxed = finalWindows.filter(w => w.usedPercent >= 100 && w.resetsAt);
    const pool = maxed.length ? maxed : finalWindows.filter(w => Boolean(w.resetsAt));
    resetsAt = pool.sort((a, b) => Date.parse(b.resetsAt!) - Date.parse(a.resetsAt!))[0]?.resetsAt ?? prev?.resetsAt;
  } else {
    resetsAt = finalWindows[0]?.resetsAt ?? prev?.resetsAt;
  }

  const resetRu = formatResetTimeRu(resetsAt);
  const summary = exhausted
    ? `Лимит Codex исчерпан${resetRu ? ` · обновится ${resetRu}` : ""}`
    : finalWindows.map(w => `${w.label}: ${w.usedPercent}%`).join(" · ");

  return {
    exhausted,
    ...(planType ? { planType } : {}),
    ...(summary ? { summary } : {}),
    ...(resetsAt ? { resetsAt } : {}),
    windows: finalWindows,
    ...(creditsBalance !== undefined ? { creditsBalance } : {}),
  };
}

const MAX_PREVIEW_IMAGE_BYTES = 700_000;

function mimeFromImagePath(path: string): string {
  switch (extname(path).toLowerCase()) {
    case ".png": return "image/png";
    case ".webp": return "image/webp";
    case ".gif": return "image/gif";
    default: return "image/jpeg";
  }
}

function readUploadedImage(path: string, deckHome?: string): ChatImageAttachment | undefined {
  if (!deckHome) return undefined;
  try {
    const allowedDir = realpathSync(uploadsDir(deckHome));
    const realPath = realpathSync(path);
    const prefix = allowedDir.endsWith(sep) ? allowedDir : allowedDir + sep;
    if (!realPath.startsWith(prefix)) return undefined;
    const info = statSync(realPath);
    if (!info.isFile() || info.size <= 0 || info.size > MAX_PREVIEW_IMAGE_BYTES) return undefined;
    return {
      data: readFileSync(realPath).toString("base64"),
      mimeType: mimeFromImagePath(realPath),
      name: basename(realPath),
    };
  } catch {
    return undefined;
  }
}

function extractCodexUserContent(content: unknown, deckHome?: string): { text: string; images: ChatImageAttachment[] } {
  const parts: string[] = [];
  const images: ChatImageAttachment[] = [];
  for (const block of asArray(content).map(asRecord)) {
    if (block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    } else if (block.type === "localImage") {
      const p = asText(block.path);
      const loaded = p ? readUploadedImage(p, deckHome) : undefined;
      if (loaded) images.push(loaded);
      else parts.push("[Изображение]");
    } else if (block.type === "image") {
      const data = asText(block.data);
      const url = asText(block.url);
      if (data) {
        images.push({ data, mimeType: asText(block.mimeType) ?? "image/jpeg" });
      } else if (url && /^data:image\/[a-z0-9.+-]+;base64,/i.test(url)) {
        const comma = url.indexOf(",");
        const mime = url.slice(5, url.indexOf(";")) || "image/jpeg";
        images.push({ data: url.slice(comma + 1), mimeType: mime });
      } else {
        parts.push("[Изображение]");
      }
    }
  }
  return { text: parts.join("") || (images.length ? "" : textBlocks(content)), images };
}

export function codexItemMessage(value: unknown, deckHome?: string): ChatMessage | undefined {
  const item = asRecord(value);
  const id = asText(item.id);
  if (!id) return;
  const at = isoDate(item.startedAtMs ?? item.completedAtMs);
  switch (item.type) {
    case "userMessage": {
      const { text, images } = extractCodexUserContent(item.content, deckHome);
      return { id, at, role: "user", text, ...(images.length ? { images } : {}) };
    }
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
  private readonly pendingBranchPrefix = new Map<string, string>();
  private readonly deckHome: string;
  private models: CodexModelInfo[] = [];
  private collabModes: CodexCollabMode[] = [];
  private defaultModel?: string;
  private defaultEffort?: string;
  private catalogLoaded = false;
  private latestQuota?: AgentQuotaInfo;
  private quotaFetchedAt = 0;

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

  hasActiveWork(): boolean {
    return this.turns.size > 0 || this.pendingApprovals.size > 0;
  }

  async closeSession(sessionId: string): Promise<void> {
    if (!this.sessions.has(sessionId)) return;
    if (this.turns.has(sessionId) || [...this.pendingApprovals.values()].some(p => p.sessionId === sessionId)) return;
    this.sessions.delete(sessionId);
    await this.server.request("thread/unsubscribe", { threadId: sessionId }).catch(() => undefined);
  }

  private async refreshQuota(force = false): Promise<AgentQuotaInfo | undefined> {
    if (!force && this.latestQuota && Date.now() - this.quotaFetchedAt < QUOTA_CACHE_TTL_MS) {
      return this.latestQuota;
    }
    const res = await this.server.request("account/rateLimits/read", { excludeResetCreditDetails: true }).catch(() => undefined);
    const parsed = parseRateLimitsPayload(res, this.latestQuota);
    if (parsed) {
      this.latestQuota = parsed;
      this.quotaFetchedAt = Date.now();
    }
    return this.latestQuota;
  }

  private formatTurnError(sessionId: string, rawMsg?: string, errInfo?: string, modelOverride?: string): string {
    const combined = `${errInfo ?? ""} ${rawMsg ?? ""}`;
    const isLimit = /usage_limit|usageLimit|rateLimit|rate_limit|hit your usage limit|out of codex messages|credits_depleted|spendLimit/i.test(combined)
      || (this.latestQuota?.exhausted === true && !rawMsg);
    if (!isLimit) {
      return `Ошибка Codex: ${rawMsg ?? errInfo ?? "неизвестная ошибка"}`;
    }
    const modelLabel = modelOverride ?? this.sessionPrefs.get(sessionId)?.model ?? "Codex";
    const windowsPart = this.latestQuota?.windows.length
      ? ` (${this.latestQuota.windows.map(w => `${w.label}: ${w.usedPercent}%`).join(", ")})`
      : "";
    const resetFromQuota = formatResetTimeRu(this.latestQuota?.resetsAt);
    const tryAgainMatch = /try again (?:at|in|after)\s+([^.\n]+)/i.exec(rawMsg ?? "")?.[1]?.trim();
    const resetLine = resetFromQuota
      ? `Лимит обновится ${resetFromQuota}.`
      : tryAgainMatch ? `Повторить можно: ${tryAgainMatch}.` : "";
    return [
      `Превышен лимит запросов для модели ${modelLabel}${windowsPart}.`,
      ...(resetLine ? [resetLine] : []),
      "Дождитесь обновления лимита, пополните кредиты или выберите другую модель вверху экрана.",
    ].join("\n");
  }

  async options(forceQuota = false): Promise<{ configOptions?: unknown[]; subagentSettings?: SubagentSettings; quota?: AgentQuotaInfo }> {
    await this.server.start();
    await this.ensureCatalog();
    const quota = await this.refreshQuota(forceQuota);
    return { configOptions: this.optionsFor(), ...(quota ? { quota } : {}) };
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

    // If the app-server returns nothing (thread store not reachable via the stdio
    // connection), fall back to the local Codex Desktop catalog (session_index.jsonl)
    // so every main user chat still appears instead of a partial/empty list.
    const local = this.localCatalog();
    for (const chat of local) {
      if (!seen.has(chat.id)) chats.push(chat);
    }
    return newestFirst(chats);
  }

  /** Codex data directory (`$CODEX_HOME` or `~/.codex`). */
  private codexHome(): string {
    const configured = process.env.CODEX_HOME?.trim();
    return configured ? configured : join(homedir(), ".codex");
  }

  /**
   * Reads chats straight from the local Codex store: `session_index.jsonl` plus
   * every rollout under `sessions/` (Codex CLI/app-server sessions are not always
   * added to the index, and the app-server thread list can come back empty).
   */
  private localCatalog(): ChatSummary[] {
    const out: ChatSummary[] = [];
    const home = this.codexHome();
    const byId = new Map<string, string>();
    try {
      const indexPath = join(home, "session_index.jsonl");
      for (const line of readFileSync(indexPath, "utf8").split("\n").filter(Boolean)) {
        try {
          const rec = asRecord(JSON.parse(line));
          const id = asText(rec.id);
          if (id) byId.set(id, asText(rec.thread_name) ?? "");
        } catch { /* skip malformed */ }
      }
    } catch { /* no index file */ }
    const sessionMeta = this.localSessionMeta();
    for (const [id, title] of byId) {
      if (title.endsWith(" · телефон")) continue;
      const meta = sessionMeta.get(id);
      const cwd = meta?.cwd;
      if (!cwd) continue;
      out.push({
        id, cwd, title: title || meta?.title || "Чат Codex",
        updatedAt: meta?.updatedAt, model: meta?.model, source: "codex", agentId: "codex",
        project: basename(cwd), projectPath: cwd, main: true,
      });
    }
    // Rollout sessions that never made it into session_index.jsonl.
    for (const [id, meta] of sessionMeta) {
      if (!meta.cwd || byId.has(id)) continue;
      if ((meta.title ?? "").endsWith(" · телефон")) continue;
      out.push({
        id, cwd: meta.cwd, title: meta.title || "Чат Codex",
        updatedAt: meta.updatedAt, model: meta.model, source: "codex", agentId: "codex",
        project: basename(meta.cwd), projectPath: meta.cwd, main: true,
      });
    }
    return out;
  }

  private localSessionMeta(): Map<string, { cwd?: string; title?: string; updatedAt?: string; model?: string }> {
    const map = new Map<string, { cwd?: string; title?: string; updatedAt?: string; model?: string }>();
    const base = join(this.codexHome(), "sessions");
    const walk = (dir: string): void => {
      let entries: import("node:fs").Dirent[];
      try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const entry of entries) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.isFile() && entry.name.endsWith(".jsonl")) this.parseSessionRollout(full, map);
      }
    };
    walk(base);
    return map;
  }

  private parseSessionRollout(file: string, map: Map<string, { cwd?: string; title?: string; updatedAt?: string; model?: string }>): void {
    try {
      const data = readFileSync(file, "utf8").split("\n").filter(Boolean);
      let id: string | undefined;
      let subagent = false;
      const meta: { cwd?: string; title?: string; updatedAt?: string; model?: string } = {};
      let lastUser = "";
      for (const line of data) {
        try {
          const rec = asRecord(JSON.parse(line));
          if (rec.type === "session_meta") {
            const p = asRecord(rec.payload);
            id = asText(p.session_id) ?? asText(p.id);
            meta.cwd = asText(p.cwd);
            meta.model = asText(p.model);
            if (asText(p.thread_source) === "subagent" || asText(p.parent_thread_id)) subagent = true;
            const ts = asText(p.timestamp);
            if (ts) meta.updatedAt = ts.endsWith("Z") ? ts : ts + "Z";
          } else if (rec.type === "user" || rec.type === "user_message") {
            const text = asText(asRecord(rec.message)?.text) ?? asText(rec.text) ?? "";
            if (text && text.length > lastUser.length) lastUser = text;
          }
        } catch { /* skip */ }
      }
      if (id && meta.cwd && !subagent) {
        if (!meta.title) meta.title = lastUser ? lastUser.slice(0, 120) : id.slice(0, 12);
        map.set(id, meta);
      }
    } catch { /* unreadable */ }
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
    const quota = await this.refreshQuota();
    const threadModel = asText(thread.model);
    const rawMessages: ChatMessage[] = [];
    for (const turn of asArray(thread.turns)) {
      const turnRec = asRecord(turn);
      for (const item of asArray(turnRec.items)) {
        const msg = codexItemMessage(item, this.deckHome);
        if (msg) rawMessages.push(msg);
      }
      const turnErr = asRecord(turnRec.error);
      const rawErr = asText(turnErr.message);
      const errInfo = asText(turnErr.codexErrorInfo ?? turnErr.codex_error_info);
      if (rawErr || (turnRec.status === "failed" && errInfo)) {
        const formatted = this.formatTurnError(sessionId, rawErr, errInfo, threadModel);
        rawMessages.push({
          id: `${asText(turnRec.id) ?? "turn"}:error`,
          at: isoDate(typeof turnRec.completedAt === "number" ? turnRec.completedAt * 1000 : turnRec.completedAt),
          role: "assistant",
          text: `⚠️ ${formatted}`,
        });
      }
    }
    const base = { sessionId, cwd, title: asText(thread.name) || asText(thread.preview)?.slice(0, 120), ...recentHistory(rawMessages) };
    const pref = this.ensureSessionSettings(sessionId, { cwd, model: threadModel });
    const threadOpts = this.threadOptionsFor(pref);

    try {
      const resumed = asRecord(await this.server.request("thread/resume", { threadId: sessionId, ...threadOpts }));
      this.sessions.add(sessionId);
      for (const other of [...this.sessions]) {
        if (other !== sessionId && !this.turns.has(other)) void this.closeSession(other);
      }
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
        ...(quota ? { quota } : {}),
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
          for (const other of [...this.sessions]) {
            if (other !== forkId && !this.turns.has(other)) void this.closeSession(other);
          }
          const configOptions = this.optionsFor(forkId);
          return {
            ...base,
            sessionId: forkId,
            forkedFrom: sessionId,
            ...(configOptions.length ? { configOptions } : {}),
            ...(quota ? { quota } : {}),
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
        ...(quota ? { quota } : {}),
        notice: "Этот чат открыт в Codex на компьютере. История доступна, но продолжить можно после закрытия чата или из Codex Desktop.",
      };
    }
  }

  async fork(sessionId: string): Promise<ChatOpenResult> {
    return this.open(sessionId);
  }

  async branch(req: ChatBranchRequest): Promise<ChatOpenResult> {
    await this.ensureCatalog();
    const history = asRecord(await this.server.request("thread/read", { threadId: req.chatId, includeTurns: true }));
    const thread = asRecord(history.thread);
    const cwd = asText(thread.cwd);
    if (!cwd) throw new Error("Codex chat or its workspace was not found");
    await this.opts.validateCwd?.(cwd);
    const quota = await this.refreshQuota();
    const threadModel = asText(thread.model);
    const rawMessages: ChatMessage[] = [];
    for (const turn of asArray(thread.turns)) {
      const turnRec = asRecord(turn);
      for (const item of asArray(turnRec.items)) {
        const msg = codexItemMessage(item, this.deckHome);
        if (msg) rawMessages.push(msg);
      }
    }
    const sliced = sliceMessagesForBranch(rawMessages, req.messageText);
    const baseTitle = asText(thread.name) || asText(thread.preview)?.slice(0, 120) || "Чат";
    const branchTitle = `${baseTitle} · ветка`;
    const pref = this.ensureSessionSettings(req.chatId, { cwd, model: threadModel });
    const threadOpts = this.threadOptionsFor(pref);

    try {
      const forked = asRecord(await this.server.request("thread/fork", { threadId: req.chatId, ...threadOpts }));
      const forkId = asText(asRecord(forked.thread).id);
      if (forkId) {
        this.ensureSessionSettings(forkId, { ...pref, cwd });
        await this.server.request("thread/resume", { threadId: forkId, ...threadOpts });
        await this.server.request("thread/name/set", { threadId: forkId, name: branchTitle }).catch(() => undefined);
        this.sessions.add(forkId);
        for (const other of [...this.sessions]) {
          if (other !== forkId && !this.turns.has(other)) void this.closeSession(other);
        }
        const configOptions = this.optionsFor(forkId);
        return {
          sessionId: forkId,
          cwd,
          title: branchTitle,
          ...recentHistory(sliced),
          forkedFrom: req.chatId,
          ...(req.quote ? { seedQuote: req.quote } : {}),
          ...(configOptions.length ? { configOptions } : {}),
          ...(quota ? { quota } : {}),
          permissionMode: pref.permissionMode,
          autoApprove: pref.permissionMode === "full" || undefined,
          notice: "Создана ветка чата Codex от выбранного фрагмента.",
        };
      }
    } catch {
      // Fallback to starting a fresh thread seeded with branch context.
    }

    const created = await this.new({ cwd, model: pref.model });
    const ctx = formatBranchContext(sliced, baseTitle, req.quote);
    if (ctx) this.pendingBranchPrefix.set(created.sessionId, ctx);
    await this.server.request("thread/name/set", { threadId: created.sessionId, name: branchTitle }).catch(() => undefined);
    return {
      sessionId: created.sessionId,
      cwd: created.cwd,
      title: branchTitle,
      ...recentHistory(sliced),
      forkedFrom: req.chatId,
      ...(req.quote ? { seedQuote: req.quote } : {}),
      ...(created.configOptions ? { configOptions: created.configOptions } : {}),
      ...(quota ? { quota } : {}),
      permissionMode: created.permissionMode,
      autoApprove: created.autoApprove,
      notice: "Создана ветка чата Codex с контекстом до выбранного фрагмента.",
    };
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
    const quota = await this.refreshQuota();
    const configOptions = this.optionsFor(sessionId);
    return {
      sessionId,
      cwd: pref.cwd ?? cwd,
      ...(configOptions.length ? { configOptions } : {}),
      ...(quota ? { quota } : {}),
      permissionMode: pref.permissionMode,
      autoApprove: pref.permissionMode === "full" || undefined,
    };
  }

  async prompt(sessionId: string, promptInput: string | unknown[]): Promise<{ stopReason: StopReason; error?: string; quota?: AgentQuotaInfo }> {
    if (this.turns.has(sessionId)) throw new Error("Codex is already responding in this chat");
    if (!this.sessions.has(sessionId)) {
      let knownPref = this.sessionPrefs.get(sessionId);
      if (!knownPref?.cwd) {
        const readRes = asRecord(await this.server.request("thread/read", { threadId: sessionId, includeTurns: true }).catch(() => ({})));
        const readCwd = asText(asRecord(readRes.thread).cwd);
        if (!readCwd) throw new Error("Open the Codex chat before sending a prompt");
        await this.opts.validateCwd?.(readCwd);
        knownPref = this.ensureSessionSettings(sessionId, { cwd: readCwd, model: asText(asRecord(readRes.thread).model) });
      }
      await this.server.request("thread/resume", { threadId: sessionId, ...this.threadOptionsFor(knownPref) });
      this.sessions.add(sessionId);
    }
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
      const branchCtx = this.pendingBranchPrefix.get(sessionId);
      if (branchCtx) this.pendingBranchPrefix.delete(sessionId);
      const extraPrefix = [
        pref.permissionMode === "plan" ? PLAN_MODE_PROMPT_PREFIX : "",
        pref.subagentMode === "off" ? "[Do not spawn subagents for this turn.]\n" : "",
        branchCtx ?? "",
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
      let result: Record<string, unknown>;
      try {
        result = asRecord(await this.server.request("turn/start", {
          threadId: sessionId, input, ...extra,
        }));
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        if (extra.effort && /effort|reasoning/i.test(errMsg)) {
          delete extra.effort;
          pref.effort = undefined;
          result = asRecord(await this.server.request("turn/start", {
            threadId: sessionId, input, ...extra,
          }));
        } else {
          throw err;
        }
      }
      turn.turnId = asText(asRecord(result.turn).id) ?? turn.turnId;
      if (!turn.turnId) throw new Error("Codex did not return a turn ID");
      if (turn.cancelled && this.turns.get(sessionId) === turn) await this.interrupt(sessionId, turn);
      const stopReason = await turn.done;
      if (stopReason === "error") {
        await this.refreshQuota(true);
        if (turn.rawErrorMessage || turn.errorInfo || this.latestQuota?.exhausted) {
          const formatted = this.formatTurnError(sessionId, turn.rawErrorMessage, turn.errorInfo);
          turn.errorMessage = formatted;
          if (turn.streamed.size === 0) {
            this.chunk(sessionId, "agent_message_chunk", `⚠️ ${formatted}`);
          }
        }
      }
      this.opts.onTurnFinished?.(sessionId, stopReason);
      return {
        stopReason,
        ...(turn.errorMessage ? { error: turn.errorMessage } : {}),
        ...(stopReason === "error" && this.latestQuota ? { quota: this.latestQuota } : {}),
      };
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
    if (method === "account/rateLimits/updated") {
      const updatedQuota = parseRateLimitsPayload(params, this.latestQuota);
      if (updatedQuota) {
        this.latestQuota = updatedQuota;
        this.quotaFetchedAt = Date.now();
        for (const sid of this.sessions) {
          this.update(sid, { sessionUpdate: "quota_update", quota: updatedQuota });
        }
      }
      return;
    }
    const sessionId = asText(params.threadId);
    if (!sessionId) return;
    const pending = this.turns.get(sessionId);
    if (!pending) return;
    const turn = asRecord(params.turn);
    const turnId = asText(turn.id ?? params.turnId);
    if (method === "error") {
      if (turnId && pending.turnId && pending.turnId !== turnId) return;
      if (params.willRetry === true) return;
      const err = asRecord(params.error);
      const msg = asText(err.message) ?? asText(params.message);
      if (msg) pending.errorMessage = msg;
      return;
    }
    if (!turnId || (pending.turnId && pending.turnId !== turnId)) return;
    switch (method) {
      case "turn/started":
        pending.turnId = turnId;
        break;
      case "turn/completed": {
        this.turns.delete(sessionId);
        const stopReason: StopReason = turn.status === "completed" ? "end_turn" : turn.status === "interrupted" ? "cancelled" : "error";
        if (stopReason === "error") {
          const turnErr = asRecord(turn.error);
          pending.rawErrorMessage = asText(turnErr.message) ?? pending.errorMessage;
          pending.errorInfo = asText(turnErr.codexErrorInfo ?? turnErr.codex_error_info);
        }
        pending.finish(stopReason);
        break;
      }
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
