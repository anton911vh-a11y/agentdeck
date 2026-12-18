/**
 * @agentdeck/acp-bridge — ACP v1 client + multi-client hub for host agents.
 *
 * Owned by the ACP implementation task. The public surface below is a contract
 * used by apps/host-agent; keep it stable (additive changes only).
 */
import { randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { posix, win32 } from "node:path";
import type { JsonRpcMessage, JsonRpcRequest, JsonRpcResponse, PermissionMode, TranscriptEntry } from "@agentdeck/protocol";
import { AcpConnection, killWinProcessTree, prepareSpawn } from "./connection.js";
import { AcpProcessError, parseLine, record, RpcError } from "./rpc.js";
import { Transcripts } from "./transcripts.js";
import { ClientTerminals, isClientTerminalMethod } from "./clientTerminals.js";

export { AcpProcessError, killWinProcessTree, parseLine, prepareSpawn };

export interface Logger {
  debug(message: string, meta?: unknown): void;
  info(message: string, meta?: unknown): void;
  warn(message: string, meta?: unknown): void;
  error(message: string, meta?: unknown): void;
}

export interface AcpAgentSpec {
  /** stable agent id, e.g. "dsh" or "antigravity" */
  id: string;
  /** human readable name */
  name: string;
  command: string;
  args: string[];
  env?: Record<string, string>;
  cwd?: string;
}

export interface AcpInitializeResult {
  protocolVersion: number;
  agentInfo?: { name: string; version: string };
  agentCapabilities?: Record<string, unknown>;
  authMethods?: Array<{ id: string; name: string; description?: string }>;
}

export interface AcpChannel {
  id: string;
  /** Deliver one JSON-RPC frame (serialized JSON string) to the remote client. */
  json(line: string): void;
  /** Called exactly once when the channel is detached or the hub stops. */
  closed(): void;
}

export type HubState = "idle" | "starting" | "ready" | "error" | "exited";

export interface HubOptions {
  spec: AcpAgentSpec;
  clientInfo?: { name: string; version: string };
  /** Directory for transcript JSONL files; null disables persistence. */
  transcriptDir?: string | null;
  logger?: Logger;
  requestTimeoutMs?: number;
  /** how long a session/prompt turn may run including waiting for permission (default 86_400_000 = 24h) */
  promptTimeoutMs?: number;
  /** how long a permission request waits for an attached client (default 86_400_000 = 24h) */
  permissionTimeoutMs?: number;
  /**
   * Validate a session/new or session/resume cwd before forwarding to the agent.
   * Throw an Error with a user-safe message to reject.
   */
  validateCwd?: (cwd: string) => Promise<void>;
  /** Called for every session/update notification (already persisted). */
  onUpdate?: (sessionId: string, update: Record<string, unknown>) => void;
  /** Called when a permission request needs user input (not auto-approved). */
  onPermission?: (sessionId: string | undefined, request: JsonRpcRequest) => void;
  /** Called when a session/prompt turn finishes. */
  onPromptFinished?: (sessionId: string, stopReason: string) => void;
  /** Called when a session/prompt RPC fails with an error. */
  onPromptFailed?: (sessionId: string, errorMessage: string) => void;
  /** Transform prompt blocks (e.g. stage attachments) before forwarding to the agent. */
  transformPrompt?: (blocks: unknown[]) => Promise<unknown[]>;
  /** Called on state transitions, process exit and protocol errors. */
  onState?: (state: HubState, detail?: unknown) => void;
}

export interface AttachResult {
  initialize: AcpInitializeResult;
}

export interface AcpSessionUpdateParams {
  sessionId: string;
  update: Record<string, unknown>;
}

export interface LoadSessionResult {
  /** Raw session/load result (configOptions, models, ...). */
  result: unknown;
  /** Replayed session/update params captured during the load. */
  updates: AcpSessionUpdateParams[];
}

interface SessionLoad {
  result: Promise<LoadSessionResult>;
  capture(update: AcpSessionUpdateParams): void;
  finish(): void;
}

interface Permission {
  connection: AcpConnection;
  request: JsonRpcRequest;
  timer: NodeJS.Timeout;
  delivered: Set<AcpChannel>;
  /** Channel that owns the prompt/session; undefined means broadcast fallback (host-initiated requests). */
  owner?: AcpChannel;
}

function result(id: JsonRpcRequest["id"], value: unknown): JsonRpcResponse {
  return { jsonrpc: "2.0", id, result: value ?? null };
}

function requireResult(response: JsonRpcResponse): unknown {
  if (response.error) throw new RpcError(response.error);
  return response.result;
}

function localMethod(method: string): boolean {
  return method === "initialize" || method === "x/ping" || method === "x/sessions" || method === "x/transcript" ||
    method === "x/permissions" || method === "x/session/auto_approve" || method === "x/session/permission_mode";
}

export function isPermissionMode(value: unknown): value is PermissionMode {
  return value === "plan" || value === "ask_all" || value === "ask_major" || value === "project" || value === "full";
}

export function pickAllowOption(request: JsonRpcRequest, preferOnce = false): string | undefined {
  const options = record(request.params)?.options;
  if (!Array.isArray(options)) return undefined;
  const entries = options.map(record).filter((entry): entry is Record<string, unknown> => entry !== undefined);
  const byKind = (kind: string) => entries.find(entry => entry.kind === kind && typeof entry.optionId === "string");
  if (preferOnce) {
    const once = byKind("allow_once")
      ?? entries.find(entry => typeof entry.optionId === "string" && /allow[_ -]?once|\bonce\b/i.test(entry.optionId + " " + String(entry.name ?? "")))
      ?? entries.find(entry =>
        typeof entry.optionId === "string" &&
        entry.kind !== "allow_always" &&
        !/always/i.test(entry.optionId + " " + String(entry.name ?? "")) &&
        /allow|approve|yes/i.test(entry.optionId + " " + String(entry.name ?? "")));
    if (once) return once.optionId as string;
  }
  const always = byKind("allow_always") ?? entries.find(entry =>
    typeof entry.optionId === "string" && /allow[_ -]?always|always/i.test(entry.optionId + " " + String(entry.name ?? "")));
  if (always) return always.optionId as string;
  const once = byKind("allow_once") ?? entries.find(entry =>
    typeof entry.optionId === "string" && /allow|approve|yes/i.test(entry.optionId + " " + String(entry.name ?? "")));
  if (once) return once.optionId as string;
  const fallback = entries.find(entry =>
    typeof entry.optionId === "string" &&
    !/^reject/i.test(String(entry.kind ?? "")) &&
    !/reject|deny|cancel/i.test(entry.optionId));
  return fallback?.optionId as string | undefined;
}

function isWindowsPath(value: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(value) || value.startsWith("\\\\");
}

function normalizeForCompare(pathValue: string, isWin: boolean): string {
  const mod = isWin ? win32 : posix;
  const stripped = pathValue.length > 1 && !/^[A-Za-z]:\\?$/.test(pathValue)
    ? pathValue.replace(/[\\/]+$/, "")
    : pathValue;
  return isWin ? mod.normalize(stripped).toLowerCase() : mod.normalize(stripped);
}

const SENSITIVE_PATH_SEGMENTS = new Set([
  ".ssh", ".gnupg", ".aws", ".agentdeck", ".dsh", ".kube", ".claude", ".codex", ".docker",
]);

function hasSensitiveSegment(resolvedPath: string): boolean {
  const segments = resolvedPath.split(/[\\/]+/).filter(Boolean).map(s => s.toLowerCase());
  if (segments.some(s => SENSITIVE_PATH_SEGMENTS.has(s))) return true;
  return /[\\/]\.git[\\/](?:hooks|config)(?:[\\/]|$)/i.test(resolvedPath);
}

function realpathWithAncestor(target: string, mod: typeof posix | typeof win32): string {
  try {
    return realpathSync(target);
  } catch {
    const suffix: string[] = [];
    let cursor = target;
    while (true) {
      const parent = mod.dirname(cursor);
      if (parent === cursor) return target;
      suffix.unshift(mod.basename(cursor));
      cursor = parent;
      if (existsSync(cursor)) {
        try {
          return mod.join(realpathSync(cursor), ...suffix);
        } catch {
          return target;
        }
      }
    }
  }
}

export function isWithinCwd(candidatePath: string, sessionCwd: string): boolean {
  const win = isWindowsPath(sessionCwd) || isWindowsPath(candidatePath);
  const mod = win ? win32 : posix;
  const resolved = mod.isAbsolute(candidatePath) ? mod.resolve(candidatePath) : mod.resolve(sessionCwd, candidatePath);
  const root = mod.resolve(sessionCwd);
  if (hasSensitiveSegment(resolved)) return false;
  const normCandidate = normalizeForCompare(resolved, win);
  const normRoot = normalizeForCompare(root, win);
  const rootPrefix = normRoot.endsWith(mod.sep) ? normRoot : normRoot + mod.sep;
  if (normCandidate !== normRoot && !normCandidate.startsWith(rootPrefix)) return false;

  if (win === (process.platform === "win32")) {
    const realRoot = realpathWithAncestor(root, mod);
    const realCandidate = realpathWithAncestor(resolved, mod);
    if (hasSensitiveSegment(realCandidate)) return false;
    const normRealRoot = normalizeForCompare(realRoot, win);
    const normRealCandidate = normalizeForCompare(realCandidate, win);
    const realPrefix = normRealRoot.endsWith(mod.sep) ? normRealRoot : normRealRoot + mod.sep;
    if (normRealCandidate !== normRealRoot && !normRealCandidate.startsWith(realPrefix)) return false;
  }
  return true;
}

const DANGEROUS_COMMAND_PATTERNS = [
  /\b(sudo|su|mkfs|fdisk|diskutil|shutdown|reboot|halt|launchctl|systemctl|sc\.exe|reg\.exe|format)\b/i,
  /\brm\s+-[a-z]*r[a-z]*f\b[^\n]*(\s\/(\s|$)|\s~|\s\.\.)/i,
  /\bgit\s+(push\b.*--force|push\s+-f|reset\s+--hard|clean\s+-[a-z]*f[a-z]*d)/i,
  /\b(curl|wget|nc|ncat|netcat|socat|telnet|ftp|sftp|Invoke-WebRequest|Invoke-RestMethod|iwr|irm|certutil|bitsadmin)\b/i,
  /\b(ssh|scp|rsync)\b/i,
  /\bchmod\s+-R\b/i,
  /\bdd\s+if=/i,
  /\$\(|`/,
  /(?:^|[\s"'=])(?:~(?:[/\\]|$)|\$HOME\b|\$\{HOME\}|%USERPROFILE%|%APPDATA%|%LOCALAPPDATA%)/i,
];

function extractCommandPaths(cmd: string): string[] {
  const found: string[] = [];
  const posixRegex = /(?:^|[\s"'=])(\/(?:etc|usr|var|System|Library|root|home|opt|Applications|Users\/[^/\s"']+)(?:\/[^\s"'|;&>]*)?)/g;
  for (const match of cmd.matchAll(posixRegex)) {
    if (match[1]) found.push(match[1]);
  }
  const winRegex = /([A-Za-z]:\\[^\s"'|;&>]+)/g;
  for (const match of cmd.matchAll(winRegex)) {
    if (match[1]) found.push(match[1]);
  }
  return found;
}

export function isDangerousCommand(cmd: string, sessionCwd?: string): { dangerous: boolean; outsideProject: boolean } {
  const dangerous = DANGEROUS_COMMAND_PATTERNS.some(re => re.test(cmd));
  let outsideProject = false;
  if (sessionCwd) {
    for (const refPath of extractCommandPaths(cmd)) {
      if (refPath === "/dev/null" || refPath.startsWith("/tmp/") || refPath === "/tmp") continue;
      if (!isWithinCwd(refPath, sessionCwd)) {
        outsideProject = true;
        break;
      }
    }
    if (/(?:^|[\s"'=/\\])\.\.(?:[/\\\s"']|$)/.test(cmd)) {
      // Relative parent directory traversal in commands is treated conservatively.
      outsideProject = true;
    }
  }
  return { dangerous, outsideProject };
}

export function evaluatePermissionPolicy(
  mode: PermissionMode,
  request: JsonRpcRequest,
  sessionCwd?: string,
): "allow_always" | "allow_once" | "ask" {
  if (mode === "full") return "allow_always";
  if (mode === "ask_all") return "ask";

  const params = record(request.params);
  const toolCall = record(params?.toolCall);
  const kind = String(toolCall?.kind ?? "").toLowerCase();
  const title = String(toolCall?.title ?? "");
  const rawInput = record(toolCall?.rawInput);

  const candidatePaths: string[] = [];
  if (Array.isArray(toolCall?.locations)) {
    for (const loc of toolCall.locations) {
      const locPath = record(loc)?.path;
      if (typeof locPath === "string" && locPath) candidatePaths.push(locPath);
    }
  }
  for (const key of ["path", "file_path", "filePath", "target_file", "targetPath", "cwd", "directory", "dir", "file"]) {
    const val = rawInput?.[key];
    if (typeof val === "string" && val) candidatePaths.push(val);
  }
  if (Array.isArray(rawInput?.paths)) {
    for (const p of rawInput.paths) if (typeof p === "string" && p) candidatePaths.push(p);
  }

  let outsideProject = false;
  if (sessionCwd) {
    for (const candidate of candidatePaths) {
      if (!isWithinCwd(candidate, sessionCwd)) {
        outsideProject = true;
        break;
      }
    }
  }

  let cmdText = "";
  for (const key of ["command", "cmd", "script"]) {
    const val = rawInput?.[key];
    if (typeof val === "string" && val.trim()) {
      cmdText = val;
      break;
    }
  }
  if (!cmdText && kind === "execute") cmdText = title;
  const cmdAnalysis = cmdText ? isDangerousCommand(cmdText, sessionCwd) : { dangerous: false, outsideProject: false };
  if (cmdAnalysis.outsideProject) outsideProject = true;
  const isDangerous = cmdAnalysis.dangerous;

  const isReadOnly = ["read", "search", "think", "list"].includes(kind) ||
    (!kind && /^(read|view|list|search|grep|glob|find|inspect)\b/i.test(title));
  const isEdit = ["edit", "write"].includes(kind) ||
    (!kind && /^(edit|write|update|create|patch|modify)\b/i.test(title));
  const isDelete = kind === "delete" || (!kind && /^(delete|remove|unlink)\b/i.test(title));
  const isExecute = kind === "execute" || Boolean(cmdText) ||
    (!kind && /^(run|exec|bash|shell|terminal|command)\b/i.test(title));
  const isNetwork = kind === "fetch" || (!kind && /^(fetch|web|http|download)\b/i.test(title));

  if (mode === "plan") {
    return isReadOnly && !outsideProject ? "allow_once" : "ask";
  }
  if (mode === "ask_major") {
    if (outsideProject || isDangerous || isDelete || isExecute || isNetwork) return "ask";
    return isReadOnly || isEdit ? "allow_once" : "ask";
  }
  // mode === "project": only read/edit inside the project are auto-approved.
  // Deletes, commands and network access always ask because command/path heuristics are not a sandbox.
  if (outsideProject || isDangerous || isNetwork || isDelete || isExecute) return "ask";
  return isReadOnly || isEdit ? "allow_once" : "ask";
}

/**
 * One child ACP process per agent. Any number of remote clients attach;
 * JSON-RPC ids are remapped per channel, notifications are broadcast,
 * permission requests are routed to the channel that owns the active session/prompt.
 */
export class AcpHub {
  readonly spec: AcpAgentSpec;
  private currentState: HubState = "idle";
  private connection?: AcpConnection;
  private initialize?: AttachResult;
  private starting?: Promise<AttachResult>;
  private stopping?: Promise<void>;
  private cleanup?: Promise<void>;
  private stopped = false;
  private readonly channels = new Map<string, AcpChannel>();
  private readonly attaching = new Map<string, AcpChannel>();
  private readonly permissions = new Map<string, Permission>();
  private readonly loads = new Map<string, SessionLoad>();
  private readonly transcripts: Transcripts;
  private readonly requestTimeoutMs: number;
  private readonly promptTimeoutMs: number;
  private readonly permissionTimeoutMs: number;
  private readonly autoApproveSessions = new Set<string>();
  private autoApproveAll = false;
  private readonly sessionCwds = new Map<string, string>();
  private readonly sessionOwners = new Map<string, AcpChannel>();
  private readonly sessionPermissionModes = new Map<string, PermissionMode>();
  private readonly terminals: ClientTerminals;
  private defaultPermissionMode: PermissionMode = "ask_major";

  constructor(private readonly options: HubOptions) {
    this.spec = options.spec;
    this.transcripts = new Transcripts(options.transcriptDir, this.spec.id);
    this.requestTimeoutMs = options.requestTimeoutMs ?? 120_000;
    this.promptTimeoutMs = options.promptTimeoutMs ?? 86_400_000;
    this.permissionTimeoutMs = options.permissionTimeoutMs ?? 86_400_000;
    this.terminals = new ClientTerminals({
      validateCwd: options.validateCwd,
      sessionCwd: sessionId => this.sessionCwds.get(sessionId) ?? this.spec.cwd,
    });
  }

  get state(): HubState {
    return this.currentState;
  }

  get agentPid(): number | undefined {
    return this.connection?.pid;
  }

  hasActiveWork(): boolean {
    return Boolean(this.connection?.hasPendingRequests) || this.permissions.size > 0 || this.loads.size > 0;
  }

  /** Spawn the agent and perform ACP initialization once per process. */
  start(): Promise<AttachResult> {
    if (this.stopping) return this.stopping.then(() => this.start());
    if (this.starting) return this.starting;
    if (this.initialize) return Promise.resolve(this.initialize);

    this.stopped = false;
    const starting = Promise.resolve().then(() => this.launch());
    this.starting = starting;
    void starting.then(() => {
      if (this.starting === starting) this.starting = undefined;
    }, () => {
      if (this.starting === starting) this.starting = undefined;
    });
    return starting;
  }

  private async launch(): Promise<AttachResult> {
    let connection: AcpConnection | undefined;
    try {
      await this.cleanup;
      if (this.stopped) throw this.stoppedError();
      connection = new AcpConnection(
        this.spec,
        (source, message) => this.fromAgent(source, message),
        (source, error) => this.processFailed(source, error),
        (error) => this.protocolError(error),
      );
      this.connection = connection;
      this.setState("starting");
      const response = await connection.request({
        jsonrpc: "2.0",
        id: 0,
        method: "initialize",
        params: {
          protocolVersion: 1,
          clientCapabilities: { terminal: true },
          clientInfo: this.options.clientInfo ?? { name: "AgentDeck", version: "1.0.0" },
        },
      }, this.requestTimeoutMs);
      const initialize = record(requireResult(response));
      if (initialize?.protocolVersion !== 1) {
        throw new AcpProcessError("unsupported-version", "The agent did not negotiate ACP version 1");
      }
      this.assertCurrent(connection);
      const ready = { initialize: initialize as unknown as AcpInitializeResult };
      this.initialize = ready;
      this.setState("ready");
      this.assertCurrent(connection);
      return ready;
    } catch (cause) {
      const error = cause instanceof AcpProcessError ? cause :
        new AcpProcessError("initialize-failed", `Could not initialize ${this.spec.name}`, cause);
      if (connection && this.connection === connection) this.processFailed(connection, error);
      else if (!connection && !this.stopped) this.setState("error", error);
      throw error;
    }
  }

  /** Close tracked sessions, terminate the child, and detach all channels. */
  stop(): Promise<void> {
    if (this.stopping) return this.stopping;
    if (this.stopped) return Promise.resolve();

    this.stopped = true;
    const connection = this.connection;
    const starting = this.starting;
    this.connection = undefined;
    this.initialize = undefined;
    for (const load of this.loads.values()) load.finish();
    const stopping = Promise.resolve().then(async () => {
      this.terminals.closeAll();
      for (const id of this.channels.keys()) this.detach(id);
      for (const id of this.attaching.keys()) this.detach(id);
      for (const [id, permission] of this.permissions) this.cancelPermission(id, permission);
      await Promise.allSettled([connection?.terminate(true), starting, this.cleanup]);
      await this.transcripts.drain();
      this.setState("exited");
    });
    this.stopping = stopping.finally(() => { this.stopping = undefined; });
    return this.stopping;
  }

  /** Attach a remote client channel. Throws if the hub is stopped. */
  async attach(channel: AcpChannel): Promise<void> {
    if (this.stopped) throw this.stoppedError();
    const existing = this.channels.get(channel.id) ?? this.attaching.get(channel.id);
    if (existing && existing !== channel) throw new Error(`Channel already attached: ${channel.id}`);
    if (!existing) this.attaching.set(channel.id, channel);
    try {
      const ready = await this.start();
      if (this.stopped || ready !== this.initialize) throw this.stoppedError();
      if (this.channels.get(channel.id) === channel) return;
      if (this.attaching.get(channel.id) !== channel) throw new Error(`Channel detached: ${channel.id}`);
    } catch (error) {
      if (this.attaching.get(channel.id) === channel) this.detach(channel.id);
      throw error;
    }
    this.attaching.delete(channel.id);
    this.channels.set(channel.id, channel);
    for (const [id, permission] of this.permissions) this.offerPermission(id, permission, channel);
  }

  detach(channelId: string): void {
    const channel = this.channels.get(channelId) ?? this.attaching.get(channelId);
    if (!channel) return;
    this.channels.delete(channelId);
    this.attaching.delete(channelId);
    for (const [id, permission] of [...this.permissions.entries()]) {
      if (permission.owner === channel) this.cancelPermission(id, permission);
      else permission.delivered.delete(channel);
    }
    for (const [sessionId, owner] of [...this.sessionOwners.entries()]) {
      if (owner === channel) this.sessionOwners.delete(sessionId);
    }
    this.callback(() => channel.closed());
  }

  channelIds(): string[] {
    return [...this.channels.keys()];
  }

  /** Accept a single JSON-RPC frame from an attached client. */
  async receive(channelId: string, line: string): Promise<void> {
    const origin = this.channels.get(channelId);
    if (!origin || this.stopped) return;
    const message = parseLine(line);
    if (!message) {
      this.protocolError(new Error("Invalid JSON-RPC frame from client"));
      return;
    }

    if (!("method" in message)) {
      if (typeof message.id !== "string") return;
      if (typeof message.id === "number") return;
      const permission = this.permissions.get(message.id);
      if (permission && permission.delivered.has(origin) && (!permission.owner || permission.owner === origin)) {
        this.finishPermission(message.id, permission, message);
      }
      return;
    }

    const connection = this.connection;
    const id = message.id;
    try {
      if (id === undefined) {
        if (localMethod(message.method)) return;
        this.assertCurrent(connection);
        const prepared = await this.prepare(connection, message);
        this.assertCurrent(connection);
        connection.send(prepared);
        return;
      }
      const timeoutMs = message.method === "session/prompt" ? this.promptTimeoutMs : this.requestTimeoutMs;
      const response = await this.dispatch(connection, { ...message, id }, timeoutMs, origin);
      this.deliver(origin, response);
    } catch (error) {
      if (id === undefined) {
        this.log("Could not forward client notification", error);
        return;
      }
      const rpc = error instanceof RpcError ? error.rpc : {
        code: -32000,
        message: error instanceof Error ? error.message : String(error),
        ...(error instanceof AcpProcessError ? { data: { code: error.code } } : {}),
      };
      this.deliver(origin, { jsonrpc: "2.0", id, error: rpc });
    }
  }

  /** Internal API for host agent: one-shot request to the agent process. */
  async request(method: string, params?: unknown, timeoutMs?: number): Promise<unknown> {
    if (method === "initialize" && !this.stopped && this.state !== "error") return (await this.start()).initialize;
    if (!localMethod(method) && (this.state === "idle" || this.state === "starting") && !this.stopped) {
      await this.start();
    }
    const effectiveTimeout = timeoutMs ?? (method === "session/prompt" ? this.promptTimeoutMs : this.requestTimeoutMs);
    return requireResult(await this.dispatch(this.connection, { jsonrpc: "2.0", id: 0, method, params }, effectiveTimeout));
  }

  /** session/list with graceful degradation to an empty list. */
  async listSessions(cwd?: string): Promise<{ sessions: Array<Record<string, unknown>> }> {
    try {
      const { sessions } = record(await this.request("session/list", cwd === undefined ? {} : { cwd })) ?? {};
      if (Array.isArray(sessions)) return {
        sessions: sessions.map(record).filter((session): session is Record<string, unknown> => session !== undefined),
      };
    } catch (error) {
      this.log("Could not list ACP sessions", error);
    }
    return { sessions: [] };
  }

  resumeSession(sessionId: string, cwd: string): Promise<unknown> {
    this.sessionCwds.set(sessionId, cwd);
    return this.request("session/resume", { sessionId, cwd, mcpServers: [] });
  }

  /** Capture history for this session only, including replay sent just after the response. */
  loadSession(sessionId: string, cwd: string): Promise<LoadSessionResult> {
    this.sessionCwds.set(sessionId, cwd);
    const existing = this.loads.get(sessionId);
    if (existing) return existing.result;

    const updates: AcpSessionUpdateParams[] = [];
    let responseReceived = false;
    let quiet: NodeJS.Timeout | undefined;
    let release!: () => void;
    const collected = new Promise<void>(resolve => { release = resolve; });
    const finish = () => {
      clearTimeout(cap);
      clearTimeout(quiet);
      if (this.loads.get(sessionId) === load) this.loads.delete(sessionId);
      release();
    };
    const startQuietWindow = () => {
      clearTimeout(quiet);
      if (this.loads.get(sessionId) === load) quiet = setTimeout(finish, 400);
    };
    const cap = setTimeout(finish, 5_000);
    const result = this.request("session/load", { sessionId, cwd, mcpServers: [] }).then(async result => {
      const connection = this.connection;
      responseReceived = true;
      startQuietWindow();
      await collected;
      this.assertCurrent(connection);
      return { result, updates };
    }).finally(finish);
    const load: SessionLoad = {
      result, finish,
      capture(update) {
        updates.push(update);
        if (responseReceived) startQuietWindow();
      },
    };
    this.loads.set(sessionId, load);
    return result;
  }

  /** Read persisted transcript entries after a sequence number. */
  transcript(sessionId: string, afterSeq = 0): Promise<{ entries: TranscriptEntry[]; nextSeq: number }> {
    return this.transcripts.transcript(sessionId, afterSeq);
  }

  /** Close one ACP session. */
  async closeSession(sessionId: string): Promise<void> {
    await this.request("session/close", { sessionId });
  }

  /** True when this hub's agent process already holds the session open. */
  isSessionActive(sessionId: string): boolean {
    return this.connection?.sessions.has(sessionId) ?? false;
  }

  /** Enable or disable automatic approval for a specific session. */
  setSessionAutoApprove(sessionId: string, enabled: boolean): void {
    this.setSessionPermissionMode(sessionId, enabled ? "full" : "ask_all");
  }

  isSessionAutoApprove(sessionId: string): boolean {
    return this.getSessionPermissionMode(sessionId) === "full" || this.autoApproveSessions.has(sessionId);
  }

  setAutoApproveAll(enabled: boolean): void {
    this.setDefaultPermissionMode(enabled ? "full" : "ask_all");
  }

  setSessionPermissionMode(sessionId: string, mode: PermissionMode): void {
    this.sessionPermissionModes.set(sessionId, mode);
    if (mode === "full") this.autoApproveSessions.add(sessionId);
    else this.autoApproveSessions.delete(sessionId);
    this.flushPermissionsForMode(sessionId);
  }

  setDefaultPermissionMode(mode: PermissionMode): void {
    this.defaultPermissionMode = mode;
    this.autoApproveAll = mode === "full";
    this.flushPermissionsForMode();
  }

  getSessionPermissionMode(sessionId?: string): PermissionMode {
    if (sessionId) {
      const explicit = this.sessionPermissionModes.get(sessionId);
      if (explicit) return explicit;
      if (this.autoApproveSessions.has(sessionId)) return "full";
    }
    return this.autoApproveAll ? "full" : this.defaultPermissionMode;
  }

  private flushPermissionsForMode(sessionId?: string): void {
    for (const [id, permission] of [...this.permissions.entries()]) {
      const target = record(permission.request.params)?.sessionId;
      const targetStr = typeof target === "string" ? target : undefined;
      if (sessionId && targetStr !== sessionId) continue;
      const mode = this.getSessionPermissionMode(targetStr);
      const decision = evaluatePermissionPolicy(mode, permission.request, targetStr ? this.sessionCwds.get(targetStr) : undefined);
      if (decision === "ask") continue;
      const optionId = pickAllowOption(permission.request, decision === "allow_once");
      if (optionId) {
        this.finishPermission(id, permission, result(id, { outcome: { outcome: "selected", optionId } }));
      }
    }
  }

  private async dispatch(
    connection: AcpConnection | undefined,
    message: JsonRpcRequest,
    timeoutMs: number,
    origin?: AcpChannel,
  ): Promise<JsonRpcResponse> {
    const { id, method } = message;
    const params = record(message.params);
    switch (method) {
      case "initialize":
        this.assertCurrent(connection);
        return result(id, this.initialize?.initialize);
      case "x/ping":
        return result(id, { pong: true, now: new Date().toISOString() });
      case "x/sessions":
        return result(id, await this.listSessions(typeof params?.cwd === "string" ? params.cwd : undefined));
      case "x/permissions": {
        const filterSession = typeof params?.sessionId === "string" && params.sessionId ? params.sessionId : undefined;
        const permissions: Array<{ id: string; sessionId?: string; params: unknown }> = [];
        for (const [permId, permission] of this.permissions.entries()) {
          const target = record(permission.request.params)?.sessionId;
          const targetStr = typeof target === "string" ? target : undefined;
          if (filterSession && targetStr !== filterSession) continue;
          if (origin && permission.owner && permission.owner !== origin) continue;
          if (origin) permission.delivered.add(origin);
          permissions.push({
            id: permId,
            ...(targetStr ? { sessionId: targetStr } : {}),
            params: permission.request.params ?? {},
          });
        }
        return result(id, { permissions });
      }
      case "x/transcript": {
        const sessionId = params?.sessionId;
        const afterSeq = params?.afterSeq;
        if (typeof sessionId !== "string" || !sessionId ||
          (afterSeq !== undefined && (typeof afterSeq !== "number" || !Number.isSafeInteger(afterSeq) || afterSeq < 0))) {
          throw new RpcError({ code: -32602, message: "Expected sessionId and an optional non-negative afterSeq" });
        }
        return result(id, await this.transcript(sessionId, afterSeq));
      }
      case "x/session/auto_approve": {
        const enabled = params?.enabled === true;
        const all = params?.all === true;
        const sessionId = typeof params?.sessionId === "string" && params.sessionId ? params.sessionId : undefined;
        if (all) this.setAutoApproveAll(enabled);
        if (sessionId) this.setSessionAutoApprove(sessionId, enabled);
        return result(id, { ok: true, enabled, all });
      }
      case "x/session/permission_mode": {
        const mode = params?.mode;
        if (!isPermissionMode(mode)) {
          throw new RpcError({ code: -32602, message: "Expected a valid permission mode" });
        }
        const all = params?.all === true;
        const sessionId = typeof params?.sessionId === "string" && params.sessionId ? params.sessionId : undefined;
        if (all) this.setDefaultPermissionMode(mode);
        if (sessionId) this.setSessionPermissionMode(sessionId, mode);
        return result(id, { ok: true, mode, all });
      }
    }

    if (origin && typeof params?.sessionId === "string" && params.sessionId &&
        (method === "session/prompt" || method === "session/resume" || method === "session/load")) {
      this.sessionOwners.set(params.sessionId, origin);
    }
    this.assertCurrent(connection);
    const prepared = await this.prepare(connection, message);
    this.assertCurrent(connection);
    let response: JsonRpcResponse;
    try {
      response = await connection.request(prepared as JsonRpcRequest, timeoutMs);
    } catch (error) {
      if (method === "session/prompt" && typeof params?.sessionId === "string") {
        const msg = error instanceof Error ? error.message : String(error);
        this.callback(() => this.options.onPromptFailed?.(params.sessionId as string, msg));
      }
      throw error;
    }
    if (!response.error) {
      if (method === "session/new" || method === "session/resume" || method === "session/load") {
        const sessionId = record(response.result)?.sessionId ?? params?.sessionId;
        if (typeof sessionId === "string") {
          connection.sessions.add(sessionId);
          if (typeof params?.cwd === "string") this.sessionCwds.set(sessionId, params.cwd);
          if (origin) this.sessionOwners.set(sessionId, origin);
        }
      } else if (method === "session/close" && typeof params?.sessionId === "string") {
        connection.sessions.delete(params.sessionId);
        this.sessionOwners.delete(params.sessionId);
        this.terminals.closeSession?.(params.sessionId);
      } else if (method === "session/prompt" && typeof params?.sessionId === "string") {
        const stopReason = typeof record(response.result)?.stopReason === "string"
          ? String(record(response.result)?.stopReason)
          : "end_turn";
        this.callback(() => this.options.onPromptFinished?.(params.sessionId as string, stopReason));
      }
    } else if (method === "session/prompt" && typeof params?.sessionId === "string") {
      const msg = typeof response.error.message === "string" ? response.error.message : "Prompt failed";
      this.callback(() => this.options.onPromptFailed?.(params.sessionId as string, msg));
    }
    return { ...response, id };
  }

  private async prepare(connection: AcpConnection, message: JsonRpcMessage): Promise<JsonRpcMessage> {
    if (!("method" in message)) return message;
    const params = record(message.params);
    if (["session/new", "session/resume", "session/load"].includes(message.method) && this.options.validateCwd) {
      if (typeof params?.cwd !== "string") throw new RpcError({ code: -32602, message: "Expected a cwd string" });
      try {
        await this.options.validateCwd(params.cwd);
      } catch (error) {
        throw new RpcError({ code: -32602, message: error instanceof Error ? error.message : "Working directory rejected" });
      }
    }
    this.assertCurrent(connection);
    if (message.method === "session/prompt" && typeof params?.sessionId === "string") {
      if (this.loads.has(params.sessionId)) throw new RpcError({ code: -32000, message: "Session history is loading" });
      let nextMessage: JsonRpcMessage = message;
      if (this.options.transformPrompt && Array.isArray(params.prompt)) {
        const transformed = await this.options.transformPrompt(params.prompt);
        this.assertCurrent(connection);
        nextMessage = { ...message, params: { ...params, prompt: transformed } };
      }
      await this.persist(params.sessionId, "user", nextMessage);
      this.assertCurrent(connection);
      return nextMessage;
    }
    return message;
  }

  private async fromAgent(connection: AcpConnection, message: JsonRpcMessage): Promise<void> {
    if (this.connection !== connection || this.stopped || !("method" in message)) return;
    if (message.id !== undefined) {
      if (message.method === "session/request_permission") {
        await this.receivePermission(connection, { ...message, id: message.id });
      } else if (isClientTerminalMethod(message.method)) {
        try {
          const result = await this.terminals.handle(message.method, message.params);
          if (this.connection === connection && !this.stopped) {
            connection.send({ jsonrpc: "2.0", id: message.id, result });
          }
        } catch (error) {
          if (this.connection === connection && !this.stopped) {
            connection.send({
              jsonrpc: "2.0", id: message.id,
              error: error instanceof RpcError ? error.rpc : { code: -32000, message: error instanceof Error ? error.message : String(error) },
            });
          }
        }
      } else {
        connection.send({
          jsonrpc: "2.0", id: message.id,
          error: { code: -32601, message: `Unsupported client method: ${message.method}` },
        });
      }
      return;
    }
    if (message.method === "session/update") {
      const params = record(message.params);
      if (typeof params?.sessionId === "string") {
        const { sessionId } = params;
        const update = record(params.update);
        const load = this.loads.get(sessionId);
        if (load) {
          if (update) load.capture({ sessionId, update });
          return;
        }
        const persisted = await this.persist(sessionId, "update", message);
        if (persisted && update) this.callback(() => this.options.onUpdate?.(sessionId, update));
      }
    }
    if (this.connection !== connection || this.stopped) return;
    for (const channel of [...this.channels.values()]) this.deliver(channel, message);
  }

  private async receivePermission(connection: AcpConnection, request: JsonRpcRequest): Promise<void> {
    const id = "permission:" + randomUUID();
    const sessionId = record(request.params)?.sessionId;
    const sessionStr = typeof sessionId === "string" ? sessionId : undefined;
    if (sessionStr) await this.persist(sessionStr, "permission", request);
    if (this.stopped || this.connection !== connection) return;

    const mode = this.getSessionPermissionMode(sessionStr);
    const decision = evaluatePermissionPolicy(mode, request, sessionStr ? this.sessionCwds.get(sessionStr) : undefined);
    if (decision !== "ask") {
      const optionId = pickAllowOption(request, decision === "allow_once");
      if (optionId) {
        try {
          connection.send({ jsonrpc: "2.0", id: request.id, result: { outcome: { outcome: "selected", optionId } } });
          return;
        } catch (error) {
          this.log("Could not send auto-approved ACP permission response", error);
        }
      }
    }

    const timer = setTimeout(() => this.cancelPermission(id, permission), this.permissionTimeoutMs);
    const owner = sessionStr ? this.sessionOwners.get(sessionStr) : undefined;
    const permission: Permission = { connection, request, timer, delivered: new Set(), ...(owner ? { owner } : {}) };
    this.permissions.set(id, permission);
    const channels = [...this.channels.values()].filter((channel) =>
      (!permission.owner || channel === permission.owner) && !permission.delivered.has(channel));
    for (const channel of channels) permission.delivered.add(channel);
    for (const channel of channels) this.deliver(channel, { ...request, id });
    this.callback(() => this.options.onPermission?.(sessionStr, request));
  }

  private offerPermission(id: string, permission: Permission, channel: AcpChannel): void {
    if (this.stopped || !this.permissions.has(id) || permission.delivered.has(channel) || this.channels.get(channel.id) !== channel) return;
    if (permission.owner && permission.owner !== channel) return;
    permission.delivered.add(channel);
    this.deliver(channel, { ...permission.request, id });
  }

  private cancelPermission(id: string, permission: Permission): void {
    this.finishPermission(id, permission, result(id, { outcome: { outcome: "cancelled" } }));
  }

  private finishPermission(id: string, permission: Permission, response: JsonRpcResponse): void {
    if (!this.permissions.delete(id)) return;
    clearTimeout(permission.timer);
    try {
      permission.connection.send({ ...response, id: permission.request.id });
    } catch (error) {
      this.log("Could not send ACP permission response", error);
    }
    const target = record(permission.request.params)?.sessionId;
    const outcome = record(record(response.result)?.outcome)?.outcome;
    const resolved: JsonRpcMessage = {
      jsonrpc: "2.0",
      method: "x/permission/resolved",
      params: {
        id,
        ...(typeof target === "string" ? { sessionId: target } : {}),
        outcome: typeof outcome === "string" ? outcome : "resolved",
      },
    };
    for (const channel of [...this.channels.values()]) this.deliver(channel, resolved);
  }

  private processFailed(connection: AcpConnection, error: AcpProcessError): void {
    if (this.connection !== connection) return;
    this.terminals.closeAll();
    this.connection = undefined;
    this.initialize = undefined;
    this.starting = undefined;
    for (const load of this.loads.values()) load.finish();
    for (const [id, permission] of this.permissions) {
      clearTimeout(permission.timer);
      this.permissions.delete(id);
      const target = record(permission.request.params)?.sessionId;
      const resolved: JsonRpcMessage = {
        jsonrpc: "2.0",
        method: "x/permission/resolved",
        params: {
          id,
          ...(typeof target === "string" ? { sessionId: target } : {}),
          outcome: "cancelled",
        },
      };
      for (const channel of [...this.channels.values()]) this.deliver(channel, resolved);
    }
    this.cleanup = connection.terminate(false).catch((cause) => this.log("Could not clean up ACP process", cause));
    this.setState("error", error);
  }

  private assertCurrent(connection: AcpConnection | undefined): asserts connection is AcpConnection {
    if (this.stopped) throw this.stoppedError();
    if (!connection || this.connection !== connection) throw new AcpProcessError("agent-not-running", "ACP agent is not running");
    connection.assertActive();
  }

  private stoppedError(): AcpProcessError {
    return new AcpProcessError("agent-stopped", "ACP hub is stopped");
  }

  private async persist(sessionId: string, kind: TranscriptEntry["kind"], message: JsonRpcMessage): Promise<boolean> {
    try {
      await this.transcripts.append(sessionId, kind, message);
      return true;
    } catch (error) {
      this.log("Could not persist ACP transcript entry", error);
      return false;
    }
  }

  private deliver(channel: AcpChannel, message: JsonRpcMessage): void {
    if (this.channels.get(channel.id) === channel) this.callback(() => channel.json(JSON.stringify(message)));
  }

  private setState(state: HubState, detail?: unknown): void {
    this.currentState = state;
    this.callback(() => this.options.onState?.(state, detail));
  }

  private protocolError(error: Error): void {
    this.log("ACP protocol error", error);
    this.callback(() => this.options.onState?.(this.state, error));
  }

  private callback(run: () => void): void {
    try {
      void Promise.resolve(run()).catch((error) => this.log("ACP callback failed", error));
    } catch (error) {
      this.log("ACP callback failed", error);
    }
  }

  private log(message: string, detail: unknown): void {
    try {
      void Promise.resolve(this.options.logger?.warn(message, detail)).catch(() => {});
    } catch {
      // Logging must not interrupt process supervision.
    }
  }
}

export type { JsonRpcMessage, JsonRpcRequest, PermissionMode, TranscriptEntry };