import { isPermissionMode, type AcpHub, type AcpSessionUpdateParams } from "@agentdeck/acp-bridge";
import type {
  AgentQuotaInfo, ChatBranchRequest, ChatMessage, ChatNewRequest, ChatNewResult, ChatOpenResult, ChatToolCall,
  PermissionMode, SubagentSettings, UsageLimitWindow,
} from "@agentdeck/protocol";
import { basename } from "node:path";
import { agentDeckHome, loadAgentPrefs, normalizePermissionMode, saveAgentPrefs } from "../config.ts";
import { probe } from "../util.ts";
import {
  asArray, asRecord, asText, formatBranchContext, isoDate, newAcpSession, newestFirst, PERMISSION_MODE_OPTIONS,
  PLAN_MODE_PROMPT_PREFIX, recentHistory, sessionOptions, sliceMessagesForBranch, toolText, type ChatProvider,
} from "./types.ts";

export function antigravityMessages(updates: AcpSessionUpdateParams[]): ChatMessage[] {
  const messages: ChatMessage[] = [];
  const tools = new Map<string, ChatToolCall>();
  let active: ChatMessage | undefined;
  for (const { update } of updates) {
    const type = update.sessionUpdate;
    if (type === "user_message_chunk" || type === "agent_message_chunk" || type === "agent_thought_chunk") {
      const content = asRecord(update.content);
      const role = type === "user_message_chunk" ? "user" : "assistant";
      if (content.type === "image" && type !== "agent_thought_chunk") {
        const data = asText(content.data);
        if (!data) continue;
        if (active?.role !== role) {
          active = { id: "acp-" + messages.length, role, text: "" };
          messages.push(active);
        }
        active.images ??= [];
        active.images.push({ data, mimeType: asText(content.mimeType) ?? "image/jpeg" });
        continue;
      }
      const text = asText(content.text);
      if (content.type !== "text" || !text) continue;
      if (active?.role !== role) {
        active = { id: "acp-" + messages.length, role, text: "" };
        messages.push(active);
      }
      if (type === "agent_thought_chunk") active.thinking = (active.thinking ?? "") + text;
      else active.text += text;
    } else if (type === "tool_call" || type === "tool_call_update") {
      const id = asText(update.toolCallId);
      if (!id) continue;
      active = undefined;
      let tool = tools.get(id);
      if (!tool) {
        tool = { id, name: asText(update.kind) ?? asText(update.title) ?? "Tool" };
        tools.set(id, tool);
        messages.push({ id: "acp-" + messages.length, role: "assistant", text: "", tools: [tool] });
      }
      tool.name = asText(update.kind) ?? tool.name;
      tool.title = asText(update.title) ?? tool.title;
      tool.status = asText(update.status) ?? tool.status;
      tool.input = toolText(update.rawInput) ?? tool.input;
      const content = asArray(update.content).map(asRecord).flatMap(block => {
        const value = asRecord(block.content);
        return asText(value.text) ?? asText(block.text) ?? asText(block.newText) ?? [];
      }).join("\n");
      tool.output = toolText(content || update.rawOutput) ?? tool.output;
    }
  }
  return messages;
}

type AntigravityHub = Pick<AcpHub, "request" | "loadSession"> &
  Partial<Pick<AcpHub, "closeSession" | "setSessionPermissionMode" | "setDefaultPermissionMode" | "getSessionPermissionMode">>;

function nativeModeFor(mode: PermissionMode): string {
  switch (mode) {
    case "plan": return "plan";
    case "ask_all": return "default";
    case "ask_major": return "accept-edits";
    case "project":
    case "full":
      return "auto";
  }
}

export interface AntigravityChatsOptions {
  deckHome?: string;
  syntheticOptions?: boolean;
  command?: string;
  env?: Record<string, string>;
  /** Called when a background quota refresh finishes so clients can update live. */
  onQuotaChanged?: (quota: AgentQuotaInfo, sessionIds: string[]) => void;
}

const AGY_QUOTA_TTL_MS = 30_000;
/**
 * `agy usage --json` routinely takes 4–6 s (it queries the quota service),
 * while the default probe timeout is 3 s — a 3 s probe made the quota
 * disappear intermittently. Leave generous headroom.
 */
