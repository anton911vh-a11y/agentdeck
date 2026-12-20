import { join } from "node:path";
import type { AcpChannel, AcpHub, HubOptions, HubState, Logger } from "@agentdeck/acp-bridge";
import { randomId, type AgentQuotaInfo, type AgentStatus, type TunnelFrame } from "@agentdeck/protocol";
import type { Agent } from "./agentRegistry.ts";
import { loadAgentPrefs, normalizePermissionMode, saveAgentPrefs } from "./config.ts";
import { dshAcpArgs, dshBaseArgs, dshEnvironment } from "./dshAgent.ts";
import { AntigravityChats } from "./chats/antigravityChats.ts";
import { stageAttachments } from "./chats/attachments.ts";
import { receiveChatFrame } from "./chats/chatService.ts";
import { ClaudeChats } from "./chats/claudeChats.ts";
import { CodexChats } from "./chats/codexChats.ts";
import { DshChats } from "./chats/dshChats.ts";
import type { AutoContinueManager } from "./chats/autoContinue.ts";
import { OpencodeChats } from "./chats/opencodeChats.ts";
import { MultiToolChats } from "./chats/multitoolChats.ts";
import { ZCodeChats } from "./chats/zcodeChats.ts";
import { ChatLabelStore } from "./chats/chatLabels.ts";
import { asArray, asRecord, asText, type ChatProvider, type CustomChatBackend } from "./chats/types.ts";
import { HostError, validateCwd } from "./util.ts";

type ManagedHub = Pick<AcpHub, "receive" | "attach" | "detach" | "start" | "stop" | "listSessions" | "transcript" |
  "request" | "resumeSession" | "loadSession" | "isSessionActive"> &
  Partial<Pick<AcpHub, "closeSession" | "setSessionAutoApprove" | "isSessionAutoApprove" |
    "setSessionPermissionMode" | "setDefaultPermissionMode" | "getSessionPermissionMode" |
    "agentPid" | "hasActiveWork">>;
export type HubFactory = (options: HubOptions) => ManagedHub | Promise<ManagedHub>;

export interface AgentNotificationEvent {
  agentId: string;
  agentName: string;
  kind: "done" | "error" | "permission";
  sessionId?: string;
  title: string;
  body?: string;
}

const defaultFactory: HubFactory = async options => {
  const { AcpHub } = await import("@agentdeck/acp-bridge");
  return new AcpHub(options);
};

const statuses: Record<HubState, AgentStatus> = {
  idle: "stopped", starting: "starting", ready: "running", error: "error", exited: "stopped",
};

interface Binding {
  agentId: string;
  hub?: ManagedHub;
  provider?: ChatProvider;
  dsh?: DshChats;
  backend?: CustomChatBackend;
  channel?: AcpChannel;
  pending: string[];
  ready: boolean;
}

interface ActiveTaskRun {
  taskId: string;
  agentId: string;
  sessionId?: string;
  cancelled: boolean;
  onChunk: (text: string) => void;
  cancel: () => Promise<void>;
}

export class AcpManager {
  private readonly hubs = new Map<string, Promise<ManagedHub>>();
  private readonly providers = new Map<string, ChatProvider>();
  private readonly backends = new Map<string, CustomChatBackend>();
  private readonly channels = new Map<string, Binding>();
  private readonly attaching = new Map<string, Promise<void>>();
  private readonly activeTasks = new Map<string, ActiveTaskRun>();
  private dshIdleTimer?: NodeJS.Timeout;
  private codexIdleTimer?: NodeJS.Timeout;
  private closing = false;
  private autoContinue?: AutoContinueManager;
  private readonly labels: ChatLabelStore;
  private readonly busySessions = new Set<string>();
  private readonly busyAt = new Map<string, number>();
  private readonly streamedText = new Map<string, string>();
  private readonly sessionCwds = new Map<string, string>();

  constructor(
    private readonly home: string,
    private readonly workspaces: string[],
    private readonly status: (id: string, status: AgentStatus, error?: string) => void,
    private readonly logger?: Logger,
    private readonly factory: HubFactory = defaultFactory,
    private readonly onNotification?: (event: AgentNotificationEvent) => void,
    private readonly stopDshWeb?: () => Promise<void> | void,
  ) {
    this.labels = new ChatLabelStore(home);
  }

  updateWorkspaces(workspaces: string[]): void {
    this.workspaces.splice(0, this.workspaces.length, ...workspaces);
  }

  setAutoContinue(manager: AutoContinueManager | undefined): void {
    this.autoContinue = manager;
  }

  private sessionKey(agentId: string, sessionId: string): string {
    return agentId + ":" + sessionId;
  }

