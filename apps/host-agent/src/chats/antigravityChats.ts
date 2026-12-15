import { isPermissionMode, type AcpHub, type AcpSessionUpdateParams } from "@agentdeck/acp-bridge";
import type {
  ChatMessage, ChatNewRequest, ChatNewResult, ChatOpenResult, ChatToolCall, PermissionMode, SubagentSettings,
} from "@agentdeck/protocol";
import { basename } from "node:path";
import { agentDeckHome, loadAgentPrefs, normalizePermissionMode, saveAgentPrefs } from "../config.ts";
import {
  asArray, asRecord, asText, isoDate, newAcpSession, newestFirst, PERMISSION_MODE_OPTIONS,
  PLAN_MODE_PROMPT_PREFIX, recentHistory, sessionOptions, toolText, type ChatProvider,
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
}

export class AntigravityChats implements ChatProvider {
  private readonly cachedOptions = new Map<string, Pick<ChatNewResult, "models" | "configOptions">>();
  private latestOptions?: Pick<ChatNewResult, "models" | "configOptions">;
  private readonly sessionModes = new Map<string, PermissionMode>();
  private readonly deckHome: string;
  private readonly includeSynthetic: boolean;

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
    }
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
    return this.currentPermissionMode(sessionId) === "plan" ? PLAN_MODE_PROMPT_PREFIX : undefined;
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
    return {
      sessionId, cwd: chat.cwd, title: chat.title,
      ...recentHistory(antigravityMessages(updates)),
      ...this.mergeOptions(sessionId, opts),
      ...(this.includeSynthetic ? { permissionMode: mode, autoApprove: mode === "full" || undefined } : {}),
    };
  }

  async new({ cwd }: ChatNewRequest) {
    const created = newAcpSession(await this.hub.request("session/new", { cwd, mcpServers: [] }), cwd);
    const opts = { models: created.models, configOptions: created.configOptions };
    this.cachedOptions.set(created.sessionId, opts);
    if (opts.configOptions?.length) this.latestOptions = opts;
    const mode = this.defaultPermissionMode();
    this.sessionModes.set(created.sessionId, mode);
    this.hub.setSessionPermissionMode?.(created.sessionId, mode);
    if (loadAgentPrefs(this.deckHome).antigravity?.permissionMode || mode === "plan") {
      await this.syncNativeModeIfPresent(created.sessionId, mode, opts.configOptions);
    }
    return {
      ...created,
      ...this.mergeOptions(created.sessionId, opts),
      ...(this.includeSynthetic ? { permissionMode: mode, autoApprove: mode === "full" || undefined } : {}),
    };
  }
}