const AGY_QUOTA_PROBE_TIMEOUT_MS = 15_000;
/** Minimum gap between background quota refreshes triggered by forced options calls. */
const AGY_QUOTA_RETRY_MS = 5_000;

function shortAgyGroup(name: string): string {
  if (/gemini/i.test(name)) return "Gemini";
  if (/claude|gpt/i.test(name)) return "Claude/GPT";
  return name.slice(0, 18);
}

export function parseAntigravityUsage(raw: unknown): AgentQuotaInfo | undefined {
  const root = asRecord(raw);
  const data = asRecord(asRecord(root.command).data);
  const groups = asArray(data.groups).map(asRecord);
  if (groups.length === 0) return undefined;

  const windows: UsageLimitWindow[] = [];
  let groupsWithBuckets = 0;
  let exhaustedGroups = 0;

  for (const group of groups) {
    const rawName = asText(group.name) ?? "Модели";
    const groupLabel = shortAgyGroup(rawName);
    const buckets = asArray(group.buckets).map(asRecord);
    let groupWindows = 0;
    let groupExhausted = false;

    for (const bucket of buckets) {
      // A disabled bucket (e.g. the 5h window once the weekly limit is hit)
      // is not enforced by Antigravity, so do not show it as a live limit.
      if (bucket.disabled === true) continue;
      const rem = typeof bucket.remaining_fraction === "number" && Number.isFinite(bucket.remaining_fraction)
        ? bucket.remaining_fraction
        : undefined;
      if (rem === undefined) continue;
      const usedPercent = Math.max(0, Math.min(100, Math.round((1 - rem) * 100)));
      const winKey = asText(bucket.window);
      const winLabel = winKey === "5h" ? "5 ч" : winKey === "weekly" ? "Неделя" : asText(bucket.name) ?? "Лимит";
      const windowMinutes = winKey === "5h" ? 300 : winKey === "weekly" ? 10080 : undefined;
      const resetsAt = asText(bucket.reset_time) || undefined;
      if (usedPercent >= 100) groupExhausted = true;
      groupWindows++;
      windows.push({
        id: asText(bucket.id) ?? `${groupLabel}:${winKey ?? windows.length}`,
        group: groupLabel,
        label: `${groupLabel} · ${winLabel}`,
        usedPercent,
        ...(windowMinutes !== undefined ? { windowMinutes } : {}),
        ...(resetsAt ? { resetsAt } : {}),
      });
    }
    if (!groupWindows) continue;
    groupsWithBuckets++;
    if (groupExhausted) exhaustedGroups++;
  }

  if (windows.length === 0) return undefined;
  const exhausted = groupsWithBuckets > 0 && exhaustedGroups === groupsWithBuckets;
  const resetPool = windows.filter(w => w.usedPercent >= 100 && w.resetsAt);
  const resetsAt = (resetPool.length ? resetPool : windows.filter(w => Boolean(w.resetsAt)))
    .sort((a, b) => Date.parse(a.resetsAt!) - Date.parse(b.resetsAt!))[0]?.resetsAt;
  const summary = windows
    .map(w => `${w.label}: ${w.usedPercent}%`)
    .slice(0, 4)
    .join(" · ");

  return {
    exhausted,
    planType: "Antigravity",
    summary,
    ...(resetsAt ? { resetsAt } : {}),
    windows,
  };
}

export class AntigravityChats implements ChatProvider {
  private readonly cachedOptions = new Map<string, Pick<ChatNewResult, "models" | "configOptions">>();
  private latestOptions?: Pick<ChatNewResult, "models" | "configOptions">;
  private readonly sessionModes = new Map<string, PermissionMode>();
  private readonly pendingBranchPrefix = new Map<string, string>();
  private readonly deckHome: string;
  private readonly includeSynthetic: boolean;
  private readonly command?: string;
  private readonly env?: Record<string, string>;
  private readonly onQuotaChanged?: (quota: AgentQuotaInfo, sessionIds: string[]) => void;
  private readonly knownSessions = new Set<string>();
  private latestQuota?: AgentQuotaInfo;
  private quotaFetchedAt = 0;
  private quotaLastAttemptAt = 0;
  private quotaFetch?: Promise<AgentQuotaInfo | undefined>;