  private recordStream(agentId: string, sessionId: string, update: Record<string, unknown>): void {
    if (update.sessionUpdate !== "agent_message_chunk") return;
    const text = asText(asRecord(update.content).text) ?? "";
    if (!text) return;
    this.streamedText.set(this.sessionKey(agentId, sessionId), (this.streamedText.get(this.sessionKey(agentId, sessionId)) ?? "") + text);
    for (const run of this.activeTasks.values()) {
      if (run.agentId === agentId && run.sessionId === sessionId) run.onChunk(text);
    }
  }

  hasTask(taskId: string): boolean {
    return this.activeTasks.has(taskId);
  }

  async cancelTask(taskId: string): Promise<{ ok: boolean }> {
    const run = this.activeTasks.get(taskId);
    if (!run) throw new HostError("not-found", "Task not found");
    run.cancelled = true;
    await run.cancel();
    return { ok: true };
  }

  async runTask(
    agent: Agent,
    prompt: string,
    cwd: string,
    model: string | undefined,
    emit: (topic: string, payload: unknown) => void,
  ): Promise<{ taskId: string }> {
    const resolvedCwd = await validateCwd(cwd, this.workspaces);
    if (this.closing) throw new HostError("host-offline", "Host is shutting down");
    const usesBackend = (agent.info.id === "codex" || agent.info.id === "claude" || agent.info.id === "multitool" || agent.info.id === "zcode")
      && agent.info.capabilities.chat === true;
    if (!usesBackend && agent.info.kind !== "acp") {
      throw new HostError("bad-request", `${agent.info.name} не поддерживает запуск задач`);
    }
    const taskId = randomId("t");
    const run: ActiveTaskRun = {
      taskId,
      agentId: agent.info.id,
      cancelled: false,
      onChunk: text => emit("task.output", { taskId, stream: "stdout", data: Buffer.from(text, "utf8").toString("base64") }),
      cancel: async () => {},
    };
    this.activeTasks.set(taskId, run);
    setImmediate(() => {
      emit("task.status", { taskId, status: "running", exitCode: null });
      void (async () => {
        try {
          if (usesBackend) {
            const backend = this.customBackend(agent);
            await backend.initialize();
            if (run.cancelled) throw new HostError("cancelled", "Задача отменена");
            const created = await backend.new({ cwd: resolvedCwd, ...(model ? { model } : {}) });
            const sessionId = created.sessionId;
            run.sessionId = sessionId;
            run.cancel = async () => { await backend.cancel(sessionId).catch(() => {}); };
            backend.setPermissionMode?.(sessionId, "project");
            if (run.cancelled) throw new HostError("cancelled", "Задача отменена");
            const result = await backend.prompt(sessionId, [{ type: "text", text: prompt }]);
            const status = run.cancelled || result.stopReason === "cancelled"
              ? "cancelled"
              : result.stopReason === "error" ? "error" : "done";
            if (status === "error" && result.error) {
              emit("task.output", { taskId, stream: "stderr", data: Buffer.from(result.error + "\n", "utf8").toString("base64") });
            }
            emit("task.status", { taskId, status, exitCode: status === "done" ? 0 : 1 });
          } else {
            const hub = await this.hub(agent);
            if (run.cancelled) throw new HostError("cancelled", "Задача отменена");
            const created = asRecord(await hub.request("session/new", { cwd: resolvedCwd, ...(model ? { model } : {}) }));
            const sessionId = asText(created.sessionId);
            if (!sessionId) throw new HostError("agent-error", "ACP agent did not return a sessionId");
            run.sessionId = sessionId;
            run.cancel = async () => { await hub.request("session/cancel", { sessionId }).catch(() => {}); };
            hub.setSessionPermissionMode?.(sessionId, "project");
            if (model) {
              await hub.request("session/set_config_option", { sessionId, configId: "model", value: model }).catch(() => {});
            }
            if (run.cancelled) throw new HostError("cancelled", "Задача отменена");
            const result = asRecord(await hub.request("session/prompt", { sessionId, prompt: [{ type: "text", text: prompt }] }));
            const stopReason = asText(result.stopReason);
            const status = run.cancelled || stopReason === "cancelled"
              ? "cancelled"
              : stopReason === "error" ? "error" : "done";
            emit("task.status", { taskId, status, exitCode: status === "done" ? 0 : 1 });
          }
        } catch (error) {
          const cancelled = run.cancelled || (error instanceof HostError && error.code === "cancelled");
          if (!cancelled) {
            const message = error instanceof Error ? error.message : String(error);
            emit("task.output", { taskId, stream: "stderr", data: Buffer.from(message + "\n", "utf8").toString("base64") });
          }
          emit("task.status", { taskId, status: cancelled ? "cancelled" : "error", exitCode: cancelled ? null : 1 });
        } finally {
          this.activeTasks.delete(taskId);
        }
      })();
    });
    return { taskId };
  }

