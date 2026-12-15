import { join } from "node:path";
import type { AcpChannel, AcpHub, HubOptions, HubState, Logger } from "@agentdeck/acp-bridge";
import type { AgentStatus, TunnelFrame } from "@agentdeck/protocol";
import type { Agent } from "./agentRegistry.ts";
import { loadAgentPrefs, normalizePermissionMode, saveAgentPrefs } from "./config.ts";
import { dshAcpArgs, dshBaseArgs, dshEnvironment } from "./dshAgent.ts";
import { AntigravityChats } from "./chats/antigravityChats.ts";
import { stageAttachments } from "./chats/attachments.ts";
import { receiveChatFrame } from "./chats/chatService.ts";
import { ClaudeChats } from "./chats/claudeChats.ts";
import { CodexChats } from "./chats/codexChats.ts";
import { DshChats } from "./chats/dshChats.ts";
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

export class AcpManager {
  private readonly hubs = new Map<string, Promise<ManagedHub>>();
  private readonly providers = new Map<string, ChatProvider>();
  private readonly backends = new Map<string, CustomChatBackend>();
  private readonly channels = new Map<string, Binding>();
  private readonly attaching = new Map<string, Promise<void>>();
  private dshIdleTimer?: NodeJS.Timeout;
  private codexIdleTimer?: NodeJS.Timeout;
  private closing = false;

  constructor(
    private readonly home: string,
    private readonly workspaces: string[],
    private readonly status: (id: string, status: AgentStatus, error?: string) => void,
    private readonly logger?: Logger,
    private readonly factory: HubFactory = defaultFactory,
    private readonly onNotification?: (event: AgentNotificationEvent) => void,
    private readonly stopDshWeb?: () => Promise<void> | void,
  ) {}

  updateWorkspaces(workspaces: string[]): void {
    this.workspaces.splice(0, this.workspaces.length, ...workspaces);
  }

  async open(agent: Agent, channelId: string, send: (frame: TunnelFrame) => void): Promise<void> {
    if (this.closing) throw new HostError("host-offline", "Host is shutting down");
    const usesBackend = (agent.info.id === "codex" || agent.info.id === "claude") && agent.info.capabilities.chat === true;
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
              });
              this.providers.set("antigravity", agyProvider);
            }
            binding.provider = agyProvider;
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
    if ((agent.info.id === "codex" || agent.info.id === "claude") && agent.info.capabilities.chat === true) {
      await this.customBackend(agent).initialize();
      return;
    }
    await (await this.hub(agent)).start();
  }

  async stop(id?: string): Promise<void> {
    if (!id) {
      const ids = new Set([...this.hubs.keys(), ...this.backends.keys()]);
      await Promise.all([...ids].map(agentId => this.stop(agentId)));
      return;
    }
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
      const data = JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } });
      for (const binding of this.channels.values()) {
        if (binding.backend === backendRef()) binding.channel?.json(data);
      }
    };

    let backend!: CustomChatBackend;
    if (id === "claude") {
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