  constructor(
    private readonly hub: AntigravityHub,
    opts?: string | AntigravityChatsOptions,
  ) {
    if (typeof opts === "string") {
      this.deckHome = opts;
      this.includeSynthetic = false;
    } else {
      this.deckHome = opts?.deckHome ?? agentDeckHome();
      this.includeSynthetic = Boolean(opts?.syntheticOptions);
      this.command = opts?.command;
      this.env = opts?.env;
      this.onQuotaChanged = opts?.onQuotaChanged;
    }
    // Warm the quota cache as soon as the provider is created: the CLI call
    // takes several seconds and the first options/open request should not wait.
    if (this.command) void this.fetchQuota();
  }

  private fetchQuota(): Promise<AgentQuotaInfo | undefined> {
    if (!this.command) return Promise.resolve(undefined);
    if (this.quotaFetch) return this.quotaFetch;
    const command = this.command;
    const fetchPromise = (async () => {
      this.quotaLastAttemptAt = Date.now();
      try {
        const out = await probe(command, ["usage", "--json"], this.env, 8192, AGY_QUOTA_PROBE_TIMEOUT_MS);
        if (!out) return this.latestQuota;
        const start = out.indexOf("{");
        if (start < 0) return this.latestQuota;
        const parsed = parseAntigravityUsage(JSON.parse(out.slice(start)));
        if (parsed) {
          const changed = JSON.stringify(parsed) !== JSON.stringify(this.latestQuota);
          this.latestQuota = parsed;
          this.quotaFetchedAt = Date.now();
          if (changed && this.knownSessions.size > 0) {
            this.onQuotaChanged?.(parsed, [...this.knownSessions]);
          }
        }
      } catch {
        // Non-fatal: keep previous quota if CLI call fails.
      }
      return this.latestQuota;
    })().finally(() => {
      if (this.quotaFetch === fetchPromise) this.quotaFetch = undefined;
    });
    this.quotaFetch = fetchPromise;
    return fetchPromise;
  }

  private async refreshQuota(force = false): Promise<AgentQuotaInfo | undefined> {
    if (!this.command) return undefined;
    const now = Date.now();
    const fresh = Boolean(this.latestQuota) && now - this.quotaFetchedAt < AGY_QUOTA_TTL_MS;
    if (!force && fresh) return this.latestQuota;
    if (this.latestQuota) {
      // Serve the cached value immediately and refresh in the background.
      if (!this.quotaFetch && now - this.quotaLastAttemptAt >= AGY_QUOTA_RETRY_MS) void this.fetchQuota();
      return this.latestQuota;
    }
    return this.fetchQuota();
  }

  private defaultPermissionMode(): PermissionMode {
    const prefs = loadAgentPrefs(this.deckHome).antigravity;
    if (prefs?.autoApproveAll) return "full";
    return normalizePermissionMode(prefs?.permissionMode, "ask_major");
  }

  private currentPermissionMode(sessionId?: string): PermissionMode {
    if (sessionId) {
      const tracked = this.sessionModes.get(sessionId);
      if (tracked) return tracked;
      const fromHub = this.hub.getSessionPermissionMode?.(sessionId);
      if (fromHub) return fromHub;
    }
    return this.defaultPermissionMode();
  }

  private mergeOptions(
    sessionId: string | undefined,
    base?: Pick<ChatNewResult, "models" | "configOptions">,
  ): Pick<ChatNewResult, "models" | "configOptions"> {
    if (!this.includeSynthetic) return base ?? {};
    const mode = this.currentPermissionMode(sessionId);
    const nativeMode = nativeModeFor(mode);
    const baseList = (base?.configOptions ? [...base.configOptions] : []).filter(
      opt => asRecord(opt).id !== "permission_mode",
    ).map(opt => {
      const rec = asRecord(opt);
      if (rec.id === "mode" && !asText(rec.currentValue)) return { ...rec, currentValue: nativeMode };
      return opt;
    });
    baseList.push({
      id: "permission_mode",
      name: "Разрешения",
      category: "permission",
      type: "select",
      currentValue: mode,
      options: PERMISSION_MODE_OPTIONS.map(o => ({ value: o.value, name: o.name, description: o.description })),
    });
    return {
      models: base?.models,
      configOptions: baseList,
    };
  }

