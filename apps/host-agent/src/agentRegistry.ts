import type { AgentConfig, AgentInfo, AgentStatus } from "@agentdeck/protocol";
import { homedir } from "node:os";
import { join, win32 } from "node:path";
import { antigravityAcpArgs, discoverAntigravity, supportsRemoteControl } from "./antigravityAgent.ts";
import { discoverDsh, dshAcpArgs, dshBaseArgs, dshEnvironment } from "./dshAgent.ts";
import { discoverOpencode } from "./opencodeAgent.ts";
import { discoverMultiTool } from "./multitoolAgent.ts";
import { discoverZcode, zcodeEnv } from "./zcodeAgent.ts";
import { loadConfig, saveConfig, type HostConfig, type StoredAgent } from "./config.ts";
import { findExecutable, HostError, optionalString, probe, record, string, validateCwd, versionFrom } from "./util.ts";

export interface Agent {
  info: AgentInfo;
  command: string;
  args: string[];
  env?: Record<string, string>;
  enabled: boolean;
}

const execDefaults = [
  ["codex", "Codex", ["exec", "--json", "--skip-git-repo-check", "{prompt}"]],
  ["claude", "Claude", ["-p", "--output-format", "stream-json", "--verbose", "{prompt}"]],
  ["gemini", "Gemini", ["-p", "{prompt}"]],
] as const;

function extraDirsFor(id: string): string[] {
  const dirs = [join(homedir(), ".local", "bin")];
  if (process.platform === "win32") {
    if (id === "claude") dirs.push(win32.join(homedir(), ".claude", "local"));
    if (id === "codex" && process.env.LOCALAPPDATA) dirs.push(win32.join(process.env.LOCALAPPDATA, "Programs", "Codex"));
  }
  return dirs;
}

export async function discoverAgents(): Promise<Agent[]> {
  const candidates = [
    { id: "dsh", name: "DeepSeek Harness", kind: "acp", command: discoverDsh(), args: ["--profile", "acp"] },
    { id: "antigravity", name: "Antigravity", kind: "acp", command: discoverAntigravity(), args: antigravityAcpArgs() },
    { id: "opencode", name: "OpenCode", kind: "acp", command: discoverOpencode(), args: ["acp"] },
    { id: "multitool", name: "MultiTool", kind: "exec" as const, command: discoverMultiTool(), args: [] },
    { id: "zcode", name: "ZCode", kind: "exec" as const, command: discoverZcode(), args: [] },
    ...execDefaults.map(([id, name, args]) => ({
      id, name, kind: "exec" as const,
      command: findExecutable(id, extraDirsFor(id)),
      args: [...args],
    })),
  ] as const;
  const found = await Promise.all(candidates.map(async candidate => {
    const discovered = await candidate.command;
    const command = typeof discovered === "string" ? discovered : discovered?.command;
    if (!command) return undefined;
    const env = candidate.id === "dsh" ? dshEnvironment(command)
      : candidate.id === "zcode" ? (discovered && typeof discovered !== "string" && discovered.env) || zcodeEnv(command) : undefined;
    const versionArgs = candidate.id === "dsh" ? [...dshBaseArgs(command), "--version"]
      : discovered && typeof discovered !== "string" && discovered.versionArgs ? discovered.versionArgs : ["--version"];
    const [version, remoteControl] = await Promise.all([
      candidate.id === "multitool" ? undefined : probe(command, versionArgs, env).then(versionFrom),
      candidate.id === "antigravity" ? supportsRemoteControl(command) : undefined,
    ]);
    const resolvedArgs = !(typeof discovered === "string") && discovered
      ? discovered.args : undefined;
    const args = candidate.id === "dsh" ? [...dshBaseArgs(command), ...(await dshAcpArgs(command))]
      : resolvedArgs ?? [...candidate.args];
    const supportsChat = candidate.kind === "acp" || candidate.id === "codex" || candidate.id === "claude" || candidate.id === "multitool" || candidate.id === "zcode";
    const agent: Agent = {
      info: {
        id: candidate.id, name: candidate.name, kind: candidate.kind, status: "stopped",
        builtin: true, version, capabilities: {
          acp: candidate.kind === "acp", webUi: candidate.kind === "acp", remoteControl,
          chat: supportsChat || undefined,
          exec: candidate.kind === "exec" && candidate.id !== "multitool" || undefined,
        },
        command, args,
      },
      command, args, env, enabled: true,
    };
    return agent;
  }));
  return found.filter((agent): agent is Agent => agent !== undefined);
}

