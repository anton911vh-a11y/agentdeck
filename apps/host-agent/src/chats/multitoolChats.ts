import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type { AcpInitializeResult } from "@agentdeck/protocol";
import type { AgentQuotaInfo, ChatBranchRequest, ChatMessage, ChatNewRequest, ChatOpenResult, ChatSummary, ChatToolCall, PermissionMode, SubagentSettings } from "@agentdeck/protocol";
import type { Logger } from "@agentdeck/acp-bridge";
import { agentDeckHome, loadAgentPrefs, normalizePermissionMode, saveAgentPrefs } from "../config.ts";
import { findMultiToolAsar, findMultiToolDatabasePath, multiToolGatewayEnv, parseMultiToolQuota, readMultiToolGatewayToken, readMultiToolModelCatalog, readMultiToolQuota } from "../multitoolAgent.ts";
import {
  asArray, asRecord, asText, formatBranchContext, isoDate, isTemporaryCwd, newestFirst, PERMISSION_MODE_OPTIONS,
  recentHistory, sliceMessagesForBranch, toolText, type CustomChatBackend, type UpdateCallback,
} from "./types.ts";

const SIDECAR_SCRIPT = [
  'import fs from "node:fs";',
  'import path from "node:path";',
  'import { pathToFileURL } from "node:url";',
  'const asar = process.env.AGENTDECK_MULTITOOL_ASAR;',
  'const port = Number(process.env.AGENTDECK_MULTITOOL_PORT);',
  'const password = process.env.OPENCODE_SERVER_PASSWORD;',
  'const startup = JSON.parse(fs.readFileSync(path.join(asar, "out/main/startup-imports.json"), "utf8"));',
  'const mod = await import(pathToFileURL(path.join(asar, "out/main", startup.sidecar)).href);',
  'try { await mod.Log?.init?.({ level: "WARN" }); } catch {}',
  'const listener = await mod.Server.listen({ port, hostname: "127.0.0.1", username: "opencode", password, cors: ["oc://renderer"] });',
  'console.log("AGENTDECK_MULTITOOL_READY " + listener.port);',
  'const parentPid = Number(process.env.AGENTDECK_PARENT_PID || "0");',
  'if (Number.isInteger(parentPid) && parentPid > 0) {',
  '  setInterval(() => { try { process.kill(parentPid, 0); } catch { try { listener.stop(true); } catch {} process.exit(0); } }, 2000).unref();',
  '}',
  'let stopping = false;',
  'const stop = () => { if (stopping) return; stopping = true; Promise.resolve(listener.stop(true)).finally(() => process.exit(0)); setTimeout(() => process.exit(0), 1500).unref(); };',
  'process.on("SIGTERM", stop); process.on("SIGINT", stop);',
].join("\n");

type PendingTurn = {
  sessionId: string;
  resolve: (result: { stopReason: "end_turn" | "cancelled" | "error"; error?: string }) => void;
  cancelled: boolean;
  error?: string;
  text: string;
  parts: Map<string, { type: string; sent: number }>;
  roles: Map<string, string>;
  tools: Set<string>;
  timer: NodeJS.Timeout;
};

interface MultiToolSession {
  id: string; title?: string; directory?: string; parentID?: string; time?: { created?: number; updated?: number };
}

interface MultiToolProviderModel {
  id: string; providerID: string; name?: string;
}

interface MultiToolProvider {
  id: string; name?: string; models?: Record<string, MultiToolProviderModel>;
}

interface MultiToolModelSelection { providerID: string; modelID: string; variant?: string; }

export interface MultiToolChatsOptions {
  executable: string;
  deckHome?: string;
  workspaces?: string[];
  logger?: Logger;
  validateCwd?: (cwd: string) => Promise<unknown>;
  prefs?: { permissionMode?: PermissionMode; autoApproveAll?: boolean; defaultModel?: string; defaultEffort?: string };
  onTurnFinished?: (sessionId: string, stopReason: "end_turn" | "cancelled" | "error") => void;
}

function errorMessage(error: unknown): string {
  if (!error) return "";
  if (typeof error === "string") return error;
  const rec = asRecord(error);
  const data = asRecord(rec.data);
  const message = asText(rec.message) ?? asText(data.message) ?? asText(data.cause) ?? asText(rec.cause) ?? "";
  const name = asText(rec.name);
  return [name, message].filter(Boolean).join(": ") || JSON.stringify(rec).slice(0, 500);
}

function selectModelFromMessage(messages: unknown[]): MultiToolModelSelection | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const info = asRecord(asRecord(messages[i]).info);
    const modelID = asText(info.modelID) ?? asText(asRecord(info.model).modelID);
    const providerID = asText(info.providerID) ?? asText(asRecord(info.model).providerID);
    if (modelID && providerID) return { providerID, modelID, ...(asText(info.variant) ? { variant: asText(info.variant) } : {}) };
    const model = asRecord(info.model);
    if (asText(model.id) && asText(model.providerID)) return { providerID: asText(model.providerID)!, modelID: asText(model.id)! };
  }
  return undefined;
}