  private async syncNativeModeIfPresent(
    sessionId: string,
    mode: PermissionMode,
    configOptions?: unknown[],
  ): Promise<void> {
    const modeOpt = configOptions?.map(asRecord).find(o => o.id === "mode");
    if (!modeOpt) return;
    const target = nativeModeFor(mode);
    if (asText(modeOpt.currentValue) === target) return;
    await this.syncNativeMode(sessionId, mode);
  }

  private async syncNativeMode(sessionId: string, mode: PermissionMode): Promise<void> {
    await this.hub.request("session/set_config_option", {
      sessionId,
      configId: "mode",
      value: nativeModeFor(mode),
    }).catch(() => undefined);
  }

  promptPrefix(sessionId: string): string | undefined {
    const branchCtx = this.pendingBranchPrefix.get(sessionId);
    if (branchCtx) this.pendingBranchPrefix.delete(sessionId);
    const plan = this.currentPermissionMode(sessionId) === "plan" ? PLAN_MODE_PROMPT_PREFIX : "";
    const combined = `${plan}${branchCtx ?? ""}`;
    return combined || undefined;
  }

  async setPermissionMode(sessionId: string | undefined, mode: PermissionMode, all = false): Promise<void> {
    if (sessionId) {
      this.sessionModes.set(sessionId, mode);
      this.hub.setSessionPermissionMode?.(sessionId, mode);
    }
    if (all || !sessionId) {
      const prefs = loadAgentPrefs(this.deckHome);
      prefs.antigravity = { ...prefs.antigravity, permissionMode: mode, autoApproveAll: mode === "full" };
      saveAgentPrefs(prefs, this.deckHome);
      this.hub.setDefaultPermissionMode?.(mode);
    }
    if (sessionId) await this.syncNativeMode(sessionId, mode);
  }

  async options(forceQuota = false): Promise<{ configOptions?: unknown[]; models?: unknown; subagentSettings?: SubagentSettings; quota?: AgentQuotaInfo }> {
    const quota = await this.refreshQuota(forceQuota);
    return { ...this.mergeOptions(undefined, this.latestOptions), ...(quota ? { quota } : {}) };
  }

  async setSyntheticOption(sessionId: string, configId: string, value: string): Promise<{ configOptions: unknown[] } | undefined> {
    if (configId === "permission_mode") {
      if (!isPermissionMode(value)) throw new Error("Invalid permission mode");
      await this.setPermissionMode(sessionId, value, true);
      const cached = this.cachedOptions.get(sessionId) ?? this.latestOptions;
      return { configOptions: this.mergeOptions(sessionId, cached).configOptions ?? [] };
    }
    if (configId === "mode") {
      const res = await this.hub.request("session/set_config_option", { sessionId, configId, value });
      const next = sessionOptions(res);
      const base = next.configOptions?.length ? next : (this.cachedOptions.get(sessionId) ?? this.latestOptions);
      if (next.configOptions?.length) {
        this.cachedOptions.set(sessionId, next);
        this.latestOptions = next;
      }
      if (value === "plan") {
        await this.setPermissionMode(sessionId, "plan", false);
      } else if (value === "default") {
        await this.setPermissionMode(sessionId, "ask_all", false);
      } else if (value === "accept-edits") {
        await this.setPermissionMode(sessionId, "ask_major", false);
      }
      return { configOptions: this.mergeOptions(sessionId, base).configOptions ?? [] };
    }
    return undefined;
  }

  async list() {
    const chats = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    do {
      const result = asRecord(await this.hub.request("session/list", cursor ? { cursor } : {}));
      for (const session of asArray(result.sessions).map(asRecord)) {
        const id = asText(session.sessionId);
        const cwd = asText(session.cwd);
        if (!id || !cwd || seen.has(id)) continue;
        seen.add(id);
        chats.push({
          id, cwd, title: asText(session.title) || "Untitled chat", updatedAt: isoDate(session.updatedAt),
          source: "antigravity" as const, agentId: "antigravity",
          project: basename(cwd), projectPath: cwd, main: true,
        });
      }
      const next = asText(result.nextCursor);
      if (next === cursor) break;
      cursor = next;
    } while (cursor);
    return newestFirst(chats);
  }