function parseDefinition(value: unknown): AgentConfig & { enabled?: boolean } {
  const input = record(value);
  const kind = input.kind;
  if (kind !== "acp" && kind !== "exec") throw new HostError("bad-request", "Invalid agent kind");
  if (input.args !== undefined && !Array.isArray(input.args)) throw new HostError("bad-request", "Invalid args");
  if (input.enabled !== undefined && typeof input.enabled !== "boolean") {
    throw new HostError("bad-request", "Invalid enabled flag");
  }
  const env = input.env === undefined ? undefined : Object.fromEntries(
    Object.entries(record(input.env)).map(([key, value]) => {
      if (!key || /[=\0]/.test(key)) throw new HostError("bad-request", "Invalid environment variable name");
      return [key, string(value, "environment value", true)];
    }),
  );
  return {
    name: string(input.name, "name").trim(), kind, command: string(input.command, "command"),
    args: input.args?.map(arg => string(arg, "arg", true)),
    cwd: optionalString(input.cwd, "cwd"), env, enabled: input.enabled,
  };
}

export class AgentRegistry {
  private readonly agents = new Map<string, Agent>();
  private readonly builtins = new Map<string, Agent>();

  constructor(
    readonly config: HostConfig,
    private readonly home: string,
    private readonly onChange: () => void,
    private readonly onInvalid: () => void = () => {},
  ) {}

  async initialize(): Promise<void> {
    this.builtins.clear();
    this.agents.clear();
    for (const agent of await discoverAgents()) {
      this.builtins.set(agent.info.id, agent);
      this.agents.set(agent.info.id, this.withWorkspaces(agent));
    }
    await Promise.all(this.config.agents.map(async value => {
      try {
        const id = string(record(value).id, "agent id");
        if (!/^[a-z0-9][a-z0-9_-]*$/.test(id)) throw new Error();
        if (value.removed) {
          this.agents.delete(id);
        } else {
          const definition = parseDefinition(value);
          this.agents.set(id, await this.resolve(id, definition, Boolean(value.builtin), true));
        }
      } catch {
        this.onInvalid();
      }
    }));
  }

  async rescan(): Promise<AgentInfo[]> {
    const previousStatuses = new Map<string, { status: AgentStatus; lastError?: string | null }>();
    for (const [id, agent] of this.agents) {
      previousStatuses.set(id, { status: agent.info.status, lastError: agent.info.lastError });
    }
    await this.initialize();
    for (const [id, prev] of previousStatuses) {
      const current = this.agents.get(id);
      if (current && current.info.status !== "error" && prev.status === "running") {
        current.info.status = prev.status;
        current.info.lastError = prev.lastError ?? null;
      }
    }
    this.onChange();
    return this.list();
  }

  updateWorkspaces(workspaces: string[]): void {
    this.config.allowedWorkspaces = [...workspaces];
    for (const [id, agent] of this.agents) {
      this.agents.set(id, this.withWorkspaces(agent));
    }
    this.onChange();
  }

  list(): AgentInfo[] {
    return Array.from(this.agents.values(), agent => ({ ...agent.info }));
  }

  get(id: string): Agent {
    const agent = this.agents.get(id);
    if (!agent) throw new HostError("not-found", "Agent not found");
    return agent;
  }

  active(id: string, kind?: AgentInfo["kind"]): Agent {
    const agent = this.get(id);
    if (!agent.enabled) throw new HostError("agent-error", "Agent is disabled");
    if (kind && agent.info.kind !== kind) throw new HostError("bad-request", `Agent does not support ${kind}`);
    return agent;
  }

  status(id: string, status: AgentStatus, lastError: string | null = null): void {
    const agent = this.agents.get(id);
    if (!agent || (agent.info.status === status && agent.info.lastError === lastError)) return;
    agent.info.status = status;
    agent.info.lastError = lastError;
    this.onChange();
  }