function mapMultiToolMessages(messages: unknown[]): ChatMessage[] {
  const result: ChatMessage[] = [];
  let index = 0;
  for (const raw of messages) {
    const message = asRecord(raw);
    const info = asRecord(message.info);
    const parts = asArray(message.parts).map(asRecord);
    const role = asText(info.role) === "user" ? "user" : "assistant";
    const at = isoDate(asRecord(info.time).created);
    const id = asText(info.id) ?? "mt-" + index++;
    if (role === "user") {
      const texts: string[] = [];
      const images: { data: string; mimeType: string; name?: string }[] = [];
      for (const part of parts) {
        if (part.type === "text" && !part.synthetic) {
          const text = asText(part.text) ?? "";
          if (text.startsWith("<system-reminder>")) continue;
          texts.push(text);
        } else if (part.type === "file") {
          const mime = asText(part.mime) ?? asText(part.mimeType) ?? "";
          const url = asText(part.url) ?? "";
          const file = asText(part.filename) ?? asText(part.name) ?? "file";
          const match = /^data:([^;,]+);base64,(.*)$/s.exec(url);
          if (mime.startsWith("image/") && match) images.push({ data: match[2], mimeType: match[1], name: file });
          else texts.push("[Файл: " + file + "]");
        }
      }
      const text = texts.join("\n").trim();
      if (text || images.length) result.push({ id, role, text, ...(images.length ? { images } : {}), ...(at ? { at } : {}) });
      continue;
    }
    const textParts: string[] = [];
    const thinkingParts: string[] = [];
    const tools: ChatToolCall[] = [];
    for (const part of parts) {
      if (part.type === "text") {
        const text = asText(part.text) ?? "";
        if (text && !part.synthetic) textParts.push(text);
      } else if (part.type === "reasoning") {
        const text = asText(part.text) ?? "";
        if (text) thinkingParts.push(text);
      } else if (part.type === "tool") {
        const state = asRecord(part.state);
        const callId = asText(part.callID) ?? asText(part.id) ?? "tool-" + index;
        let status = asText(state.status) ?? "completed";
        if (status === "error" || status === "failed") status = "failed";
        else if (status === "running") status = "running";
        else if (status === "pending") status = "pending";
        const rawInput = state.input;
        const rawOutput = state.output ?? state.error;
        tools.push({
          id: callId,
          name: asText(part.tool) ?? "tool",
          title: asText(state.title) ?? asText(part.tool) ?? "tool",
          status,
          ...(rawInput !== undefined ? { input: toolText(rawInput) ?? "" } : {}),
          ...(rawOutput !== undefined ? { output: toolText(rawOutput) ?? "" } : {}),
        });
      }
    }
    let text = textParts.join("\n").trim();
    if (info.error) {
      const errText = "⚠️ " + errorMessage(info.error);
      text = text ? text + "\n\n" + errText : errText;
    }
    const thinking = thinkingParts.join("\n\n").trim();
    if (text || thinking || tools.length) result.push({ id, role: "assistant", text, ...(thinking ? { thinking } : {}), ...(tools.length ? { tools } : {}), ...(at ? { at } : {}) });
  }
  return result;
}

export class MultiToolChats implements CustomChatBackend {
  private readonly deckHome: string;
  private readonly workspaces: string[];
  private readonly executable: string;
  private readonly logger?: Logger;
  private readonly validateCwd?: (cwd: string) => Promise<unknown>;
  private readonly onTurnFinished?: (sessionId: string, stopReason: "end_turn" | "cancelled" | "error") => void;
  private readonly emitUpdate?: UpdateCallback;
  private readonly prefs;

  private child?: ChildProcess;
  private childExit?: Promise<void>;
  private port = 0;
  private password = "";
  private baseUrl = "";
  private startPromise?: Promise<void>;
  private stopping = false;
  private sseAbort?: AbortController;
  private sseReconnectTimer?: NodeJS.Timeout;
  private sseConnectedResolve?: () => void;
  private sseHasConnected = false;
  private readonly pending = new Map<string, PendingTurn>();
  private readonly sessionCwds = new Map<string, string>();
  private readonly sessionModels = new Map<string, MultiToolModelSelection>();
  private readonly sessionEffort = new Map<string, string>();
  private readonly sessionPermission = new Map<string, PermissionMode>();
  private readonly branchPrefix = new Map<string, string>();
  private providerCache?: { at: number; providers: MultiToolProvider[]; connected: string[]; defaults: Record<string, string> };
  private latestQuota?: AgentQuotaInfo;
  private quotaFetchedAt = 0;
  private quotaLastAttemptAt = 0;
  private quotaFetch?: Promise<AgentQuotaInfo | undefined>;
  private readonly knownSessions = new Set<string>();

  constructor(options: MultiToolChatsOptions, emitUpdate?: UpdateCallback) {
    this.deckHome = options.deckHome ?? agentDeckHome();
    this.workspaces = options.workspaces ?? [];
    this.executable = options.executable;
    this.logger = options.logger;
    this.validateCwd = options.validateCwd;
    this.onTurnFinished = options.onTurnFinished;
    this.emitUpdate = emitUpdate;
    this.prefs = options.prefs ?? {};
  }

