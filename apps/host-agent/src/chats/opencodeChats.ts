import { isPermissionMode, type AcpHub } from "@agentdeck/acp-bridge";
import type {
  ChatBranchRequest, ChatNewRequest, ChatNewResult, ChatOpenResult, PermissionMode, SubagentSettings,
} from "@agentdeck/protocol";
import { basename } from "node:path";
import { agentDeckHome, loadAgentPrefs, normalizePermissionMode, saveAgentPrefs } from "../config.ts";
import { antigravityMessages } from "./antigravityChats.ts";
import {
  asArray, asRecord, asText, formatBranchContext, isoDate, isTemporaryCwd, newAcpSession, newestFirst,
  PERMISSION_MODE_OPTIONS, recentHistory, sessionOptions, sliceMessagesForBranch, type ChatProvider,
} from "./types.ts";

type OpencodeHub = Pick<AcpHub, "request" | "loadSession"> &
  Partial<Pick<AcpHub, "closeSession" | "setSessionPermissionMode" | "setDefaultPermissionMode" | "getSessionPermissionMode">>;

function nativeModeFor(mode: PermissionMode): "plan" | "build" {
  return mode === "plan" ? "plan" : "build";
}

export interface OpencodeChatsOptions {
  deckHome?: string;
  syntheticOptions?: boolean;
}

/**
 * OpenCode chat provider backed by `opencode acp`.
 *
 * OpenCode exposes ACP session/list + session/load (history replay), session/new
 * with model/effort/mode config options, session/fork, and normal prompt updates.
 * Permission modes are enforced by AcpHub; only the native plan/build agent mode
 * is mirrored to OpenCode.
 */
export class OpencodeChats implements ChatProvider {
  private readonly cachedOptions = new Map<string, Pick<ChatNewResult, "models" | "configOptions">>();
  private latestOptions?: Pick<ChatNewResult, "models" | "configOptions">;
  private readonly sessionModes = new Map<string, PermissionMode>();
  private readonly pendingBranchPrefix = new Map<string, string>();
  private readonly deckHome: string;
  private readonly includeSynthetic: boolean;

  constructor(
    private readonly hub: OpencodeHub,
    opts?: string | OpencodeChatsOptions,
  ) {
    if (typeof opts === "string") {
      this.deckHome = opts;
      this.includeSynthetic = false;
    } else {
      this.deckHome = opts?.deckHome ?? agentDeckHome();
      this.includeSynthetic = Boolean(opts?.syntheticOptions ?? true);
    }
  }

  private defaultPermissionMode(): PermissionMode {
    const prefs = loadAgentPrefs(this.deckHome).opencode;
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
    const fallback = base ?? this.latestOptions;
    if (!this.includeSynthetic) return fallback ?? {};
    const mode = this.currentPermissionMode(sessionId);
    const baseList = (fallback?.configOptions ? [...fallback.configOptions] : []).filter(
      opt => asRecord(opt).id !== "permission_mode",
    );
    baseList.push({
      id: "permission_mode",
      name: "Разрешения",
      category: "permission",
      type: "select",
      currentValue: mode,
      options: PERMISSION_MODE_OPTIONS.map(o => ({ value: o.value, name: o.name, description: o.description })),
    });
    return { models: fallback?.models, configOptions: baseList };
  }

  private patchCachedMode(sessionId: string, mode: PermissionMode): void {
    const target = nativeModeFor(mode);
    const patch = (base?: Pick<ChatNewResult, "models" | "configOptions">) => {
      if (!base?.configOptions) return base;
      return {
        ...base,
        configOptions: base.configOptions.map(opt => asRecord(opt).id === "mode"
          ? { ...asRecord(opt), currentValue: target }
          : opt),
      };
    };
    const cached = this.cachedOptions.get(sessionId);
    if (cached) this.cachedOptions.set(sessionId, patch(cached) ?? cached);
    if (this.latestOptions) this.latestOptions = patch(this.latestOptions) ?? this.latestOptions;
  }

  private async syncNativeModeIfPresent(sessionId: string, mode: PermissionMode, configOptions?: unknown[]): Promise<void> {
    const modeOpt = configOptions?.map(asRecord).find(o => o.id === "mode");
    if (!modeOpt) return;
    const target = nativeModeFor(mode);
    if (asText(modeOpt.currentValue) === target) return;
    await this.syncNativeMode(sessionId, mode);
  }

  private async syncNativeMode(sessionId: string, mode: PermissionMode): Promise<void> {
    try {
      await this.hub.request("session/set_config_option", {
        sessionId,
        configId: "mode",
        value: nativeModeFor(mode),
      });
      this.patchCachedMode(sessionId, mode);
    } catch {
      // The session may not be active yet; permission-mode tracking is still updated in memory.
    }
  }

