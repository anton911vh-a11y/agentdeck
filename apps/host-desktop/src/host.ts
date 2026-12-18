import { randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { tailLines, validateRelayUrl } from "./desktop-utils.ts";
import type {
  ActionResult, AgentView, DaemonView, DesktopPrefs, DesktopState, HostConfigView, PairInput, PairLink, TunnelState,
} from "./shared.ts";

const DEFAULT_PREFS: DesktopPrefs = { autoStart: false, minimizeToTray: true };

interface HostConfigFile {
  relayUrl: string;
  hostId: string;
  hostToken: string;
  hostName: string;
  version: string;
  allowedWorkspaces: string[];
  agents: unknown[];
  pairedAt: string;
  [key: string]: unknown;
}

interface DaemonStatusFile {
  pid: number;
  hostId: string;
  tunnel: TunnelState;
  agents: AgentView[];
}

export interface HostControllerOptions {
  home: string;
  entrypoint: string;
  execPath: string;
  appVersion: string;
  platform: string;
}

export function resolveAgentDeckHome(): string {
  return resolve(process.env.AGENTDECK_HOME || join(homedir(), ".agentdeck"));
}

function isAlive(pid: unknown): boolean {
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function writePrivate(path: string, data: string): void {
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

function readJsonFile(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch {
    return undefined;
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function enrichPath(current: string | undefined, home: string): string {
  const extras = process.platform === "win32"
    ? [
        join(home, "AppData", "Roaming", "npm"),
        join(home, ".local", "bin"),
      ]
    : [
        join(home, ".local", "bin"),
        join(home, ".npm-global", "bin"),
        join(home, ".bun", "bin"),
        join(home, ".volta", "bin"),
        "/opt/homebrew/bin",
        "/usr/local/bin",
        "/usr/bin",
        "/bin",
        "/usr/sbin",
        "/sbin",
      ];
  const parts = [...extras, ...(current ?? "").split(delimiter)];
  return [...new Set(parts.filter(Boolean))].join(delimiter);
}

function friendlyPairError(stderr: string): string {
  const text = stderr.trim();
  if (/Could not reach the relay/i.test(text)) {
    return "Не удалось связаться с Relay-сервером. Проверьте адрес и подключение к интернету.";
  }
  const http = /Pairing failed \(HTTP (\d+)\)/i.exec(text);
  if (http) {
    const status = Number(http[1]);
    if (status === 404 || status === 410) return "Код привязки не найден или уже истёк. Создайте новый код в приложении AgentDeck.";
    if (status === 400) return "Relay отклонил данные привязки. Проверьте адрес Relay и код.";
    return `Relay отклонил привязку (HTTP ${status}). Попробуйте создать новый код.`;
  }
  if (/Relay returned invalid host credentials/i.test(text)) return "Relay вернул некорректные данные привязки.";
  if (/not paired/i.test(text)) return "Компьютер ещё не привязан.";
  return text || "Не удалось выполнить операцию";
}

export class HostController {
  readonly home: string;
  private readonly entrypoint: string;
  private readonly execPath: string;
  private readonly appVersion: string;
  private readonly platform: string;
  private child: ChildProcess | undefined;
  private stopping = false;
  private restartAt = 0;
  private restarts = 0;
  private lastExitCode: number | null = null;
  private lastExitAt: string | null = null;
  private daemonError: string | null = null;
  private busy: string | null = null;
  private lastError: string | null = null;
  private deepLink: PairLink | null = null;
  private prefs: DesktopPrefs = { ...DEFAULT_PREFS };
  private prefsLoaded = false;
  private onlineSince = 0;
  private stopped = false;

  constructor(options: HostControllerOptions) {
    this.home = options.home;
    this.entrypoint = options.entrypoint;
    this.execPath = options.execPath;
    this.appVersion = options.appVersion;
    this.platform = options.platform;
    try {
      mkdirSync(this.home, { recursive: true, mode: 0o700 });
    } catch {
      // The error is surfaced when saving configuration.
    }
    this.loadPrefs();
  }

  private configPath(): string {
    return join(this.home, "config.json");
  }

  private prefsPath(): string {
    return join(this.home, "desktop-prefs.json");
  }

  private statusPath(): string {
    return join(this.home, "status.json");
  }

  private logPath(): string {
    return join(this.home, "logs", "host.log");
  }

  private readRawConfig(): HostConfigFile | undefined {
    const raw = asRecord(readJsonFile(this.configPath()));
    if (typeof raw.relayUrl !== "string" || typeof raw.hostId !== "string" || typeof raw.hostToken !== "string") {
      return undefined;
    }
    const roots = Array.isArray(raw.allowedWorkspaces)
      ? raw.allowedWorkspaces.filter((item): item is string => typeof item === "string")
      : [];
    return {
      ...raw,
      relayUrl: raw.relayUrl,
      hostId: raw.hostId,
      hostToken: raw.hostToken,
      hostName: typeof raw.hostName === "string" ? raw.hostName : hostname(),
      version: typeof raw.version === "string" ? raw.version : this.appVersion,
      allowedWorkspaces: roots,
      agents: Array.isArray(raw.agents) ? raw.agents : [],
      pairedAt: typeof raw.pairedAt === "string" ? raw.pairedAt : new Date().toISOString(),
    };
  }

  private readConfigView(config: HostConfigFile): HostConfigView {
    return {
      relayUrl: config.relayUrl,
      hostId: config.hostId,
      hostName: config.hostName,
      version: config.version,
      pairedAt: config.pairedAt,
      allowedWorkspaces: config.allowedWorkspaces,
    };
  }

  private readStatus(): DaemonStatusFile | undefined {
    const raw = asRecord(readJsonFile(this.statusPath()));
    if (typeof raw.pid !== "number" || typeof raw.hostId !== "string") return undefined;
    const tunnel = raw.tunnel === "online" || raw.tunnel === "connecting" || raw.tunnel === "offline"
      ? raw.tunnel
      : "offline";
    const agents = Array.isArray(raw.agents)
      ? raw.agents.filter((item): item is AgentView => Boolean(item) && typeof item === "object" && typeof (item as AgentView).id === "string")
      : [];
    return { pid: raw.pid, hostId: raw.hostId, tunnel, agents };
  }

  private loadPrefs(): void {
    const raw = asRecord(readJsonFile(this.prefsPath()));
    this.prefs = {
      autoStart: typeof raw.autoStart === "boolean" ? raw.autoStart : DEFAULT_PREFS.autoStart,
      minimizeToTray: typeof raw.minimizeToTray === "boolean" ? raw.minimizeToTray : DEFAULT_PREFS.minimizeToTray,
    };
    this.prefsLoaded = true;
  }

  getPrefs(): DesktopPrefs {
    if (!this.prefsLoaded) this.loadPrefs();
    return { ...this.prefs };
  }

  setPrefs(patch: Partial<DesktopPrefs>): DesktopPrefs {
    this.prefs = { ...this.prefs, ...patch };
    try {
      writePrivate(this.prefsPath(), JSON.stringify(this.prefs, null, 2) + "\n");
    } catch {
      this.lastError = "Не удалось сохранить настройки";
    }
    return this.getPrefs();
  }

  private childEnv(): NodeJS.ProcessEnv {
    return {
      ...process.env,
      ELECTRON_RUN_AS_NODE: "1",
      AGENTDECK_HOME: this.home,
      AGENTDECK_PARENT_PID: String(process.pid),
      PATH: enrichPath(process.env.PATH, homedir()),
    };
  }

  private spawnChild(): void {
    if (this.stopping || this.stopped) return;
    if (!existsSync(this.entrypoint)) {
      this.daemonError = "Не найден встроенный Host Agent. Переустановите приложение.";
      return;
    }
    try {
      const child = spawn(this.execPath, [this.entrypoint, "run"], {
        cwd: this.home,
        env: this.childEnv(),
        stdio: "ignore",
        windowsHide: true,
      });
      this.child = child;
      this.daemonError = null;
      this.restartAt = 0;
      child.on("error", error => {
        this.daemonError = `Не удалось запустить фоновый демон: ${error.message}`;
        if (this.child === child) this.child = undefined;
      });
      child.on("exit", (code, signal) => {
        if (this.child === child) this.child = undefined;
        if (code !== null || signal) {
          this.lastExitCode = code;
          this.lastExitAt = new Date().toISOString();
        }
        if (this.stopping || this.stopped) return;
        if (!this.readRawConfig()) return;
        this.restarts += 1;
        const delay = Math.min(15_000, 1_500 * 2 ** Math.min(4, this.restarts - 1));
        this.restartAt = Date.now() + delay;
      });
    } catch (error) {
      this.daemonError = `Не удалось запустить фоновый демон: ${error instanceof Error ? error.message : "ошибка"}`;
    }
  }

  private childAlive(): boolean {
    return Boolean(this.child && this.child.exitCode === null && !this.child.killed);
  }

  tick(): void {
    if (this.stopped || this.stopping) return;
    const config = this.readRawConfig();
    if (!config) {
      if (this.childAlive()) void this.stopChild();
      return;
    }
    const status = this.readStatus();
    const externalAlive = Boolean(status && status.hostId === config.hostId && isAlive(status.pid) && status.pid !== this.child?.pid);
    if (this.childAlive() || externalAlive) return;
    if (this.restartAt && Date.now() < this.restartAt) return;
    this.spawnChild();
  }

  private async stopChild(): Promise<void> {
    const child = this.child;
    if (!child || child.exitCode !== null) return;
    await new Promise<void>(resolvePromise => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolvePromise();
      };
      const timer = setTimeout(() => {
        try { child.kill("SIGKILL"); } catch { /* ignore */ }
        done();
      }, 2_500);
      child.once("exit", done);
      try { child.kill("SIGTERM"); } catch { done(); }
    });
  }

  async restartDaemon(): Promise<void> {
    await this.stopChild();
    this.restartAt = 0;
    this.restarts = 0;
    this.lastExitCode = null;
    this.lastExitAt = null;
    this.daemonError = null;
    this.tick();
  }

  private runCli(args: string[], timeoutMs = 35_000): Promise<{ code: number | null; stdout: string; stderr: string }> {
    return new Promise((resolvePromise, reject) => {
      let child: ChildProcess;
      try {
        child = spawn(this.execPath, [this.entrypoint, ...args], {
          cwd: this.home,
          env: this.childEnv(),
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        });
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      let stdout = "";
      let stderr = "";
      child.stdout?.on("data", chunk => { stdout += String(chunk); if (stdout.length > 100_000) stdout = stdout.slice(-100_000); });
      child.stderr?.on("data", chunk => { stderr += String(chunk); if (stderr.length > 100_000) stderr = stderr.slice(-100_000); });
      const timer = setTimeout(() => {
        try { child.kill(); } catch { /* ignore */ }
        reject(new Error("timeout"));
      }, timeoutMs);
      child.on("error", error => {
        clearTimeout(timer);
        reject(error);
      });
      child.on("exit", code => {
        clearTimeout(timer);
        resolvePromise({ code, stdout, stderr });
      });
    });
  }

  private async withBusy<T>(name: string, operation: () => Promise<T>): Promise<T> {
    this.busy = name;
    try {
      return await operation();
    } finally {
      this.busy = null;
    }
  }

  async pair(input: PairInput): Promise<ActionResult> {
    if (this.busy) return { ok: false, error: "Дождитесь завершения текущей операции" };
    const relayError = validateRelayUrl(input.relay);
    if (relayError) return { ok: false, error: relayError };
    const relay = input.relay.trim().replace(/\/+$/, "");
    const code = input.code.trim().toUpperCase();
    if (!code || code.length > 64) return { ok: false, error: "Укажите код привязки" };
    const name = (input.name.trim() || hostname() || "AgentDeck Host").slice(0, 80);
    if (!existsSync(this.entrypoint)) {
      return { ok: false, error: "Не найден встроенный Host Agent. Переустановите приложение." };
    }
    this.lastError = null;
    return this.withBusy("pair", async () => {
      try {
        const result = await this.runCli(["pair", code, "--relay", relay, "--name", name]);
        if (result.code !== 0) {
          const message = friendlyPairError(result.stderr || result.stdout);
          this.lastError = message;
          return { ok: false, error: message };
        }
        this.deepLink = null;
        this.restartAt = 0;
        this.restarts = 0;
        this.lastExitCode = null;
        this.lastExitAt = null;
        this.tick();
        return { ok: true };
      } catch (error) {
        const message = error instanceof Error && error.message === "timeout"
          ? "Relay не ответил вовремя. Попробуйте ещё раз."
          : "Не удалось запустить привязку. Проверьте установку приложения.";
        this.lastError = message;
        return { ok: false, error: message };
      }
    });
  }

  async unpair(): Promise<ActionResult> {
    if (this.busy) return { ok: false, error: "Дождитесь завершения текущей операции" };
    return this.withBusy("unpair", async () => {
      this.restartAt = 0;
      await this.stopChild();
      try {
        rmSync(this.configPath(), { force: true });
        rmSync(this.statusPath(), { force: true });
      } catch {
        return { ok: false, error: "Не удалось удалить файл привязки" };
      }
      this.lastError = null;
      this.lastExitCode = null;
      this.lastExitAt = null;
      this.daemonError = null;
      return { ok: true };
    });
  }

  async rescan(): Promise<ActionResult> {
    if (this.busy) return { ok: false, error: "Дождитесь завершения текущей операции" };
    const config = this.readRawConfig();
    if (!config) return { ok: false, error: "Компьютер не привязан" };
    const status = this.readStatus();
    const external = status && status.hostId === config.hostId && isAlive(status.pid) && status.pid !== this.child?.pid;
    if (external) {
      return { ok: false, error: "Демон запущен как системная служба. Перезапустите службу AgentDeck Host вручную." };
    }
    return this.withBusy("rescan", async () => {
      await this.restartDaemon();
      return { ok: true };
    });
  }

  private async updateConfig(mutate: (config: HostConfigFile) => string | void): Promise<ActionResult> {
    const initial = this.readRawConfig();
    if (!initial) return { ok: false, error: "Компьютер не привязан" };
    const status = this.readStatus();
    const external = status && status.hostId === initial.hostId && isAlive(status.pid) && status.pid !== this.child?.pid;
    if (external) {
      return { ok: false, error: "Демон запущен как системная служба. Перезапустите службу AgentDeck Host после изменения настроек." };
    }
    // Stop our daemon first so it cannot overwrite the config after we read it.
    await this.stopChild();
    let result: ActionResult;
    try {
      const config = this.readRawConfig();
      if (!config) {
        result = { ok: false, error: "Компьютер не привязан" };
      } else {
        const error = mutate(config);
        if (error) {
          result = { ok: false, error };
        } else {
          try {
            writePrivate(this.configPath(), JSON.stringify(config, null, 2) + "\n");
            result = { ok: true };
          } catch {
            result = { ok: false, error: "Не удалось сохранить конфигурацию" };
          }
        }
      }
    } finally {
      await this.restartDaemon();
    }
    return result;
  }

  async updateHostName(name: string): Promise<ActionResult> {
    if (this.busy) return { ok: false, error: "Дождитесь завершения текущей операции" };
    const trimmed = name.trim();
    if (!trimmed) return { ok: false, error: "Имя компьютера не может быть пустым" };
    if (trimmed.length > 80) return { ok: false, error: "Имя компьютера слишком длинное (до 80 символов)" };
    return this.withBusy("rename", () => this.updateConfig(config => {
      config.hostName = trimmed;
      return undefined;
    }));
  }

  async addWorkspace(path: string): Promise<ActionResult> {
    if (this.busy) return { ok: false, error: "Дождитесь завершения текущей операции" };
    const dir = resolve(path);
    let stats;
    try {
      stats = statSync(dir);
    } catch {
      return { ok: false, error: "Папка не найдена" };
    }
    if (!stats.isDirectory()) return { ok: false, error: "Выбранный путь не является папкой" };
    return this.withBusy("workspace", () => this.updateConfig(config => {
      if (!config.allowedWorkspaces.includes(dir)) config.allowedWorkspaces = [...config.allowedWorkspaces, dir];
      return undefined;
    }));
  }

  async removeWorkspace(path: string): Promise<ActionResult> {
    if (this.busy) return { ok: false, error: "Дождитесь завершения текущей операции" };
    return this.withBusy("workspace", () => this.updateConfig(config => {
      if (config.allowedWorkspaces.length <= 1) return "Должна остаться хотя бы одна разрешённая папка";
      config.allowedWorkspaces = config.allowedWorkspaces.filter(item => item !== path);
      return undefined;
    }));
  }

  setDeepLink(link: PairLink | null): void {
    this.deepLink = link;
  }

  clearDeepLink(): void {
    this.deepLink = null;
  }

  setLastError(message: string | null): void {
    this.lastError = message;
  }

  private daemonView(config: HostConfigFile | undefined): DaemonView {
    const status = this.readStatus();
    const childAlive = this.childAlive();
    const statusAlive = Boolean(config && status && status.hostId === config.hostId && isAlive(status.pid));
    const running = Boolean(config && (childAlive || statusAlive));
    const pid = statusAlive ? status!.pid : childAlive ? this.child!.pid ?? null : null;
    let tunnel: TunnelState = "stopped";
    if (running) {
      tunnel = statusAlive && status!.pid === pid ? status!.tunnel : "starting";
    }
    return {
      running,
      owned: childAlive && (!statusAlive || status!.pid === this.child?.pid),
      pid,
      tunnel,
      lastExitCode: this.lastExitCode,
      lastExitAt: this.lastExitAt,
      restartAt: this.restartAt && this.restartAt > Date.now() ? new Date(this.restartAt).toISOString() : null,
      error: this.daemonError,
    };
  }

  getState(): DesktopState {
    const config = this.readRawConfig();
    const status = this.readStatus();
    const view = config ? this.readConfigView(config) : null;
    const daemon = this.daemonView(config);
    let agents: AgentView[] = [];
    if (config && status && status.hostId === config.hostId && isAlive(status.pid)) {
      agents = status.agents;
    }
    let logs: string[] = [];
    try {
      logs = tailLines(readFileSync(this.logPath(), "utf8"), 220);
    } catch {
      logs = [];
    }
    return {
      paired: Boolean(config),
      appVersion: this.appVersion,
      hostVersion: config?.version ?? this.appVersion,
      platform: this.platform,
      machineName: hostname(),
      home: this.home,
      config: view,
      daemon,
      agents,
      logs,
      prefs: this.getPrefs(),
      deepLink: this.deepLink,
      busy: this.busy,
      lastError: this.lastError,
    };
  }

  async shutdown(): Promise<void> {
    this.stopping = true;
    this.stopped = true;
    this.restartAt = 0;
    await this.stopChild();
  }
}
