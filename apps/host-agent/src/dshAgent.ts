import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { readdir, readFile, readlink } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve, win32 } from "node:path";
import { agentDeckHome, loadAgentPrefs, normalizePermissionMode, writePrivate, type AgentPrefs, type SubagentModelPref } from "./config.ts";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { createInterface } from "node:readline";
import { detached, findExecutable, HostError, prepareSpawn, stopChild } from "./util.ts";

export const desktopCli = "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh";
const desktopNode = "/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness";

function windowsDshRoots(env: NodeJS.ProcessEnv = process.env): string[] {
  return [
    env.LOCALAPPDATA ? win32.join(env.LOCALAPPDATA, "Programs", "DeepSeek Harness") : undefined,
    env.ProgramFiles ? win32.join(env.ProgramFiles, "DeepSeek Harness") : undefined,
    env.LOCALAPPDATA ? win32.join(env.LOCALAPPDATA, "DeepSeek Harness") : undefined,
  ].filter((item): item is string => Boolean(item));
}

function isWindowsElectronDsh(command: string): boolean {
  return /DeepSeek Harness\.exe$/i.test(command);
}

export function dshWindowsCliScript(exePath: string): string {
  return win32.join(win32.dirname(exePath), "resources", "app.asar", "dsh", "node_modules", "@deepseek-ai", "dsh-desktop-host", "lib", "cli.js");
}