  async open(sessionId: string): Promise<ChatOpenResult> {
    const chat = (await this.list()).find(summary => summary.id === sessionId);
    if (!chat) throw new Error("Antigravity chat was not found");
    this.knownSessions.add(sessionId);
    const mode = this.currentPermissionMode(sessionId);
    this.sessionModes.set(sessionId, mode);
    this.hub.setSessionPermissionMode?.(sessionId, mode);
    const { result, updates } = await this.hub.loadSession(sessionId, chat.cwd);
    const opts = sessionOptions(result);
    this.cachedOptions.set(sessionId, opts);
    if (opts.configOptions?.length) this.latestOptions = opts;
    if (loadAgentPrefs(this.deckHome).antigravity?.permissionMode || mode === "plan") {
      await this.syncNativeModeIfPresent(sessionId, mode, opts.configOptions);
    }
    const quota = await this.refreshQuota();
    return {
      sessionId, cwd: chat.cwd, title: chat.title,
      ...recentHistory(antigravityMessages(updates)),
      ...this.mergeOptions(sessionId, opts),
      ...(quota ? { quota } : {}),
      ...(this.includeSynthetic ? { permissionMode: mode, autoApprove: mode === "full" || undefined } : {}),
    };
  }

  async branch(req: ChatBranchRequest): Promise<ChatOpenResult> {
    const orig = await this.open(req.chatId);
    const sliced = sliceMessagesForBranch(orig.messages, req.messageText);
    const created = await this.new({ cwd: orig.cwd });
    const origModelOpt = (orig.configOptions ?? []).map(asRecord).find(o => o.id === "model" || o.category === "model");
    const origModelVal = asText(origModelOpt?.currentValue);
    if (origModelVal) {
      await this.hub.request("session/set_config_option", {
        sessionId: created.sessionId,
        configId: asText(origModelOpt?.id) ?? "model",
        value: origModelVal,
      }).catch(() => undefined);
    }
    const branchCtx = formatBranchContext(sliced, orig.title, req.quote);
    if (branchCtx) this.pendingBranchPrefix.set(created.sessionId, branchCtx);
    const quota = await this.refreshQuota();
    return {
      sessionId: created.sessionId,
      cwd: orig.cwd,
      title: `${orig.title || "Чат"} · ветка`,
      ...recentHistory(sliced),
      configOptions: created.configOptions ?? orig.configOptions,
      models: created.models ?? orig.models,
      ...(quota ? { quota } : {}),
      permissionMode: created.permissionMode ?? orig.permissionMode,
      autoApprove: created.autoApprove ?? orig.autoApprove,
      forkedFrom: req.chatId,
      ...(req.quote ? { seedQuote: req.quote } : {}),
      notice: "Создана ветка чата с контекстом до выбранного фрагмента.",
    };
  }

  async new({ cwd }: ChatNewRequest) {
    const created = newAcpSession(await this.hub.request("session/new", { cwd, mcpServers: [] }), cwd);
    this.knownSessions.add(created.sessionId);
    const opts = { models: created.models, configOptions: created.configOptions };
    this.cachedOptions.set(created.sessionId, opts);
    if (opts.configOptions?.length) this.latestOptions = opts;
    const mode = this.defaultPermissionMode();
    this.sessionModes.set(created.sessionId, mode);
    this.hub.setSessionPermissionMode?.(created.sessionId, mode);
    if (loadAgentPrefs(this.deckHome).antigravity?.permissionMode || mode === "plan") {
      await this.syncNativeModeIfPresent(created.sessionId, mode, opts.configOptions);
    }
    const quota = await this.refreshQuota();
    return {
      ...created,
      ...this.mergeOptions(created.sessionId, opts),
      ...(quota ? { quota } : {}),
      ...(this.includeSynthetic ? { permissionMode: mode, autoApprove: mode === "full" || undefined } : {}),
    };
  }
}