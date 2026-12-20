import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { AgentConfig, PermissionMode } from "@agentdeck/protocol";
import { HostError, record, relayOrigin, string } from "./util.ts";

export function normalizePermissionMode(value: unknown, fallback: PermissionMode = "ask_major"): PermissionMode {
  switch (value) {
    case "plan":
    case "read-only":
      return "plan";
    case "ask_all":
    case "ask":
    case "default":
      return "ask_all";
    case "ask_major":
    case "acceptEdits":
    case "accept-edits":
      return "ask_major";
    case "project":
    case "workspace-write":
      return "project";
    case "full":
    case "danger-full-access":
    case "bypassPermissions":
      return "full";
    default:
      return fallback;
  }
}

export interface SubagentModelPref {
  provider: string;
  model: string;
}

export interface AgentPrefs {
  autoContinueOnLimit?: boolean;
  dsh?: {
    permissionMode?: PermissionMode | "read-only" | "workspace-write" | "danger-full-access";
    subagentModelSelection?: boolean;
    subagentAllowedModels?: SubagentModelPref[];
    autoApproveAll?: boolean;
    autoContinueOnLimit?: boolean;
  };
  codex?: {
    permissionMode?: PermissionMode | "full" | "ask" | "read-only";
    subagentMode?: "auto" | "ask" | "off";
    defaultModel?: string;
    defaultEffort?: string;
    autoContinueOnLimit?: boolean;
  };
  claude?: {
    permissionMode?: PermissionMode | "default" | "acceptEdits" | "plan" | "bypassPermissions";
    subagentMode?: "allow" | "restrict";
    defaultModel?: string;
    autoContinueOnLimit?: boolean;
  };
  antigravity?: {
    permissionMode?: PermissionMode;
    autoApproveAll?: boolean;
    autoContinueOnLimit?: boolean;
  };
  opencode?: {
    permissionMode?: PermissionMode;
    autoApproveAll?: boolean;
    autoContinueOnLimit?: boolean;
  };
  multitool?: {
    permissionMode?: PermissionMode;
    autoApproveAll?: boolean;
    defaultModel?: string;
    defaultEffort?: string;
    autoContinueOnLimit?: boolean;
  };
  zcode?: {
    permissionMode?: PermissionMode;
    autoApproveAll?: boolean;
    defaultModel?: string;
    autoContinueOnLimit?: boolean;
  };
}

export interface StoredAgent extends AgentConfig {
  id: string;
  enabled?: boolean;
  builtin?: boolean;
  removed?: boolean;
}

export interface HostConfig {
  relayUrl: string;
  hostId: string;
  hostToken: string;
  hostName: string;
  version: string;
  allowedWorkspaces: string[];
  agents: StoredAgent[];
  pairedAt: string;
}

export function agentDeckHome(): string {
  return resolve(process.env.AGENTDECK_HOME || join(homedir(), ".agentdeck"));
}

export function defaultWorkspaces(home = homedir(), cwd = process.cwd()): string[] {
  return [...new Set([join(home, "Documents"), join(home, "Desktop"), join(home, "Projects"), ...(cwd !== home ? [cwd] : [])])];
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function writePrivate(path: string, data: string): void {
  mkdirSync(dirname(path), { mode: 0o700, recursive: true });
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, data, { mode: 0o600, flag: "wx" });
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        renameSync(temp, path);
        return;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (attempt === 4 || (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES")) throw error;
        sleepSync(20 * (attempt + 1));
      }
    }
  } finally {
    rmSync(temp, { force: true });
  }
}

export function writeJson(path: string, value: unknown): void {
  writePrivate(path, JSON.stringify(value, null, 2) + "\n");
}

export function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    if (error instanceof SyntaxError) throw new HostError("internal", "Invalid JSON in " + path);
    throw error;
  }
}

export function configPath(home = agentDeckHome()): string {
  return join(home, "config.json");
}

export function loadConfig(home = agentDeckHome()): HostConfig | undefined {
  const value = readJson(configPath(home));
  if (value === undefined) return;
  const data = record(value);
  const roots = data.allowedWorkspaces ?? defaultWorkspaces();
  const agents = data.agents ?? [];
  if (!Array.isArray(agents) || !Array.isArray(roots)) {
    throw new HostError("bad-request", "Invalid agents or allowedWorkspaces in config.json");
  }
  return {
    relayUrl: relayOrigin(string(data.relayUrl, "relayUrl")),
    hostId: string(data.hostId, "hostId"),
    hostToken: string(data.hostToken, "hostToken"),
    hostName: string(data.hostName, "hostName"),
    version: string(data.version, "version"),
    pairedAt: string(data.pairedAt, "pairedAt"),
    allowedWorkspaces: roots.map(root => string(root, "workspace")),
    agents: agents as StoredAgent[],
  };
}

export function saveConfig(config: HostConfig, home = agentDeckHome()): void {
  writeJson(configPath(home), config);
}

export function removeConfig(home = agentDeckHome()): void {
  rmSync(configPath(home), { force: true });
}

export function agentPrefsPath(home = agentDeckHome()): string {
  return join(home, "agent-prefs.json");
}

export function loadAgentPrefs(home = agentDeckHome()): AgentPrefs {
  try {
    const value = readJson(agentPrefsPath(home));
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    return value as AgentPrefs;
  } catch (error) {
    console.warn("Could not read agent-prefs.json; using defaults:", error instanceof Error ? error.message : String(error));
    return {};
  }
}

export function saveAgentPrefs(prefs: AgentPrefs, home = agentDeckHome()): void {
  writeJson(agentPrefsPath(home), prefs);
}