export async function discoverDsh(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | undefined> {
  if (platform === "win32") {
    for (const root of windowsDshRoots(env)) {
      const cli = await findExecutable(win32.join(root, "resources", "runtime", "cli", "bin", "dsh"), [], "win32");
      if (cli) return cli;
    }
    const fromPath = await findExecutable("dsh", [], "win32");
    if (fromPath) return fromPath;
    for (const root of windowsDshRoots(env)) {
      const exe = win32.join(root, "DeepSeek Harness.exe");
      if (existsSync(exe) && existsSync(win32.join(root, "resources", "app.asar"))) return exe;
    }
    return undefined;
  }
  const desktop = platform === "darwin" ? await findExecutable(desktopCli) : undefined;
  return desktop ?? findExecutable("dsh");
}

export function dshBaseArgs(command: string): string[] {
  return isWindowsElectronDsh(command) ? ["--expose-internals", dshWindowsCliScript(command)] : [];
}

export function dshEnvironment(command: string, home = agentDeckHome()): Record<string, string> | undefined {
  const env: Record<string, string> = {};
  if (command === desktopCli) {
    env.DSH_DESKTOP_NODE_EXECUTABLE = desktopNode;
  } else if (isWindowsElectronDsh(command)) {
    env.ELECTRON_RUN_AS_NODE = "1";
    env.DSH_DESKTOP_NODE_EXECUTABLE = command;
  } else if (process.platform === "win32") {
    const candidate = resolve(dirname(command), "..", "..", "..", "..", "DeepSeek Harness.exe");
    if (existsSync(candidate)) env.DSH_DESKTOP_NODE_EXECUTABLE = candidate;
  }
  const prefs = loadAgentPrefs(home);
  const mode = prefs.dsh?.autoApproveAll
    ? "full"
    : normalizePermissionMode(prefs.dsh?.permissionMode, "ask_major");
  env.DSH_PERMISSION_MODE = mode === "full" ? "danger-full-access" : "workspace-write";
  return Object.keys(env).length > 0 ? env : undefined;
}

export interface DshYamlEntry {
  id?: string;
  name?: string;
  rawBlock: string;
}

export interface DshCatalogModel {
  provider: string;
  providerName?: string;
  model: string;
  label: string;
}

export interface DshDesktopCatalog {
  models: DshCatalogModel[];
  subagentEnabled: boolean;
  subagentAllowedModels: SubagentModelPref[];
}

function unquoteYaml(value: string): string {
  const trimmed = value.trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

export function parseTopLevelYamlEntries(raw: string): DshYamlEntry[] {
  const entries: DshYamlEntry[] = [];
  let current: string[] = [];
  const flush = () => {
    if (!current.length) return;
    const rawBlock = current.join("\n").trimEnd();
    const idMatch = /^(?:-|\s{2})\s*id:\s*(.+)$/m.exec(rawBlock);
    const nameMatch = /^\s{2}name:\s*(.+)$/m.exec(rawBlock);
    entries.push({
      id: idMatch ? unquoteYaml(idMatch[1]) : undefined,
      name: nameMatch ? unquoteYaml(nameMatch[1]) : undefined,
      rawBlock,
    });
    current = [];
  };
  for (const line of raw.split(/\r?\n/)) {
    if (/^-\s+/.test(line)) {
      flush();
      current.push(line);
    } else if (current.length > 0) {
      if (!line.trim() || /^\s/.test(line)) current.push(line);
      else if (line.trim().startsWith("#")) current.push(line);
      else flush();
    }
  }
  flush();
  return entries;
}

const SAFE_DESKTOP_IDS = new Set([
  "llm-pi-ai",
  "agent-default-model",
  "subagent-model-selection-settings",
  "compaction-basic",
  "command-compact",
]);

const SAFE_DESKTOP_NAMES = new Set([
  "@deepseek-ai/dsh-llm-pi-ai",
  "@deepseek-ai/dsh-agent-default-model",
  "@deepseek-ai/dsh-tool-subagent/model-selection-settings",
  "@deepseek-ai/dsh-compaction-basic",
]);

function isSafeDesktopEntry(entry: DshYamlEntry): boolean {
  if (entry.id && entry.id.startsWith("ui-")) return false;
  if (entry.name && entry.name.startsWith("@deepseek-ai/dsh-client-")) return false;
  if (entry.id && SAFE_DESKTOP_IDS.has(entry.id)) return true;
  if (entry.name && SAFE_DESKTOP_NAMES.has(entry.name)) return true;
  return false;
}

export function parseDesktopDshCatalog(raw: string): DshDesktopCatalog {
  const entries = parseTopLevelYamlEntries(raw);
  const models: DshCatalogModel[] = [];
  const subagentAllowedModels: SubagentModelPref[] = [];
  let subagentEnabled = false;

  const piAi = entries.find(e => e.id === "llm-pi-ai" || e.name === "@deepseek-ai/dsh-llm-pi-ai");
  if (piAi) {
    let inProviders = false;
    let currentProvider: string | undefined;
    let currentProviderName: string | undefined;
    let inModels = false;
    let currentModelId: string | undefined;
    let currentModelName: string | undefined;
    const flushModel = () => {
      if (currentProvider && currentModelId) {
        const label = currentModelName || currentModelId;
        models.push({ provider: currentProvider, providerName: currentProviderName, model: currentModelId, label });
      }
      currentModelId = undefined;
      currentModelName = undefined;
    };
    for (const line of piAi.rawBlock.split(/\r?\n/)) {
      if (/^\s{4}providers:\s*$/.test(line)) {
        inProviders = true;
        continue;
      }
      if (!inProviders) continue;
      const provMatch = /^\s{6}([a-z0-9._-]+):\s*$/i.exec(line);
      if (provMatch) {
        flushModel();
        currentProvider = provMatch[1];
        currentProviderName = undefined;
        inModels = false;
        continue;
      }
      if (!currentProvider) continue;
      const dispMatch = /^\s{8}displayName:\s*(.+)$/.exec(line);
      if (dispMatch) {
        currentProviderName = unquoteYaml(dispMatch[1]);
        continue;
      }
      if (/^\s{8}models:\s*$/.test(line)) {
        inModels = true;
        continue;
      }
      if (!inModels) continue;
      if (/^\s{8}[a-zA-Z]/.test(line) && !/^\s{8}-/.test(line)) {
        flushModel();
        inModels = false;
        continue;
      }
      const itemId = /^\s{10}-\s*id:\s*(.+)$/.exec(line);
      if (itemId) {
        flushModel();
        currentModelId = unquoteYaml(itemId[1]);
        continue;
      }
      const modelId = /^\s{12}id:\s*(.+)$/.exec(line);
      if (modelId) {
        currentModelId = unquoteYaml(modelId[1]);
        continue;
      }
      const modelName = /^\s{12}name:\s*(.+)$/.exec(line);
      if (modelName) {
        currentModelName = unquoteYaml(modelName[1]);
      }
    }
    flushModel();
  }

  const subSettings = entries.find(
    e => e.id === "subagent-model-selection-settings" || e.name === "@deepseek-ai/dsh-tool-subagent/model-selection-settings",
  );
  if (subSettings) {
    let inAllowed = false;
    let curProv: string | undefined;
    let curModel: string | undefined;
    const flushSub = () => {
      if (curProv && curModel) subagentAllowedModels.push({ provider: curProv, model: curModel });
      curProv = undefined;
      curModel = undefined;
    };
    for (const line of subSettings.rawBlock.split(/\r?\n/)) {
      const enabledMatch = /^\s{4}enabled:\s*(true|false)\s*$/i.exec(line);
      if (enabledMatch) subagentEnabled = enabledMatch[1].toLowerCase() === "true";
      if (/^\s{4}allowedModels:\s*$/.test(line)) {
        inAllowed = true;
        continue;
      }
      if (!inAllowed) continue;
      const itemProv = /^\s{6}-\s*provider:\s*(.+)$/.exec(line);
      if (itemProv) {
        flushSub();
        curProv = unquoteYaml(itemProv[1]);
        continue;
      }
      const itemModel = /^\s{8}model:\s*(.+)$/.exec(line);
      if (itemModel) {
        curModel = unquoteYaml(itemModel[1]);
      }
    }
    flushSub();
  }

  return { models, subagentEnabled, subagentAllowedModels };
}

export function buildDshOverlayPatch(options: {
  desktopPatchRaw?: string;
  hasAccountGrant: boolean;
  providerOverride?: string;
  modelOverride?: string;
  prefs?: AgentPrefs["dsh"];
}): string | undefined {
  const blocks: string[] = [];
  if (options.desktopPatchRaw) {
    for (const entry of parseTopLevelYamlEntries(options.desktopPatchRaw)) {
      if (isSafeDesktopEntry(entry)) blocks.push(entry.rawBlock);
    }
  }
  if (options.hasAccountGrant) {
    const provider = options.providerOverride || "deepseek-account";
    const model = options.modelOverride || "deepseek-flash";
    if (/^[a-z0-9][a-z0-9._-]*$/i.test(provider) && /^[a-z0-9][a-z0-9._-]*$/i.test(model)) {
      blocks.push(`- id: acp\n  config:\n    provider: ${provider}\n    model: ${model}`);
    }
  }
  const dshPrefs = options.prefs;
  if (dshPrefs && (dshPrefs.subagentModelSelection !== undefined || dshPrefs.subagentAllowedModels !== undefined)) {
    const enabled = dshPrefs.subagentModelSelection ?? true;
    const allowed = dshPrefs.subagentAllowedModels ?? [];
    const allowedYaml = allowed.length
      ? "    allowedModels:\n" + allowed.map(item =>
          `      - provider: ${JSON.stringify(item.provider)}\n        model: ${JSON.stringify(item.model)}`,
        ).join("\n")
      : "    allowedModels: []";
    blocks.push(
      `- id: subagent-model-selection-settings\n  name: "@deepseek-ai/dsh-tool-subagent/model-selection-settings"\n  config:\n    enabled: ${enabled}\n${allowedYaml}`,
    );
    blocks.push(
      `- id: tool-subagent\n  name: "@deepseek-ai/dsh-tool-subagent"\n  config:\n    modelSelection: ${enabled}`,
    );
    blocks.push(
      `- id: tool-subagent-fork\n  name: "@deepseek-ai/dsh-tool-subagent"\n  config:\n    modelSelection: ${enabled}`,
    );
  }
  return blocks.length ? blocks.join("\n") + "\n" : undefined;
}

export async function readDshDesktopCatalog(dshHome = process.env.DSH_HOME || join(homedir(), ".dsh")): Promise<DshDesktopCatalog> {
  const desktopPatchPath = join(dshHome, "profiles", "desktop", "cordis.patch.yml");
  const raw = await readFile(desktopPatchPath, "utf8").catch(() => undefined);
  return raw ? parseDesktopDshCatalog(raw) : { models: [], subagentEnabled: false, subagentAllowedModels: [] };
}

/**
 * DSH ships the ACP profile with the API-key route (deepseek-official) and without
 * the Desktop profile's custom LLM providers (llm-pi-ai) or subagent allowlist.
 * Sync safe Desktop patches + account grant + user subagent prefs into an overlay file.
 */
export async function dshAcpArgs(
  _command: string,
  deckHome = agentDeckHome(),
  dshHome = process.env.DSH_HOME || join(homedir(), ".dsh"),
): Promise<string[]> {
  const args = ["--profile", "acp"];
  const [credentials, desktopPatchRaw] = await Promise.all([
    readFile(join(dshHome, ".credentials.yaml"), "utf8").catch(() => undefined),
    readFile(join(dshHome, "profiles", "desktop", "cordis.patch.yml"), "utf8").catch(() => undefined),
  ]);
  const hasAccountGrant = Boolean(credentials && credentials.includes("deepseek-account-platform/"));
  const prefs = loadAgentPrefs(deckHome).dsh;
  const patch = buildDshOverlayPatch({
    desktopPatchRaw,
    hasAccountGrant,
    providerOverride: process.env.AGENTDECK_DSH_PROVIDER,
    modelOverride: process.env.AGENTDECK_DSH_MODEL,
    prefs,
  });
  if (!patch) return args;
  const patchDir = join(deckHome, "patches");
  const patchFile = join(patchDir, "acp-overlay.yml");
  try {
    const current = await readFile(patchFile, "utf8").catch(() => undefined);
    if (current !== patch) writePrivate(patchFile, patch);
    return [...args, "--patch", patchFile];
  } catch {
    return args;
  }
}

export interface UiRoute {
  publicUrl: string;
  relayHost: string;
  uiMountBase: string;
}

export interface UiBootstrap {
  tokenUrl: string;
  port: number;
  publicPath: string;
}

const runCommand = promisify(execFile);

async function linuxListener(pid: number): Promise<number[]> {
  const fd = `/proc/${pid}/fd`;
  const descriptors = await readdir(fd);
  const links = await Promise.all(descriptors.map(name => readlink(`${fd}/${name}`).catch(() => "")));
  const sockets = new Set(links.map(link => /^socket:\[(\d+)\]$/.exec(link)?.[1]).filter(Boolean));
  const table = await readFile(`/proc/${pid}/net/tcp`, "utf8");
  return table.split("\n").flatMap(row => {
    const [, local, , state, , , , , , inode] = row.trim().split(/\s+/);
    const match = /^0100007F:([\dA-F]{4})$/i.exec(local ?? "");
    return state === "0A" && match && sockets.has(inode) ? [Number.parseInt(match[1], 16)] : [];
  });
}

async function windowsListeners(options: { signal: AbortSignal; timeout: number; maxBuffer: number }): Promise<Array<{ pid: number; port: number }>> {
  const { stdout } = await runCommand("netstat.exe", ["-ano", "-p", "tcp"], { ...options, windowsHide: true });
  const results: Array<{ pid: number; port: number }> = [];
  for (const match of stdout.matchAll(/^\s*TCP\s+(?:127\.0\.0\.1|\[::1\]):(\d+)\s+\S+\s+LISTENING\s+(\d+)\s*$/gmi)) {
    results.push({ port: Number(match[1]), pid: Number(match[2]) });
  }
  return results;
}

async function windowsDescendants(pid: number, options: { signal: AbortSignal; timeout: number; maxBuffer: number }): Promise<Set<number>> {
  const ps = await runCommand("powershell.exe", [
    "-NoProfile", "-NonInteractive", "-Command",
    "Get-CimInstance Win32_Process | ForEach-Object { \"$($_.ProcessId) $($_.ParentProcessId)\" }",
  ], { ...options, windowsHide: true }).catch(() => undefined);
  const rows = ps?.stdout.trim().split(/\r?\n/).map(row => row.trim().split(/\s+/).map(Number)) ?? [];
  const owned = new Set([pid]);
  let count: number;
  do {
    count = owned.size;
    for (const [child, parent] of rows) if (owned.has(parent)) owned.add(child);
  } while (owned.size !== count);
  owned.delete(pid);
  return owned;
}

async function listeningPort(pid: number, signal: AbortSignal): Promise<number> {
  const options = { signal, timeout: 2_000, maxBuffer: 1024 * 1024 };
  async function listeners(processId: number): Promise<number[]> {
    if (process.platform === "linux") return linuxListener(processId);
    if (process.platform === "win32") {
      const table = await windowsListeners(options);
      return table.filter(row => row.pid === processId).map(row => row.port);
    }
    const { stdout } = await runCommand("/usr/sbin/lsof", [
      "-a", "-nP", "-p", String(processId), "-iTCP", "-sTCP:LISTEN", "-Fn",
    ], options);
    return Array.from(stdout.matchAll(/^n127\.0\.0\.1:(\d+)$/gm), match => Number(match[1]));
  }

  while (!signal.aborted) {
    if (process.platform === "win32") {
      const table = await windowsListeners(options).catch(() => []);
      const direct = new Set(table.filter(row => row.pid === pid).map(row => row.port));
      if (direct.size === 1) return [...direct][0];
      if (direct.size === 0) {
        const owned = await windowsDescendants(pid, options);
        const descendants = new Set(table.filter(row => owned.has(row.pid)).map(row => row.port));
        if (descendants.size === 1) return [...descendants][0];
      }
      await delay(100, undefined, { signal });
      continue;
    }
    const direct = new Set(await listeners(pid).catch(() => []));
    if (direct.size === 1) return [...direct][0];
    if (direct.size === 0) {
      const ps = await runCommand("ps", ["-ax", "-o", "pid=,ppid="], options).catch(() => undefined);
      const table = ps?.stdout.trim().split("\n").map(row => row.trim().split(/\s+/).map(Number)) ?? [];
      const owned = new Set([pid]);
      let count: number;
      do {
        count = owned.size;
        for (const [child, parent] of table) if (owned.has(parent)) owned.add(child);
      } while (owned.size !== count);
      owned.delete(pid);
      const descendants = new Set((await Promise.all([...owned].map(id => listeners(id).catch(() => [])))).flat());
      if (descendants.size === 1) return [...descendants][0];
    }
    await delay(100, undefined, { signal });
  }
  throw signal.reason;
}

interface WebRun {
  child: ChildProcess;
  routeKey: string;
  port?: number;
  result: Promise<UiBootstrap>;
  interrupt: () => void;
}

export class DshWebSupervisor {
  private run?: WebRun;
  private closing = false;

  get currentPort(): number | undefined {
    return this.run?.port;
  }

  async bootstrap(command: string, route: UiRoute, env?: Record<string, string>, cwd?: string): Promise<UiBootstrap> {
    const publicUrl = new URL(route.uiMountBase, route.publicUrl).href;
    const routeKey = JSON.stringify([command, publicUrl, route.relayHost, env, cwd]);
    if (this.run?.routeKey === routeKey) return this.run.result;
    if (this.run) await this.stop();
    if (this.closing) throw new HostError("host-offline", "Host is shutting down");

    const prepared = prepareSpawn(command, [
      ...dshBaseArgs(command),
      "--profile", "web", "--no-open", "--port", "0", "--public-url", publicUrl,
      "--trusted-host", route.relayHost,
    ]);
    const child = spawn(prepared.command, prepared.args, {
      env: { ...process.env, ...dshEnvironment(command), ...env }, cwd, detached,
      stdio: ["ignore", "pipe", "ignore"], shell: false,
      windowsHide: true, windowsVerbatimArguments: prepared.windowsVerbatimArguments,
    });
    let interrupt = () => {};
    const result = new Promise<UiBootstrap>((resolve, reject) => {
      const lines = createInterface({ input: child.stdout });
      const controller = new AbortController();
      let reported = false;
      const timeout = setTimeout(() => fail("Timed out waiting for DSH Web UI and its loopback port"), 60_000);
      const finish = () => {
        clearTimeout(timeout);
        controller.abort();
        lines.close();
        child.stdout.resume();
      };
      const fail = (message: string) => {
        finish();
        reject(new HostError("agent-error", message));
      };
      interrupt = () => fail("DSH Web UI was stopped");
      child.once("error", () => fail("Could not start DSH Web UI"));
      child.once("close", () => {
        if (this.run?.child === child) this.run = undefined;
        fail("DSH Web UI exited before reporting a listening URL");
      });
      lines.on("line", line => {
        const match = /dsh web:\s+(http\S+)/.exec(line);
        if (!match || reported) return;
        reported = true;
        void (async () => {
          const url = new URL(match[1]);
          const publicMount = new URL(publicUrl);
          if (url.username || url.password) throw new Error();
          // With --public-url, real DSH prints the public launch URL and omits the local port.
          const isPublic = url.origin === publicMount.origin && url.pathname === publicMount.pathname;
          const port = isPublic
            ? await listeningPort(child.pid!, controller.signal)
            : Number(url.port);
          if (!isPublic && (url.protocol !== "http:" || !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))) {
            throw new Error();
          }
          if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error();
          finish();
          if (this.run?.child === child) this.run.port = port;
          resolve({ tokenUrl: url.href, port, publicPath: route.uiMountBase });
        })().catch(() => {
          if (!controller.signal.aborted) fail("DSH Web UI reported an invalid URL or loopback port");
        });
      });
    });
    this.run = { child, routeKey, result, interrupt };
    try {
      return await result;
    } catch (error) {
      if (this.run?.child === child) await this.stop();
      throw error;
    }
  }

  async shutdown(): Promise<void> {
    this.closing = true;
    await this.stop();
  }

  async stop(): Promise<void> {
    const run = this.run;
    if (!run) return;
    this.run = undefined;
    run.interrupt();
    await stopChild(run.child);
  }
}