  isSessionBusy(agentId: string, sessionId: string): boolean {
    const key = this.sessionKey(agentId, sessionId);
    if (!this.busySessions.has(key)) return false;
    const since = this.busyAt.get(key) ?? 0;
    if (Date.now() - since > 30 * 60_000) {
      this.busySessions.delete(key); this.busyAt.delete(key);
      return false;
    }
    return true;
  }

  private async sessionCwd(agent: Agent, sessionId: string): Promise<string | undefined> {
    const known = this.sessionCwds.get(sessionId);
    if (known) return known;
    try {
      const list = await this.providers.get(agent.info.id)?.list?.();
      const found = list?.find(chat => chat.id === sessionId)?.cwd;
      if (found) { this.sessionCwds.set(sessionId, found); return found; }
    } catch { /* fall through */ }
    return agent.info.cwd ?? this.workspaces[0];
  }

  private async finishTurn(agent: Agent, sessionId: string, stopReason: string, errorText?: string): Promise<void> {
    const id = agent.info.id;
    const key = this.sessionKey(id, sessionId);
    const streamedText = this.streamedText.get(key) ?? "";
    this.streamedText.delete(key);
    this.busySessions.delete(key);
    this.busyAt.delete(key);
    let quota: AgentQuotaInfo | undefined;
    try { quota = await this.quota(agent, true); } catch { /* quota is optional */ }
    const cwd = await this.sessionCwd(agent, sessionId);
    if (cwd) this.sessionCwds.set(sessionId, cwd);
    try {
      await this.autoContinue?.onTurnFinished({ agentId: id, sessionId, cwd, stopReason, errorText, streamedText, quota });
    } catch (error) {
      this.logger?.warn("autoContinue onTurnFinished failed", error instanceof Error ? error.message : String(error));
    }
  }

  async quota(agent: Agent, force = false): Promise<AgentQuotaInfo | undefined> {
    const id = agent.info.id;
    try {
      if (id === "codex" || id === "claude" || id === "multitool" || id === "zcode") {
        const opts = await this.customBackend(agent).options?.(force);
        return opts?.quota;
      }
      return (await this.providers.get(id)?.options?.(force))?.quota;
    } catch {
      return undefined;
    }
  }

  async runResumePrompt(agent: Agent, sessionId: string, cwd: string | undefined, promptText: string): Promise<void> {
    const id = agent.info.id;
    const key = this.sessionKey(id, sessionId);
    this.busySessions.add(key);
    this.busyAt.set(key, Date.now());
    this.streamedText.delete(key);
    if (cwd) this.sessionCwds.set(sessionId, cwd);
    if (id === "codex" || id === "claude" || id === "multitool" || id === "zcode") {
      await this.customBackend(agent).prompt(sessionId, [{ type: "text", text: promptText }]);
      return;
    }
    const hub = await this.hub(agent);
    const targetCwd = cwd ?? agent.info.cwd ?? this.workspaces[0];
    if (!hub.isSessionActive(sessionId) && targetCwd) {
      try { await hub.loadSession(sessionId, targetCwd); } catch (error) { this.logger?.warn("Could not load session before auto-continue", error instanceof Error ? error.message : String(error)); }
    }
    await hub.request("session/prompt", { sessionId, prompt: [{ type: "text", text: promptText }] });
  }

  publishQuota(agentId: string, sessionId: string | undefined, quota: AgentQuotaInfo): void {
    const data = JSON.stringify({
      jsonrpc: "2.0", method: "session/update",
      params: { sessionId, update: { sessionUpdate: "quota_update", quota } },
    });
    for (const binding of this.channels.values()) {
      if (binding.agentId !== agentId) continue;
      if (sessionId && binding.ready) binding.channel?.json(data);
    }
  }