  async add(value: unknown): Promise<AgentInfo> {
    const definition = parseDefinition(value);
    const id = definition.name.normalize("NFKD").toLowerCase().replace(/[\u0300-\u036f]/g, "")
      .replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
    if (!id) throw new HostError("bad-request", "Agent name must contain a Latin letter or digit");
    if (this.agents.has(id) || this.builtins.has(id)) throw new HostError("conflict", "Agent id already exists");
    const agent = await this.resolve(id, definition, false);
    if (this.agents.has(id)) throw new HostError("conflict", "Agent id already exists");
    this.persist(id, { ...definition, id });
    this.agents.set(id, agent);
    this.onChange();
    return agent.info;
  }

  async update(id: string, value: unknown, stop: () => Promise<void>): Promise<AgentInfo> {
    const previous = this.get(id);
    const patch = record(value);
    const definition = parseDefinition({
      name: patch.name ?? previous.info.name, kind: previous.info.kind,
      command: patch.command ?? previous.command, args: patch.args ?? previous.args,
      cwd: patch.cwd === null ? undefined : patch.cwd ?? previous.info.cwd,
      enabled: patch.enabled ?? previous.enabled,
      env: patch.env ?? previous.env,
    });
    const agent = await this.resolve(id, definition, previous.info.builtin);
    await stop();
    this.persist(id, { ...definition, id, builtin: previous.info.builtin });
    this.agents.set(id, agent);
    this.onChange();
    return agent.info;
  }

  remove(id: string): void {
    const agent = this.get(id);
    this.persist(id, agent.info.builtin
      ? { id, name: agent.info.name, kind: agent.info.kind, command: agent.command, builtin: true, removed: true }
      : undefined);
    this.agents.delete(id);
    this.onChange();
  }

  private withWorkspaces(agent: Agent): Agent {
    return { ...agent, info: { ...agent.info, allowedWorkspaces: [...this.config.allowedWorkspaces] } };
  }

  private async resolve(
    id: string, definition: AgentConfig & { enabled?: boolean }, builtin: boolean, fromDisk = false,
  ): Promise<Agent> {
    const { name, kind, cwd, enabled = true, args = [] } = definition;
    const command = await findExecutable(definition.command);
    if (!command && !fromDisk) throw new HostError("bad-request", "Agent executable was not found");
    if (cwd && !fromDisk) await validateCwd(cwd, this.config.allowedWorkspaces);
    const original = builtin ? this.builtins.get(id) : undefined;
    const env = { ...(builtin && id === "dsh" && command ? dshEnvironment(command) : undefined), ...definition.env };
    const version = original && original.command === command
      ? original.info.version
      : command ? versionFrom(await probe(command, ["--version"], env)) : undefined;
    return this.withWorkspaces({
      info: {
        id, name, kind, cwd, builtin, version, command: command ?? definition.command, args,
        status: command ? "stopped" : "error",
        lastError: command ? null : "Agent executable was not found",
        capabilities: {
          acp: kind === "acp", webUi: builtin && kind === "acp" && (id === "dsh" || id === "antigravity"),
          remoteControl: original?.info.capabilities.remoteControl,
          chat: (builtin && (kind === "acp" && (id === "dsh" || id === "antigravity" || id === "opencode") || kind === "exec" && (id === "codex" || id === "claude" || id === "multitool"))) || undefined,
          exec: kind === "exec" && id !== "multitool" || undefined,
        },
      },
      command: command ?? definition.command, args, env, enabled: enabled && !!command,
    });
  }

  private persist(id: string, agent: StoredAgent | undefined): void {
    const current = loadConfig(this.home);
    if (!current || current.hostToken !== this.config.hostToken || current.hostId !== this.config.hostId) {
      throw new HostError("conflict", "Host pairing changed. Restart the daemon.");
    }
    const agents = current.agents.filter(entry => entry?.id !== id);
    if (agent) agents.push(agent);
    saveConfig({ ...current, agents }, this.home);
    this.config.agents = agents;
  }
}