  private get sessionStorePath(): string { return join(this.deckHome, "multitool-sessions.json"); }

  private async loadSessionState(): Promise<void> {
    try {
      const { readJson } = await import("../config.ts");
      const raw = asRecord(readJson(this.sessionStorePath));
      for (const [id, value] of Object.entries(asRecord(raw.models))) {
        const rec = asRecord(value);
        const providerID = asText(rec.providerID); const modelID = asText(rec.modelID);
        if (providerID && modelID) this.sessionModels.set(id, { providerID, modelID, ...(asText(rec.variant) ? { variant: asText(rec.variant) } : {}) });
      }
      for (const [id, value] of Object.entries(asRecord(raw.cwds))) { const cwd = asText(value); if (cwd) this.sessionCwds.set(id, cwd); }
    } catch { /* no saved state yet */ }
  }
  private stateLoaded = false;
  private async ensureStateLoaded(): Promise<void> { if (!this.stateLoaded) { this.stateLoaded = true; await this.loadSessionState(); } }

  private async saveSessionState(): Promise<void> {
    try {
      const { writeJson } = await import("../config.ts");
      await mkdir(this.deckHome, { recursive: true, mode: 0o700 });
      writeJson(this.sessionStorePath, {
        models: Object.fromEntries(this.sessionModels.entries()),
        cwds: Object.fromEntries(this.sessionCwds.entries()),
      });
    } catch { /* non-fatal */ }
  }