  publishUserMessage(agentId: string, sessionId: string, promptText: string): void {
    const data = JSON.stringify({
      jsonrpc: "2.0", method: "session/update",
      params: { sessionId, update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: promptText } } },
    });
    for (const binding of this.channels.values()) {
      if (binding.agentId === agentId && binding.ready) binding.channel?.json(data);
    }
  }

  private async handleAutoContinueRpc(binding: Binding, message: Record<string, unknown>): Promise<void> {
    const id = message.id;
    const params = asRecord(message.params);
    const sessionId = asText(params.sessionId);
    try {
      if (!this.autoContinue) throw new HostError("not-found", "Auto-continue is unavailable");
      if (params.action === "cancel") {
        if (!sessionId) throw new HostError("bad-request", "sessionId is required");
        await this.autoContinue.cancelEntry(binding.agentId, sessionId);
      } else if (params.action === "resume") {
        if (!sessionId) throw new HostError("bad-request", "sessionId is required");
        void this.autoContinue.resumeNow(binding.agentId, sessionId, asText(params.cwd)).catch((error: unknown) => {
          this.logger?.warn("Could not resume auto-continue manually", error instanceof Error ? error.message : String(error));
        });
      } else if (typeof params.enabled === "boolean") {
        await this.autoContinue.setEnabled(binding.agentId, params.enabled);
      } else {
        throw new HostError("bad-request", "Expected enabled, cancel or resume");
      }
      binding.channel?.json(JSON.stringify({ jsonrpc: "2.0", id, result: { ok: true, enabled: this.autoContinue.isEnabled(binding.agentId) } }));
    } catch (error) {
      const code = error instanceof HostError && error.code === "bad-request" ? -32602 : -32000;
      binding.channel?.json(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message: error instanceof Error ? error.message : String(error) } }));
    }
  }

  async open(agent: Agent, channelId: string, send: (frame: TunnelFrame) => void): Promise<void> {
    if (this.closing) throw new HostError("host-offline", "Host is shutting down");
    const usesBackend = (agent.info.id === "codex" || agent.info.id === "claude" || agent.info.id === "multitool" || agent.info.id === "zcode") && agent.info.capabilities.chat === true;
    if (!usesBackend && agent.info.kind !== "acp") throw new HostError("bad-request", "Agent does not support ACP");
    if (this.channels.has(channelId)) throw new HostError("conflict", "ACP channel already exists");
    const binding: Binding = { agentId: agent.info.id, pending: [], ready: false };
    this.channels.set(channelId, binding);
    const previous = this.attaching.get(channelId);
    const current = () => this.channels.get(channelId) === binding;
    const attaching = (async () => {
      if (previous) await previous.catch(() => {});
      if (!current()) return;
      const channel: AcpChannel = {
        id: channelId,
        json: data => {
          if (!current()) return;
          if (!binding.ready) binding.pending.push(data);
          else send({ type: "acp.frame", channelId, data });
        },
        closed: () => {
          if (!current() || !binding.ready) return;
          this.channels.delete(channelId);
          send({ type: "acp.close", channelId });
        },
      };
      binding.channel = channel;
      if (agent.info.id === "codex" && this.codexIdleTimer) {
        clearTimeout(this.codexIdleTimer);
        this.codexIdleTimer = undefined;
      }
      if (usesBackend) {
        binding.provider = binding.backend = this.customBackend(agent);
        for (const perm of binding.backend.pendingPermissions?.() ?? []) {
          binding.pending.push(JSON.stringify({
            jsonrpc: "2.0",
            id: perm.id,
            method: "session/request_permission",
            params: perm.params,
          }));
        }
      } else {
        if (agent.info.id === "dsh" && this.dshIdleTimer) {
          clearTimeout(this.dshIdleTimer);
          this.dshIdleTimer = undefined;
        }
        const hub = await this.hub(agent);
        if (!current()) return;
        binding.hub = hub;
        if (agent.info.capabilities.chat) {
          if (agent.info.id === "dsh") {
            const prefs = loadAgentPrefs(this.home).dsh;
            const defaultMode = prefs?.autoApproveAll ? "full" : normalizePermissionMode(prefs?.permissionMode, "ask_major");
            hub.setDefaultPermissionMode?.(defaultMode);
            let dshProvider = this.providers.get("dsh") as DshChats | undefined;
            if (!dshProvider) {
              dshProvider = new DshChats(hub, agent.env?.DSH_HOME, {
                deckHome: this.home,
                syntheticOptions: true,
                stopWebUi: () => this.stopDshWeb?.(),
                agentPid: () => hub.agentPid,
                onSubagentPrefsChanged: async () => {
                  agent.args = [...dshBaseArgs(agent.command), ...(await dshAcpArgs(agent.command, this.home, agent.env?.DSH_HOME))];
                  agent.env = { ...agent.env, ...dshEnvironment(agent.command, this.home) };
                  await this.stop(agent.info.id);
                },
                onPermissionModeChanged: async mode => {
                  agent.env = { ...agent.env, ...dshEnvironment(agent.command, this.home), DSH_PERMISSION_MODE: mode === "full" ? "danger-full-access" : "workspace-write" };
                },
              });
              this.providers.set("dsh", dshProvider);
            }
            binding.dsh = dshProvider;
            binding.provider = dshProvider;
          }
          if (agent.info.id === "antigravity") {
            const prefs = loadAgentPrefs(this.home).antigravity;
            const defaultMode = prefs?.autoApproveAll ? "full" : normalizePermissionMode(prefs?.permissionMode, "ask_major");
            hub.setDefaultPermissionMode?.(defaultMode);
            let agyProvider = this.providers.get("antigravity");
            if (!agyProvider) {
              agyProvider = new AntigravityChats(hub, {
                deckHome: this.home,
                syntheticOptions: true,
                command: agent.command,
                env: agent.env,
                onQuotaChanged: (quota, sessionIds) => {
                  for (const sessionId of sessionIds) {
                    const decorated = this.autoContinue?.decorateQuota("antigravity", sessionId, quota, true) ?? quota;
                    this.publishQuota("antigravity", sessionId, decorated);
                  }
                },
              });
              this.providers.set("antigravity", agyProvider);
            }
            binding.provider = agyProvider;
          }
          if (agent.info.id === "opencode") {
            const prefs = loadAgentPrefs(this.home).opencode;
            const defaultMode = prefs?.autoApproveAll ? "full" : normalizePermissionMode(prefs?.permissionMode, "ask_major");
            hub.setDefaultPermissionMode?.(defaultMode);
            let ocProvider = this.providers.get("opencode") as OpencodeChats | undefined;
            if (!ocProvider) {
              ocProvider = new OpencodeChats(hub, {
                deckHome: this.home,
                syntheticOptions: true,
              });
              this.providers.set("opencode", ocProvider);
            }
            binding.provider = ocProvider;
          }
        }
        try {
          await hub.attach(channel);
        } catch (error) {
          if (current()) throw error;
          return;
        }
        if (!current()) {
          hub.detach(channelId);
          return;
        }
      }
      send({ type: "acp.ready", channelId });
      binding.ready = true;
      for (const data of binding.pending) send({ type: "acp.frame", channelId, data });
      binding.pending.length = 0;
    })();
    this.attaching.set(channelId, attaching);
    try {
      await attaching;
    } catch (error) {
      if (current()) {
        this.close(channelId);
        throw error;
      }
    } finally {
      if (this.attaching.get(channelId) === attaching) this.attaching.delete(channelId);
    }
  }

  async receive(channelId: string, line: string): Promise<void> {
    const binding = this.channels.get(channelId);
    if (!binding?.ready || !binding.channel) return;

    let rpc: Record<string, unknown> | undefined;
    try { rpc = asRecord(JSON.parse(line)); } catch { /* malformed frame is handled below */ }
    if (rpc?.method === "x/chats/rename" && rpc.id !== undefined) {
      const params = asRecord(rpc.params);
      const chatId = asText(params.chatId)?.trim();
      const title = asText(params.title) ?? "";
      if (!chatId) {
        binding.channel.json(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, error: { code: -32602, message: "chatId is required" } }));
      } else {
        const result = this.labels.renameChat(binding.agentId, chatId, title);
        binding.channel.json(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }));
      }
      return;
    }
    if (rpc?.method === "x/projects/rename" && rpc.id !== undefined) {
      const params = asRecord(rpc.params);
      const projectPath = asText(params.projectPath)?.trim();
      const title = asText(params.title) ?? "";
      if (!projectPath) {
        binding.channel.json(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, error: { code: -32602, message: "projectPath is required" } }));
      } else {
        const result = this.labels.renameProject(binding.agentId, projectPath, title);
        binding.channel.json(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }));
      }
      return;
    }
    if (rpc?.method === "x/chats/list" && rpc.id !== undefined && binding.provider) {
      try {
        const chats = this.labels.applyToList(binding.agentId, await binding.provider.list());
        binding.channel.json(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { chats } }));
      } catch (error) {
        binding.channel.json(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, error: { code: -32000, message: error instanceof Error ? error.message : String(error) } }));
      }
      return;
    }
    if (rpc?.method === "x/chats/open" && rpc.id !== undefined && binding.provider) {
      const chatId = asText(asRecord(rpc.params).chatId);
      if (chatId) {
        try {
          const opened = this.labels.applyToOpen(binding.agentId, await binding.provider.open(chatId));
          binding.channel.json(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: opened }));
        } catch (error) {
          binding.channel.json(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, error: { code: -32000, message: error instanceof Error ? error.message : String(error) } }));
        }
        return;
      }
    }
    if (rpc?.method === "x/chats/auto_continue" && rpc.id !== undefined) {
      await this.handleAutoContinueRpc(binding, rpc);
      return;
    }
    if (rpc?.method === "x/chats/options" && rpc.id !== undefined && this.autoContinue && binding.provider?.options) {
      const params = asRecord(rpc.params);
      try {
        const result: Record<string, unknown> = { ...asRecord(await binding.provider.options(true)) };
        const decorated = this.autoContinue.decorateQuota(binding.agentId, asText(params.sessionId), result.quota as AgentQuotaInfo | undefined, true);
        if (decorated) result.quota = decorated;
        binding.channel.json(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }));
      } catch (error) {
        binding.channel.json(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, error: { code: -32000, message: error instanceof Error ? error.message : String(error) } }));
      }
      return;
    }
    if (rpc?.method === "session/prompt" && rpc.id !== undefined) {
      const sid = asText(asRecord(rpc.params).sessionId);
      if (sid) {
        const key = this.sessionKey(binding.agentId, sid);
        this.busySessions.add(key);
        this.busyAt.set(key, Date.now());
        this.streamedText.delete(key);
        this.autoContinue?.onUserPrompt(binding.agentId, sid, this.sessionCwds.get(sid));
      }
    } else if (rpc?.method === "session/cancel") {
      const sid = asText(asRecord(rpc.params).sessionId);
      if (sid) this.autoContinue?.onUserCancel(binding.agentId, sid);
    }

    let forwardLine = line;
    if (binding.provider?.promptPrefix) {
      try {
        const msg = asRecord(JSON.parse(line));
        if (msg.method === "session/prompt") {
          const params = asRecord(msg.params);
          const sessionId = asText(params.sessionId);
          const prefix = sessionId ? binding.provider.promptPrefix(sessionId) : undefined;
          if (prefix) {
            const prompt = asArray(params.prompt).map(asRecord);
            const firstText = prompt.find(b => b.type === "text" && typeof b.text === "string");
            if (firstText) firstText.text = prefix + firstText.text;
            else prompt.unshift({ type: "text", text: prefix });
            forwardLine = JSON.stringify({ ...msg, params: { ...params, prompt } });
          }
        }
      } catch {
        // Ignore malformed frame; receiveChatFrame/hub handle validation.
      }
    }

    const handled = await receiveChatFrame(forwardLine, binding.channel.json, binding.provider, binding.backend, {
      onAutoApprove: (_sessionId, enabled, all) => {
        if (!all) return;
        const mode = enabled ? "full" : "ask_all";
        const prefs = loadAgentPrefs(this.home);
        if (binding.agentId === "dsh") {
          prefs.dsh = { ...prefs.dsh, autoApproveAll: enabled, permissionMode: mode };
        } else if (binding.agentId === "antigravity") {
          prefs.antigravity = { ...prefs.antigravity, autoApproveAll: enabled, permissionMode: mode };
        } else if (binding.agentId === "opencode") {
          prefs.opencode = { ...prefs.opencode, autoApproveAll: enabled, permissionMode: mode };
        }
        saveAgentPrefs(prefs, this.home);
      },
      onPermissionMode: (_sessionId, mode, all) => {
        if (!all) return;
        const prefs = loadAgentPrefs(this.home);
        if (binding.agentId === "dsh") {
          prefs.dsh = { ...prefs.dsh, permissionMode: mode, autoApproveAll: mode === "full" };
        } else if (binding.agentId === "antigravity") {
          prefs.antigravity = { ...prefs.antigravity, permissionMode: mode, autoApproveAll: mode === "full" };
        } else if (binding.agentId === "opencode") {
          prefs.opencode = { ...prefs.opencode, permissionMode: mode, autoApproveAll: mode === "full" };
        }
        saveAgentPrefs(prefs, this.home);
      },
    });
    if (!handled && this.channels.get(channelId) === binding) await binding.hub?.receive(channelId, forwardLine);
  }

  close(channelId: string): void {
    const binding = this.channels.get(channelId);
    if (!binding) return;
    this.channels.delete(channelId);
    binding.hub?.detach(channelId);
    if (binding.agentId === "codex" && !this.closing) {
      const hasOtherCodex = [...this.channels.values()].some(b => b.agentId === "codex");
      if (!hasOtherCodex) {
        if (this.codexIdleTimer) clearTimeout(this.codexIdleTimer);
        this.codexIdleTimer = setTimeout(() => {
          this.codexIdleTimer = undefined;
          if (this.closing || [...this.channels.values()].some(b => b.agentId === "codex")) return;
          if (!this.backends.get("codex")?.hasActiveWork?.()) {
            void this.stop("codex").catch(() => {});
          }
        }, 60_000);
        this.codexIdleTimer.unref();
      }
    }
    if (binding.agentId === "dsh" && !this.closing) {
      const hasOtherDsh = [...this.channels.values()].some(b => b.agentId === "dsh");
      if (!hasOtherDsh) {
        if (this.dshIdleTimer) clearTimeout(this.dshIdleTimer);
        this.dshIdleTimer = setTimeout(() => {
          this.dshIdleTimer = undefined;
          if (this.closing || [...this.channels.values()].some(b => b.agentId === "dsh")) return;
          void this.hubs.get("dsh")?.then(h => {
            if (!h.hasActiveWork?.() && ![...this.channels.values()].some(b => b.agentId === "dsh")) {
              return this.stop("dsh");
            }
          }).catch(() => {});
        }, 60_000);
        this.dshIdleTimer.unref();
      }
    }
  }

  disconnect(): void {
    for (const channelId of this.channels.keys()) this.close(channelId);
  }

  async shutdown(): Promise<void> {
    this.closing = true;
    if (this.dshIdleTimer) {
      clearTimeout(this.dshIdleTimer);
      this.dshIdleTimer = undefined;
    }
    if (this.codexIdleTimer) {
      clearTimeout(this.codexIdleTimer);
      this.codexIdleTimer = undefined;
    }
    this.disconnect();
    await this.stop();
  }

  async start(agent: Agent): Promise<void> {
    if ((agent.info.id === "codex" || agent.info.id === "claude" || agent.info.id === "multitool" || agent.info.id === "zcode") && agent.info.capabilities.chat === true) {
      await this.customBackend(agent).initialize();
      return;
    }
    await (await this.hub(agent)).start();
  }

  async stop(id?: string): Promise<void> {
    if (!id) {
      const ids = new Set([
        ...this.hubs.keys(),
        ...this.backends.keys(),
        ...[...this.activeTasks.values()].map(task => task.agentId),
      ]);
      await Promise.all([...ids].map(agentId => this.stop(agentId)));
      return;
    }
    const matchingTasks = [...this.activeTasks.values()].filter(task => task.agentId === id);
    await Promise.allSettled(matchingTasks.map(task => {
      task.cancelled = true;
      return task.cancel();
    }));
    if (id === "dsh" && this.dshIdleTimer) {
      clearTimeout(this.dshIdleTimer);
      this.dshIdleTimer = undefined;
    }
    if (id === "codex" && this.codexIdleTimer) {
      clearTimeout(this.codexIdleTimer);
      this.codexIdleTimer = undefined;
    }
    this.providers.delete(id);
    const backend = this.backends.get(id);
    if (backend) {
      for (const binding of this.channels.values()) {
        if (binding.backend === backend) binding.channel?.closed();
      }
      await backend.stop();
      if (this.backends.get(id) === backend) this.backends.delete(id);
    }
    const hub = this.hubs.get(id);
    if (!hub) return;
    try {
      await (await hub).stop();
    } finally {
      if (this.hubs.get(id) === hub) this.hubs.delete(id);
    }
  }

  async sessions(agent: Agent, cwd?: string) {
    const canonical = cwd === undefined ? undefined : await validateCwd(cwd, this.workspaces);
    return (await this.hub(agent)).listSessions(canonical);
  }

  async transcript(agent: Agent, sessionId: string, afterSeq?: number) {
    if (/[\/\\\0]/.test(sessionId) || sessionId === "." || sessionId === "..") {
      throw new HostError("bad-request", "Invalid session id");
    }
    return (await this.hub(agent)).transcript(sessionId, afterSeq);
  }

  private customBackend(agent: Agent): CustomChatBackend {
    const id = agent.info.id;
    const existing = this.backends.get(id);
    if (existing) return existing;

    const emitUpdate = (backendRef: () => CustomChatBackend) => (sessionId: string, update: Record<string, unknown>) => {
      this.recordStream(id, sessionId, update);
      const data = JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } });
      for (const binding of this.channels.values()) {
        if (binding.backend === backendRef()) binding.channel?.json(data);
      }
    };

    let backend!: CustomChatBackend;
    if (id === "zcode") {
      backend = new ZCodeChats({
        command: agent.command,
        args: agent.args,
        cwd: agent.info.cwd,
        env: agent.env,
        version: agent.info.version,
        deckHome: this.home,
        logger: this.logger,
        validateCwd: cwd => validateCwd(cwd, this.workspaces),
        onTurnFinished: (sessionId, stopReason) => {
          this.onNotification?.({
            agentId: id,
            agentName: agent.info.name,
            kind: stopReason === "error" ? "error" : "done",
            sessionId,
            title: stopReason === "error" ? agent.info.name + ": ошибка" : agent.info.name + ": ответ готов",
          });
          void this.finishTurn(agent, sessionId, stopReason);
        },
      }, emitUpdate(() => backend));
    } else if (id === "multitool") {
      backend = new MultiToolChats({
        executable: agent.command,
        deckHome: this.home,
        workspaces: this.workspaces,
        logger: this.logger,
        validateCwd: cwd => validateCwd(cwd, this.workspaces),
        prefs: loadAgentPrefs(this.home).multitool,
        onTurnFinished: (sessionId, stopReason) => {
          this.onNotification?.({
            agentId: id,
            agentName: agent.info.name,
            kind: stopReason === "error" ? "error" : "done",
            sessionId,
            title: stopReason === "error" ? agent.info.name + ": ошибка" : agent.info.name + ": ответ готов",
          });
          void this.finishTurn(agent, sessionId, stopReason);
        },
      }, emitUpdate(() => backend));
    } else if (id === "claude") {
      backend = new ClaudeChats({
        command: agent.command,
        cwd: agent.info.cwd,
        env: agent.env,
        version: agent.info.version,
        deckHome: this.home,
        logger: this.logger,
        validateCwd: cwd => validateCwd(cwd, this.workspaces),
        onTurnFinished: (sessionId, stopReason) => {
          this.onNotification?.({
            agentId: id,
            agentName: agent.info.name,
            kind: stopReason === "error" ? "error" : "done",
            sessionId,
            title: stopReason === "error" ? `${agent.info.name}: ошибка` : `${agent.info.name}: ответ готов`,
          });
          void this.finishTurn(agent, sessionId, stopReason);
        },
      }, emitUpdate(() => backend));
    } else {
      backend = new CodexChats({
        command: agent.command,
        cwd: agent.info.cwd,
        env: agent.env,
        version: agent.info.version,
        deckHome: this.home,
        logger: this.logger,
        validateCwd: cwd => validateCwd(cwd, this.workspaces),
        onDisconnect: error => this.logger?.warn("Codex app-server disconnected", error.message),
        onPermissionRequest: (rpcFrame, sessionId, title) => {
          for (const binding of this.channels.values()) {
            if (binding.backend === backend) binding.channel?.json(rpcFrame);
          }
          this.onNotification?.({
            agentId: id,
            agentName: agent.info.name,
            kind: "permission",
            sessionId,
            title: `${agent.info.name}: требуется разрешение`,
            body: title,
          });
        },
        onPermissionResolved: (permId, sessionId, outcome) => {
          const data = JSON.stringify({
            jsonrpc: "2.0",
            method: "x/permission/resolved",
            params: { id: permId, sessionId, outcome },
          });
          for (const binding of this.channels.values()) {
            if (binding.backend === backend) binding.channel?.json(data);
          }
        },
        onTurnFinished: (sessionId, stopReason) => {
          this.onNotification?.({
            agentId: id,
            agentName: agent.info.name,
            kind: stopReason === "error" ? "error" : "done",
            sessionId,
            title: stopReason === "error" ? `${agent.info.name}: ошибка` : `${agent.info.name}: ответ готов`,
          });
          void this.finishTurn(agent, sessionId, stopReason);
        },
      }, emitUpdate(() => backend));
    }

    this.backends.set(id, backend);
    return backend;
  }

  private hub(agent: Agent): Promise<ManagedHub> {
    if (this.closing) throw new HostError("host-offline", "Host is shutting down");
    const id = agent.info.id;
    const existing = this.hubs.get(id);
    if (existing) return existing;
    this.providers.delete(id);
    const pending = Promise.resolve().then(async () => this.factory({
      spec: {
        id, name: agent.info.name, command: agent.command, args: agent.args, env: agent.env,
        cwd: agent.info.cwd ? await validateCwd(agent.info.cwd, this.workspaces) : undefined,
      },
      transcriptDir: join(this.home, "transcripts"),
      logger: this.logger,
      validateCwd: async cwd => { await validateCwd(cwd, this.workspaces); },
      transformPrompt: async blocks => (await stageAttachments(this.home, blocks, "acp-image")).blocks,
      onUpdate: (sessionId, update) => { this.recordStream(id, sessionId, update); },
      onPermission: (sessionId, request) => {
        const title = asText(asRecord(asRecord(request.params).toolCall).title) ?? "Требуется разрешение";
        this.onNotification?.({
          agentId: id,
          agentName: agent.info.name,
          kind: "permission",
          sessionId,
          title: `${agent.info.name}: требуется разрешение`,
          body: title,
        });
      },
      onPromptFinished: (sessionId, stopReason) => {
        this.onNotification?.({
          agentId: id,
          agentName: agent.info.name,
          kind: stopReason === "error" ? "error" : "done",
          sessionId,
          title: stopReason === "error" ? `${agent.info.name}: ошибка` : `${agent.info.name}: ответ готов`,
        });
        void this.finishTurn(agent, sessionId, stopReason);
      },
      onPromptFailed: (sessionId, errorMessage) => {
        this.onNotification?.({
          agentId: id,
          agentName: agent.info.name,
          kind: "error",
          sessionId,
          title: `${agent.info.name}: ошибка`,
        });
        void this.finishTurn(agent, sessionId, "error", errorMessage);
      },
      onState: state => this.status(id, statuses[state], state === "error" ? "ACP process failed" : undefined),
    })).catch(() => {
      if (this.hubs.get(id) === pending) this.hubs.delete(id);
      this.status(id, "error", "Could not initialize the ACP bridge");
      throw new HostError("agent-error", "Could not initialize the ACP bridge");
    });
    this.hubs.set(id, pending);
    return pending;
  }
}