  promptPrefix(sessionId: string): string | undefined {
    const branchCtx = this.pendingBranchPrefix.get(sessionId);
    if (branchCtx) this.pendingBranchPrefix.delete(sessionId);
    const plan = this.currentPermissionMode(sessionId) === "plan" ? PLAN_MODE_PREFIX : "";
    return branchCtx ? `${plan}${branchCtx}` : (plan || undefined);
  }

  async setPermissionMode(sessionId: string | undefined, mode: PermissionMode, all = false): Promise<void> {
    if (sessionId) {
      this.sessionModes.set(sessionId, mode);
      this.hub.setSessionPermissionMode?.(sessionId, mode);
    }
    if (all || !sessionId) {
      const prefs = loadAgentPrefs(this.deckHome);
      prefs.opencode = { ...prefs.opencode, permissionMode: mode, autoApproveAll: mode === "full" };
      saveAgentPrefs(prefs, this.deckHome);
      this.hub.setDefaultPermissionMode?.(mode);
    }
    if (sessionId) await this.syncNativeMode(sessionId, mode);
  }

  async options(): Promise<{ configOptions?: unknown[]; models?: unknown; subagentSettings?: SubagentSettings }> {
    return this.mergeOptions(undefined, this.latestOptions);
  }

  async setSyntheticOption(sessionId: string, configId: string, value: string): Promise<{ configOptions: unknown[] } | undefined> {
    if (configId === "permission_mode") {
      if (!isPermissionMode(value)) throw new Error("Invalid permission mode");
      await this.setPermissionMode(sessionId, value, true);
      const cached = this.cachedOptions.get(sessionId) ?? this.latestOptions;
      return { configOptions: this.mergeOptions(sessionId, cached).configOptions ?? [] };
    }
    const res = await this.hub.request("session/set_config_option", { sessionId, configId, value });
    const next = sessionOptions(res);
    if (next.configOptions?.length) {
      const base = { ...this.cachedOptions.get(sessionId), ...next };
      this.cachedOptions.set(sessionId, base);
      this.latestOptions = { ...this.latestOptions, ...next };
    }
    if (configId === "mode") {
      if (value === "plan") {
        this.sessionModes.set(sessionId, "plan");
        this.hub.setSessionPermissionMode?.(sessionId, "plan");
      } else if (value === "build" && this.currentPermissionMode(sessionId) === "plan") {
        this.sessionModes.set(sessionId, "ask_major");
        this.hub.setSessionPermissionMode?.(sessionId, "ask_major");
      }
    }
    const base = next.configOptions?.length ? next : (this.cachedOptions.get(sessionId) ?? this.latestOptions);
    return { configOptions: this.mergeOptions(sessionId, base).configOptions ?? [] };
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
        if (!id || !cwd || seen.has(id) || isTemporaryCwd(cwd)) continue;
        seen.add(id);
        chats.push({
          id, cwd, title: asText(session.title) || "Untitled chat", updatedAt: isoDate(session.updatedAt),
          source: "opencode" as const, agentId: "opencode",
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
    if (!chat) throw new Error("OpenCode chat was not found");
    const prefs = loadAgentPrefs(this.deckHome).opencode;
    let mode: PermissionMode = prefs?.autoApproveAll ? "full" : prefs?.permissionMode
      ? normalizePermissionMode(prefs.permissionMode, "ask_major")
      : "ask_major";
    this.hub.setSessionPermissionMode?.(sessionId, mode);
    const { result, updates } = await this.hub.loadSession(sessionId, chat.cwd);
    const opts = sessionOptions(result);
    const nativeMode = asText(asRecord((opts.configOptions ?? []).map(asRecord).find(o => o.id === "mode"))?.currentValue);
    if (!prefs?.permissionMode && !prefs?.autoApproveAll && nativeMode === "plan") mode = "plan";
    this.sessionModes.set(sessionId, mode);
    this.hub.setSessionPermissionMode?.(sessionId, mode);
    this.cachedOptions.set(sessionId, opts);
    if (opts.configOptions?.length) this.latestOptions = opts;
    if (prefs?.permissionMode || prefs?.autoApproveAll || mode === "plan") {
      await this.syncNativeModeIfPresent(sessionId, mode, opts.configOptions);
      this.patchCachedMode(sessionId, mode);
    }
    const merged = this.mergeOptions(sessionId, opts);
    return {
      sessionId, cwd: chat.cwd, title: chat.title,
      ...recentHistory(antigravityMessages(updates)),
      ...merged,
      ...(this.includeSynthetic ? { permissionMode: mode, autoApprove: mode === "full" || undefined } : {}),
    };
  }

  async fork(chatId: string): Promise<ChatOpenResult> {
    const orig = await this.open(chatId);
    const forked = asRecord(await this.hub.request("session/fork", { sessionId: chatId, cwd: orig.cwd, mcpServers: [] }));
    const sessionId = asText(forked.sessionId);
    if (!sessionId) throw new Error("OpenCode did not return a forked session");
    const loaded = await this.hub.loadSession(sessionId, orig.cwd);
    const opts = sessionOptions(loaded.result);
    this.cachedOptions.set(sessionId, opts);
    if (opts.configOptions?.length) this.latestOptions = opts;
    const mode = this.currentPermissionMode(chatId);
    this.sessionModes.set(sessionId, mode);
    this.hub.setSessionPermissionMode?.(sessionId, mode);
    if (loadAgentPrefs(this.deckHome).opencode?.permissionMode || mode === "plan") {
      await this.syncNativeModeIfPresent(sessionId, mode, opts.configOptions);
    }
    const messages = loaded.updates.length ? antigravityMessages(loaded.updates) : orig.messages;
    return {
      ...orig,
      sessionId,
      title: `${orig.title || "Чат"} · копия`,
      ...recentHistory(messages),
      ...this.mergeOptions(sessionId, opts),
      ...(this.includeSynthetic ? { permissionMode: mode, autoApprove: mode === "full" || undefined } : {}),
      forkedFrom: chatId,
      notice: "Создана копия чата OpenCode.",
    };
  }

  async branch(req: ChatBranchRequest): Promise<ChatOpenResult> {
    const orig = await this.open(req.chatId);
    const sliced = sliceMessagesForBranch(orig.messages, req.messageText);
    const created = await this.new({ cwd: orig.cwd });
    const modelOpt = (orig.configOptions ?? []).map(asRecord).find(o => o.id === "model" || o.category === "model");
    const modelVal = asText(modelOpt?.currentValue);
    if (modelVal) {
      await this.hub.request("session/set_config_option", {
        sessionId: created.sessionId, configId: asText(modelOpt?.id) ?? "model", value: modelVal,
      }).catch(() => undefined);
    }
    const branchCtx = formatBranchContext(sliced, orig.title, req.quote);
    if (branchCtx) this.pendingBranchPrefix.set(created.sessionId, branchCtx);
    return {
      ...created,
      cwd: orig.cwd,
      title: `${orig.title || "Чат"} · ветка`,
      ...recentHistory(sliced),
      forkedFrom: req.chatId,
      ...(req.quote ? { seedQuote: req.quote } : {}),
      notice: "Создана ветка чата с контекстом до выбранного фрагмента.",
    };
  }

  async new(req: ChatNewRequest): Promise<ChatNewResult> {
    const created = newAcpSession(await this.hub.request("session/new", { cwd: req.cwd, mcpServers: [] }), req.cwd);
    const opts: Pick<ChatNewResult, "models" | "configOptions"> = { models: created.models, configOptions: created.configOptions };
    this.cachedOptions.set(created.sessionId, opts);
    if (opts.configOptions?.length) this.latestOptions = opts;
    if (req.model) {
      try {
        const res = await this.hub.request("session/set_config_option", {
          sessionId: created.sessionId, configId: "model", value: req.model,
        });
        const next = sessionOptions(res);
        if (next.configOptions?.length) {
          this.cachedOptions.set(created.sessionId, next);
          this.latestOptions = { ...this.latestOptions, ...next };
        }
      } catch {
        // Unknown model value: keep the default the agent selected.
      }
    }
    const mode = this.defaultPermissionMode();
    this.sessionModes.set(created.sessionId, mode);
    this.hub.setSessionPermissionMode?.(created.sessionId, mode);
    if (loadAgentPrefs(this.deckHome).opencode?.permissionMode || loadAgentPrefs(this.deckHome).opencode?.autoApproveAll || mode === "plan") {
      await this.syncNativeModeIfPresent(created.sessionId, mode, this.cachedOptions.get(created.sessionId)?.configOptions ?? opts.configOptions);
    }
    return {
      ...created,
      ...this.mergeOptions(created.sessionId, this.cachedOptions.get(created.sessionId) ?? opts),
      ...(this.includeSynthetic ? { permissionMode: mode, autoApprove: mode === "full" || undefined } : {}),
    };
  }
}

const PLAN_MODE_PREFIX = "[Режим плана: сначала исследуй проект и составь подробный пошаговый план. Не изменяй файлы и не выполняй модифицирующие команды без явного подтверждения пользователя.]\n\n";