  private async freePort(): Promise<number> {
    return new Promise((resolve, reject) => {
      const server = createServer();
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        const port = typeof address === "object" && address ? address.port : 0;
        server.close(() => resolve(port));
      });
    });
  }

  private async writeSidecarScript(): Promise<string> {
    const path = join(this.deckHome, "multitool-sidecar.mjs");
    await mkdir(this.deckHome, { recursive: true, mode: 0o700 });
    await writeFile(path, SIDECAR_SCRIPT, { mode: 0o600 });
    return path;
  }

  private async startSidecar(): Promise<void> {
    if (this.stopping) throw new Error("MultiTool connector is stopping");
    const asar = await findMultiToolAsar(this.executable);
    if (!asar) throw new Error("MultiTool app.asar not found next to " + this.executable);
    this.port = await this.freePort();
    this.password = randomBytes(24).toString("hex");
    const script = await this.writeSidecarScript();
    const token = await readMultiToolGatewayToken();
    const modelCatalog = token ? await readMultiToolModelCatalog(token.token).catch(() => undefined) : undefined;
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...multiToolGatewayEnv(token?.token),
      ...(modelCatalog ? { GIGATOOL_MODEL_CATALOG: JSON.stringify(modelCatalog) } : {}),
      ELECTRON_RUN_AS_NODE: "1",
      OPENCODE_CLIENT: "desktop",
      OPENCODE_SERVER_USERNAME: "opencode",
      OPENCODE_SERVER_PASSWORD: this.password,
      AGENTDECK_MULTITOOL_ASAR: asar,
      AGENTDECK_MULTITOOL_PORT: String(this.port),
      AGENTDECK_PARENT_PID: String(process.pid),
    };
    let stderr = "";
    let stdout = "";
    const child = spawn(this.executable, [script], {
      cwd: this.workspaces[0] ?? homedir(), env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
    });
    this.child = child;
    let exited = false;
    const exitPromise = new Promise<void>(resolve => {
      child.once("exit", () => { exited = true; resolve(); });
      child.once("error", () => { exited = true; resolve(); });
    });
    this.childExit = exitPromise;
    child.stderr?.on("data", (chunk: Buffer) => { stderr = (stderr + String(chunk)).slice(-4_000); });
    const ready = new Promise<number>((resolve, reject) => {
      let buffer = "";
      const timer = setTimeout(() => reject(new Error("MultiTool sidecar did not start in time" + (stderr ? ": " + stderr.slice(-400) : ""))), 25_000);
      child.stdout?.on("data", (chunk: Buffer) => {
        buffer += String(chunk);
        const match = /AGENTDECK_MULTITOOL_READY (\d+)/.exec(buffer);
        if (match) { clearTimeout(timer); resolve(Number(match[1])); }
      });
      child.once("exit", code => { clearTimeout(timer); reject(new Error("MultiTool sidecar exited with code " + code + (stderr ? ": " + stderr.slice(-400) : ""))); });
      child.once("error", error => { clearTimeout(timer); reject(error); });
    });
    const actualPort = await ready;
    this.port = actualPort;
    this.baseUrl = "http://127.0.0.1:" + actualPort;
    this.sseHasConnected = false;
    const sseReady = new Promise<void>(resolve => { this.sseConnectedResolve = resolve; setTimeout(resolve, 2_500); });
    this.startEventStream();
    await sseReady;
    void exitPromise.then(() => {
      if (this.child === child && !this.stopping) {
        this.child = undefined;
        this.baseUrl = "";
        this.sseAbort?.abort();
        this.failPending("MultiTool sidecar stopped");
      }
    });
    if (token) this.logger?.info?.("MultiTool sidecar started with gateway credentials");
    else this.logger?.warn("MultiTool sidecar started without gateway token; prompts may fail with credentials error");
    void stderr;
    void exited;
  }

  private async ensureSidecar(): Promise<void> {
    if (this.stopping) throw new Error("MultiTool connector is stopping");
    if (this.baseUrl && this.child && !this.child.killed) return;
    if (this.startPromise) return this.startPromise;
    this.startPromise = this.startSidecar().finally(() => { this.startPromise = undefined; });
    return this.startPromise;
  }

  private authHeader(): string { return "Basic " + Buffer.from("opencode:" + this.password).toString("base64"); }

  private async api<T = unknown>(method: string, path: string, body?: unknown, opts?: { directory?: string; timeoutMs?: number }): Promise<T> {
    await this.ensureSidecar();
    const headers: Record<string, string> = { authorization: this.authHeader() };
    if (opts?.directory) headers["x-opencode-directory"] = opts.directory;
    if (body !== undefined) headers["content-type"] = "application/json";
    const response = await fetch(this.baseUrl + path, {
      method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(opts?.timeoutMs ?? 30_000),
    });
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      throw new Error("MultiTool API " + method + " " + path + " failed: " + response.status + " " + text.slice(0, 500));
    }
    if (response.status === 204) return undefined as T;
    const text = await response.text();
    if (!text) return undefined as T;
    try { return JSON.parse(text) as T; } catch { return text as T; }
  }

  private async fetchSessions(directory: string, timeoutMs = 30_000): Promise<MultiToolSession[]> {
    return asArray(await this.api("GET", "/session", undefined, { directory, timeoutMs })).map(asRecord) as unknown as MultiToolSession[];
  }

  private startEventStream(): void {
    if (this.stopping || !this.baseUrl) return;
    const controller = new AbortController();
    this.sseAbort = controller;
    const run = async () => {
      try {
        const response = await fetch(this.baseUrl + "/event", {
          headers: { authorization: this.authHeader(), accept: "text/event-stream" }, signal: controller.signal,
        });
        if (!response.ok || !response.body) throw new Error("SSE " + response.status);
        this.sseHasConnected = true; this.sseConnectedResolve?.(); this.sseConnectedResolve = undefined;
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let idx: number;
          while ((idx = buffer.indexOf("\n")) >= 0) {
            const line = buffer.slice(0, idx).replace(/\r$/, "");
            buffer = buffer.slice(idx + 1);
            if (!line.startsWith("data:")) continue;
            const data = line.slice(5).trim();
            if (!data) continue;
            try { this.handleEvent(JSON.parse(data) as Record<string, unknown>); } catch { /* ignore malformed event */ }
          }
        }
      } catch (error) {
        if (!controller.signal.aborted) this.logger?.warn("MultiTool event stream disconnected", error instanceof Error ? error.message : String(error));
      } finally {
        if (this.sseAbort === controller) this.sseAbort = undefined;
        if (!this.stopping && !controller.signal.aborted) {
          this.sseReconnectTimer = setTimeout(() => this.startEventStream(), 1_500);
          this.sseReconnectTimer.unref?.();
        }
      }
    };
    void run();
  }

  private emit(sessionId: string, update: { sessionUpdate: string } & Record<string, unknown>): void {
    this.emitUpdate?.(sessionId, update);
  }

  private finishPending(sessionId: string, result: { stopReason: "end_turn" | "cancelled" | "error"; error?: string }): void {
    const pending = this.pending.get(sessionId);
    if (!pending) return;
    this.pending.delete(sessionId);
    clearTimeout(pending.timer);
    const stopReason = pending.cancelled ? "cancelled" : result.stopReason;
    if (pending.cancelled) result = { stopReason: "cancelled" };
    pending.resolve({ ...result, stopReason, ...(result.error ? { error: result.error } : {}) });
    this.onTurnFinished?.(sessionId, stopReason);
  }

  private failPending(message: string): void {
    for (const [sessionId, pending] of [...this.pending.entries()]) {
      this.pending.delete(sessionId); clearTimeout(pending.timer);
      pending.resolve({ stopReason: "error", error: message });
      this.onTurnFinished?.(sessionId, "error");
    }
  }

  private handleEvent(event: Record<string, unknown>): void {
    const type = asText(event.type) ?? "";
    const properties = asRecord(event.properties);
    const sessionId = asText(properties.sessionID);
    if (!sessionId) return;
    const pending = this.pending.get(sessionId);
    if (!pending) return;
    if (type === "message.updated") {
      const info = asRecord(properties.info);
      const id = asText(info.id); const role = asText(info.role);
      if (id && role) pending.roles.set(id, role);
      if (info.error) pending.error = errorMessage(info.error);
    } else if (type === "message.part.updated") {
      const part = asRecord(properties.part);
      const partId = asText(part.id) ?? "";
      const partType = asText(part.type) ?? "";
      if (partId) {
        const known = pending.parts.get(partId);
        pending.parts.set(partId, { type: partType || known?.type || "text", sent: known?.sent ?? 0 });
      }
      if (partType === "text" || partType === "reasoning") {
        const messageId = asText(part.messageID) ?? "";
        const role = pending.roles.get(messageId);
        if (role && role !== "assistant") return;
        const text = asText(part.text) ?? "";
        const state = pending.parts.get(partId) ?? { type: partType, sent: 0 };
        if (text.length > state.sent) {
          const delta = text.slice(state.sent);
          state.sent = text.length; pending.parts.set(partId, state);
          pending.text += delta;
          this.emit(sessionId, { sessionUpdate: partType === "reasoning" ? "agent_thought_chunk" : "agent_message_chunk", content: { type: "text", text: delta } });
        }
      } else if (partType === "tool") {
        const callId = asText(part.callID) ?? partId;
        const state = asRecord(part.state);
        let status = asText(state.status) ?? "pending";
        if (status === "error" || status === "failed") status = "failed";
        const rawInput = state.input;
        const rawOutput = state.output ?? state.error;
        const first = !pending.tools.has(callId);
        pending.tools.add(callId);
        const update: { sessionUpdate: string } & Record<string, unknown> = {
          sessionUpdate: first ? "tool_call" : "tool_call_update",
          toolCallId: callId, name: asText(part.tool) ?? "tool", title: asText(state.title) ?? asText(part.tool) ?? "tool", status,
          ...(first && rawInput !== undefined ? { rawInput } : {}),
        };
        if (rawOutput !== undefined) update.content = [{ type: "content", content: { type: "text", text: toolText(rawOutput) ?? "" } }];
        this.emit(sessionId, update);
      }
    } else if (type === "message.part.delta") {
      const partId = asText(properties.partID) ?? "";
      const messageId = asText(properties.messageID) ?? "";
      const field = asText(properties.field) ?? "";
      const delta = asText(properties.delta) ?? "";
      if (!partId || !delta) return;
      const role = pending.roles.get(messageId);
      if (role && role !== "assistant") return;
      const state = pending.parts.get(partId) ?? { type: "text", sent: 0 };
      if (field === "text") {
        state.sent += delta.length; pending.parts.set(partId, state);
        pending.text += delta;
        this.emit(sessionId, { sessionUpdate: state.type === "reasoning" ? "agent_thought_chunk" : "agent_message_chunk", content: { type: "text", text: delta } });
      }
    } else if (type === "session.error") {
      pending.error = pending.error ?? errorMessage(properties.error);
    } else if (type === "session.idle") {
      if (pending.error) this.finishPending(sessionId, { stopReason: "error", error: pending.error });
      else this.finishPending(sessionId, { stopReason: "end_turn" });
    }
  }

  private async refreshProviders(force = false): Promise<{ providers: MultiToolProvider[]; connected: string[]; defaults: Record<string, string> }> {
    if (!force && this.providerCache && Date.now() - this.providerCache.at < 60_000) return this.providerCache;
    const raw = asRecord(await this.api("GET", "/provider"));
    const providers = asArray(raw.all).map(asRecord) as unknown as MultiToolProvider[];
    const connected = asArray(raw.connected).filter((x): x is string => typeof x === "string");
    const defaults = asRecord(raw.default) as Record<string, string>;
    this.providerCache = { at: Date.now(), providers, connected, defaults };
    return this.providerCache;
  }

  private fetchQuota(): Promise<AgentQuotaInfo | undefined> {
    if (this.quotaFetch) return this.quotaFetch;
    const fetchPromise = (async () => {
      this.quotaLastAttemptAt = Date.now();
      try {
        const token = await readMultiToolGatewayToken();
        const payload = token ? await readMultiToolQuota(token.token) : undefined;
        const parsed = parseMultiToolQuota(payload);
        if (parsed) {
          const changed = JSON.stringify(parsed) !== JSON.stringify(this.latestQuota);
          this.latestQuota = parsed;
          this.quotaFetchedAt = Date.now();
          if (changed && this.knownSessions.size > 0) {
            for (const sessionId of this.knownSessions) {
              this.emit(sessionId, { sessionUpdate: "quota_update", quota: parsed });
            }
          }
        }
      } catch {
        // Non-fatal: keep the previous quota if the gateway is unreachable.
      }
      return this.latestQuota;
    })().finally(() => {
      if (this.quotaFetch === fetchPromise) this.quotaFetch = undefined;
    });
    this.quotaFetch = fetchPromise;
    return fetchPromise;
  }

  private async refreshQuota(force = false): Promise<AgentQuotaInfo | undefined> {
    const now = Date.now();
    const fresh = Boolean(this.latestQuota) && now - this.quotaFetchedAt < 30_000;
    if (!force && fresh) return this.latestQuota;
    if (this.latestQuota) {
      // Serve the cached counters immediately and refresh them in the background.
      if (!this.quotaFetch && now - this.quotaLastAttemptAt >= 5_000) void this.fetchQuota();
      return this.latestQuota;
    }
    return this.fetchQuota();
  }

  private defaultModel(): MultiToolModelSelection {
    const configured = this.prefs.defaultModel;
    if (configured && configured.includes("/")) { const idx = configured.indexOf("/"); return { providerID: configured.slice(0, idx), modelID: configured.slice(idx + 1) }; }
    return { providerID: "deepseek", modelID: "deepseek-v4-flash" };
  }

  private selectionValue(selection?: MultiToolModelSelection): string {
    const value = selection ?? this.defaultModel();
    return value.providerID + "/" + value.modelID;
  }

  private parseModelValue(value: string): MultiToolModelSelection {
    const slash = value.indexOf("/");
    if (slash <= 0) return { providerID: "deepseek", modelID: value };
    return { providerID: value.slice(0, slash), modelID: value.slice(slash + 1) };
  }

  private buildOptions(sessionId?: string): unknown[] {
    const cache = this.providerCache;
    const connected = new Set(cache?.connected ?? []);
    const providers = (cache?.providers ?? []).filter(p => connected.size === 0 || connected.has(p.id));
    const modelChoices: { value: string; name: string }[] = [];
    for (const provider of providers) {
      for (const model of Object.values(provider.models ?? {})) {
        modelChoices.push({ value: provider.id + "/" + model.id, name: (provider.name || provider.id) + " / " + (model.name || model.id) });
      }
    }
    const current = this.sessionModels.get(sessionId ?? "") ?? this.defaultModel();
    const currentValue = this.selectionValue(current);
    if (!modelChoices.some(choice => choice.value === currentValue)) modelChoices.unshift({ value: currentValue, name: currentValue });
    const mode = this.currentPermissionMode(sessionId);
    return [
      { id: "model", name: "Модель", category: "model", type: "select", currentValue, options: modelChoices },
      { id: "effort", name: "Усилие", category: "thought_level", type: "select",
        currentValue: this.sessionEffort.get(sessionId ?? "") ?? this.prefs.defaultEffort ?? "medium",
        options: ["low", "medium", "high", "max"].map(v => ({ value: v, name: v })) },
      { id: "permission_mode", name: "Разрешения", category: "permission", type: "select", currentValue: mode,
        options: PERMISSION_MODE_OPTIONS.map(o => ({ value: o.value, name: o.name, description: o.description })) },
    ];
  }

  private currentPermissionMode(sessionId?: string): PermissionMode {
    if (sessionId) { const known = this.sessionPermission.get(sessionId); if (known) return known; }
    if (this.prefs.autoApproveAll) return "full";
    return normalizePermissionMode(this.prefs.permissionMode, "ask_major");
  }

  promptPrefix(sessionId: string): string | undefined {
    const ctx = this.branchPrefix.get(sessionId);
    if (ctx) this.branchPrefix.delete(sessionId);
    return ctx;
  }

  async initialize(): Promise<AcpInitializeResult> {
    await this.ensureStateLoaded();
    await this.ensureSidecar();
    return { protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: "MultiTool", version: "1.0" } } as unknown as AcpInitializeResult;
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.sseAbort?.abort();
    if (this.sseReconnectTimer) clearTimeout(this.sseReconnectTimer);
    for (const pending of this.pending.values()) clearTimeout(pending.timer);
    this.failPending("MultiTool connector stopped");
    const child = this.child;
    if (child && child.exitCode === null) {
      try { child.kill("SIGTERM"); } catch {}
      await Promise.race([this.childExit ?? Promise.resolve(), new Promise(resolve => setTimeout(resolve, 1_500))]);
      if (child.exitCode === null) { try { child.kill("SIGKILL"); } catch {} }
    }
    this.child = undefined; this.baseUrl = ""; this.port = 0;
    this.pending.clear();
  }

  hasActiveWork(): boolean { return this.pending.size > 0; }

  async options(force = false): Promise<{ configOptions?: unknown[]; subagentSettings?: SubagentSettings; quota?: AgentQuotaInfo }> {
    await this.ensureStateLoaded();
    await this.ensureSidecar();
    await this.refreshProviders(force);
    const quota = await this.refreshQuota(force);
    return { configOptions: this.buildOptions(), ...(quota ? { quota } : {}) };
  }

  async setConfigOption(sessionId: string, configId: string, value: string): Promise<{ configOptions: unknown[] }> {
    await this.ensureStateLoaded();
    if (configId === "model") {
      const selection = this.parseModelValue(value);
      this.sessionModels.set(sessionId, selection);
      await this.saveSessionState();
    } else if (configId === "effort") {
      this.sessionEffort.set(sessionId, value);
    } else if (configId === "permission_mode") {
      try { if (!["plan", "ask_all", "ask_major", "project", "full"].includes(value)) throw new Error("Invalid permission mode"); this.sessionPermission.set(sessionId, value as PermissionMode); } catch { /* ignore invalid */ }
    }
    return { configOptions: this.buildOptions(sessionId) };
  }

  private inWorkspace(cwd: string): boolean {
    if (!this.workspaces.length) return true;
    return this.workspaces.some(root => {
      const clean = root.replace(/[\\/]+$/, "");
      return cwd === clean || cwd.startsWith(clean + "/") || cwd.startsWith(clean + "\\");
    });
  }

  /** Read session summaries from MultiTool's SQLite database (fast, all projects). */
  private async listFromDatabase(): Promise<ChatSummary[] | undefined> {
    const dbPath = await findMultiToolDatabasePath();
    if (!dbPath) return undefined;
    try {
      const sqlite = await import("node:sqlite") as unknown as {
        DatabaseSync: new (path: string, options?: { readOnly?: boolean }) => {
          prepare: (sql: string) => { all: () => Array<Record<string, unknown>> };
          close: () => void;
        };
      };
      const db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
      let rows: Array<Record<string, unknown>> = [];
      try {
        rows = db.prepare("select id, title, directory, parent_id, time_updated, time_created, time_archived from session").all();
      } finally {
        db.close();
      }
      const chats: ChatSummary[] = [];
      const seen = new Set<string>();
      for (const row of rows) {
        const id = asText(row.id); const cwd = asText(row.directory);
        if (!id || !cwd || seen.has(id) || row.parent_id || row.time_archived) continue;
        if (!this.inWorkspace(cwd) || isTemporaryCwd(cwd)) continue;
        seen.add(id);
        this.sessionCwds.set(id, cwd);
        chats.push({
          id, cwd, title: asText(row.title) || "Untitled chat",
          updatedAt: isoDate(row.time_updated ?? row.time_created),
          source: "multitool" as const, agentId: "multitool",
          project: basename(cwd), projectPath: cwd, main: true,
        });
      }
      return newestFirst(chats);
    } catch (error) {
      this.logger?.warn("Could not list MultiTool sessions from SQLite", error instanceof Error ? error.message : String(error));
      return undefined;
    }
  }

  async list(): Promise<ChatSummary[]> {
    await this.ensureStateLoaded();
    await this.ensureSidecar();
    const databaseChats = await this.listFromDatabase();
    if (databaseChats) return databaseChats;
    const directories = [...new Set(this.workspaces.filter(Boolean))];
    if (!directories.length) directories.push(homedir());
    const chats: ChatSummary[] = [];
    const seen = new Set<string>();
    for (const directory of directories) {
      try {
        const sessions = await this.fetchSessions(directory, 8_000);
        for (const session of sessions) {
          if (!session.id || session.parentID || seen.has(session.id)) continue;
          const cwd = session.directory || directory;
          if (isTemporaryCwd(cwd)) continue;
          seen.add(session.id);
          this.sessionCwds.set(session.id, cwd);
          chats.push({
            id: session.id, cwd, title: session.title || "Untitled chat",
            updatedAt: isoDate(session.time?.updated ?? session.time?.created),
            source: "multitool" as const, agentId: "multitool",
            project: basename(cwd), projectPath: cwd, main: true,
          });
        }
      } catch (error) {
        this.logger?.warn("Could not list MultiTool sessions in " + directory, error instanceof Error ? error.message : String(error));
      }
    }
    return newestFirst(chats);
  }

  async open(sessionId: string): Promise<ChatOpenResult> {
    await this.ensureStateLoaded();
    const summary = (await this.list()).find(chat => chat.id === sessionId);
    if (!summary) throw new Error("MultiTool chat was not found");
    this.knownSessions.add(sessionId);
    const cwd = this.sessionCwds.get(sessionId) ?? summary.cwd;
    const rawMessages = asArray(await this.api("GET", "/session/" + encodeURIComponent(sessionId) + "/message", undefined, { directory: cwd }));
    const messages = mapMultiToolMessages(rawMessages);
    if (!this.sessionModels.has(sessionId)) {
      const selection = selectModelFromMessage(rawMessages);
      if (selection) this.sessionModels.set(sessionId, selection);
    }
    const mode = this.currentPermissionMode(sessionId);
    this.sessionPermission.set(sessionId, mode);
    const { messages: recent, truncated } = recentHistory(messages);
    const quota = await this.refreshQuota();
    return {
      sessionId, cwd, title: summary.title,
      messages: recent, ...(truncated ? { truncated } : {}),
      configOptions: this.buildOptions(sessionId),
      permissionMode: mode,
      ...(mode === "full" ? { autoApprove: true } : {}),
      ...(quota ? { quota } : {}),
    };
  }

  async branch(req: ChatBranchRequest): Promise<ChatOpenResult> {
    const orig = await this.open(req.chatId);
    const sliced = sliceMessagesForBranch(orig.messages, req.messageText);
    const created = await this.new({ cwd: orig.cwd });
    const model = this.sessionModels.get(req.chatId) ?? this.defaultModel();
    this.sessionModels.set(created.sessionId, model);
    this.branchPrefix.set(created.sessionId, formatBranchContext(sliced, orig.title, req.quote));
    return {
      ...created,
      title: (orig.title || "Чат") + " · ветка",
      messages: recentHistory(sliced).messages,
      configOptions: this.buildOptions(created.sessionId),
      forkedFrom: req.chatId,
      ...(req.quote ? { seedQuote: req.quote } : {}),
      notice: "Создана ветка чата с контекстом до выбранного фрагмента.",
    };
  }

  async fork(sessionId: string): Promise<ChatOpenResult> {
    const orig = await this.open(sessionId);
    const cwd = orig.cwd;
    const raw = asRecord(await this.api("POST", "/session/" + encodeURIComponent(sessionId) + "/fork", {}, { directory: cwd }));
    const newId = asText(raw.id) ?? asText(raw.sessionId);
    if (!newId) throw new Error("MultiTool did not return a forked chat");
    const model = this.sessionModels.get(sessionId);
    if (model) { this.sessionModels.set(newId, model); await this.saveSessionState(); }
    const opened = await this.open(newId);
    return { ...opened, title: (orig.title || "Чат") + " · копия", forkedFrom: sessionId, notice: "Создана копия чата MultiTool." };
  }

  async new({ cwd, model }: ChatNewRequest): Promise<ChatOpenResult> {
    await this.ensureStateLoaded();
    if (this.validateCwd) await this.validateCwd(cwd);
    const raw = asRecord(await this.api("POST", "/session", {}, { directory: cwd }));
    const sessionId = asText(raw.id);
    if (!sessionId) throw new Error("MultiTool did not return a session ID");
    this.sessionCwds.set(sessionId, cwd);
    this.knownSessions.add(sessionId);
    if (model) this.sessionModels.set(sessionId, this.parseModelValue(model));
    await this.saveSessionState();
    const quota = await this.refreshQuota();
    return {
      sessionId, cwd, title: asText(raw.title) ?? "Новый чат", messages: [],
      configOptions: this.buildOptions(sessionId), permissionMode: this.currentPermissionMode(sessionId),
      ...(quota ? { quota } : {}),
    };
  }

  private async buildPromptParts(blocks: unknown[]): Promise<unknown[]> {
    const parts: unknown[] = [];
    for (const block of blocks.map(asRecord)) {
      if (block.type === "text") { const text = asText(block.text) ?? ""; if (text) parts.push({ type: "text", text }); }
      else if (block.type === "image") {
        const data = asText(block.data); if (!data) continue;
        const mime = asText(block.mimeType) ?? "image/png";
        const name = asText(block.name) ?? "image.png";
        parts.push({ type: "file", mime, filename: name, url: "data:" + mime + ";base64," + data });
      } else if (block.type === "resource" || block.type === "resource_link") {
        const text = asText(block.text) ?? asText(block.uri) ?? "";
        if (text) parts.push({ type: "text", text: "[Ресурс: " + text.slice(0, 500) + "]" });
      }
    }
    return parts;
  }

  async prompt(sessionId: string, promptInput: string | unknown[]): Promise<{ stopReason: "end_turn" | "cancelled" | "error"; error?: string; quota?: AgentQuotaInfo }> {
    await this.ensureStateLoaded();
    this.knownSessions.add(sessionId);
    await this.ensureSidecar();
    if (this.pending.has(sessionId)) throw new Error("MultiTool already has an active turn for this chat");
    const blocks = typeof promptInput === "string" ? [{ type: "text", text: promptInput }] : promptInput;
    const parts = await this.buildPromptParts(blocks);
    if (!parts.length) throw new Error("Prompt cannot be empty");
    const cwd = this.sessionCwds.get(sessionId) ?? this.workspaces[0] ?? homedir();
    let selection = this.sessionModels.get(sessionId);
    if (!selection) {
      try {
        const rawMessages = asArray(await this.api("GET", "/session/" + encodeURIComponent(sessionId) + "/message", undefined, { directory: cwd }));
        selection = selectModelFromMessage(rawMessages);
      } catch { /* fall back to default */ }
    }
    selection = selection ?? this.defaultModel();
    this.sessionModels.set(sessionId, selection);
    const effort = this.sessionEffort.get(sessionId) ?? this.prefs.defaultEffort;
    let result!: { stopReason: "end_turn" | "cancelled" | "error"; error?: string };
    const promise = new Promise<{ stopReason: "end_turn" | "cancelled" | "error"; error?: string }>(resolve => {
      const timer = setTimeout(() => this.finishPending(sessionId, { stopReason: "error", error: "MultiTool turn timed out" }), 45 * 60_000);
      timer.unref?.();
      this.pending.set(sessionId, {
        sessionId, resolve, cancelled: false, text: "", parts: new Map(), roles: new Map(), tools: new Set(), timer,
      });
    });
    try {
      const body: Record<string, unknown> = {
        model: { providerID: selection.providerID, modelID: selection.modelID, ...(effort ? { variant: effort } : {}) },
        parts,
      };
      await this.api("POST", "/session/" + encodeURIComponent(sessionId) + "/prompt_async", body, { directory: cwd, timeoutMs: 30_000 });
    } catch (error) {
      const pending = this.pending.get(sessionId);
      if (pending) { this.pending.delete(sessionId); clearTimeout(pending.timer); pending.resolve({ stopReason: "error", error: errorMessage(error) }); }
      throw error;
    }
    result = await promise;
    // A turn consumes daily allowance; fetch the counters now so the caller
    // gets the updated balance with the result instead of a stale cache.
    const quota = await this.refreshQuota(true);
    return { ...result, ...(quota ? { quota } : {}) };
  }

  async cancel(sessionId: string): Promise<void> {
    const pending = this.pending.get(sessionId);
    if (pending) pending.cancelled = true;
    try { await this.api("POST", "/session/" + encodeURIComponent(sessionId) + "/abort", undefined, { timeoutMs: 10_000 }); } catch { /* ignore */ }
    if (pending) this.finishPending(sessionId, { stopReason: "cancelled" });
  }
}