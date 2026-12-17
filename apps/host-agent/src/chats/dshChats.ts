import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, readlink, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { zstdCompressSync } from "node:zlib";
import { decompress } from "fzstd";
import { isPermissionMode, type AcpHub } from "@agentdeck/acp-bridge";
import type {
  AgentQuotaInfo, ChatBranchRequest, ChatImageAttachment, ChatMessage, ChatNewRequest, ChatNewResult, ChatOpenResult,
  ChatSummary, ChatToolCall, PermissionMode, SubagentModelRef, SubagentSettings,
} from "@agentdeck/protocol";
import { agentDeckHome, loadAgentPrefs, normalizePermissionMode, readJson, saveAgentPrefs, writeJson } from "../config.ts";
import { readDshDesktopCatalog } from "../dshAgent.ts";
import {
  asArray, asRecord, asText, isoDate, newAcpSession, PERMISSION_MODE_OPTIONS, PLAN_MODE_PROMPT_PREFIX,
  recentHistory, sessionOptions, textBlocks, toolText, type ChatProvider,
} from "./types.ts";

const execFileAsync = promisify(execFile);

interface DshHistory {
  messages: ChatMessage[];
  title?: string;
  cwd?: string;
}

interface StoredDshChat {
  id: string;
  title: string;
  cwd: string;
  model?: string;
  forkedFrom?: string;
  updatedAt: string;
}

export interface DshChatsOptions {
  deckHome?: string;
  syntheticOptions?: boolean;
  probeCwd?: () => string | undefined;
  stopWebUi?: () => Promise<void> | void;
  agentPid?: () => number | undefined;
  onSubagentPrefsChanged?: () => Promise<void> | void;
  onPermissionModeChanged?: (mode: PermissionMode) => Promise<void> | void;
  isPrompting?: (sessionId: string) => boolean;
}

function extractDshContent(blocks: unknown[]): { text: string; images: ChatImageAttachment[] } {
  const parts: string[] = [];
  const images: ChatImageAttachment[] = [];
  for (const block of asArray(blocks).map(asRecord)) {
    if (block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    } else if (block.type === "image") {
      const data = asText(block.data);
      if (data) {
        images.push({ data, mimeType: asText(block.mimeType ?? block.mediaType) ?? "image/jpeg" });
      } else {
        parts.push("[Изображение]");
      }
    }
  }
  return { text: parts.join(""), images };
}

export function parseDshLog(compressed: Uint8Array): DshHistory {
  const messages: ChatMessage[] = [];
  const tools = new Map<string, ChatToolCall>();
  let title: string | undefined;
  let cwd: string | undefined;
  const lines = Buffer.from(decompress(compressed)).toString("utf8").split("\n");
  for (const [index, line] of lines.entries()) {
    if (!line.trim()) continue;
    let event: Record<string, unknown>;
    try {
      event = asRecord(JSON.parse(line));
    } catch {
      // An interrupted write can leave an incomplete event.
      continue;
    }
    const data = asRecord(event.data);
    const at = isoDate(event.time);
    const id = "dsh-" + (event.seq ?? index);
    switch (event.type) {
      case "session":
        cwd = asText(event.cwd) ?? cwd;
        break;
      case "session/title":
        title = asText(data.title) ?? title;
        break;
      case "user/message": {
        const source = asRecord(data.source).kind;
        const { text, images } = extractDshContent(asArray(data.content));
        if ((text || images.length) && (source === undefined || source === "user")) {
          messages.push({ id, role: "user", text, ...(images.length ? { images } : {}), at });
        }
        break;
      }
      case "assistant/message": {
        const blocks = asRecord(data.message).content;
        const text = textBlocks(blocks);
        const thinking = textBlocks(blocks, "reasoning");
        const calls: ChatToolCall[] = [];
        for (const block of asArray(blocks).map(asRecord)) {
          const callId = asText(block.id ?? block.toolCallId);
          if (block.type !== "tool-call" || !callId || tools.has(callId)) continue;
          const tool = { id: callId, name: asText(block.name) ?? "Tool", input: toolText(block.arguments), status: "running" };
          tools.set(callId, tool);
          calls.push(tool);
        }
        if (text || thinking || calls.length) {
          messages.push({ id, role: "assistant", text, thinking: thinking || undefined, tools: calls.length ? calls : undefined, at });
        }
        break;
      }
      case "tool/call": {
        const callId = asText(data.callId ?? data.toolCallId);
        if (!callId) break;
        const existing = tools.get(callId);
        if (existing) {
          existing.input ??= toolText(data.arguments);
        } else {
          const tool = { id: callId, name: asText(data.name) ?? "Tool", input: toolText(data.arguments), status: "running" };
          tools.set(callId, tool);
          messages.push({ id, role: "assistant", text: "", tools: [tool], at });
        }
        break;
      }
      case "tool/result": {
        const message = asRecord(data.message);
        const callId = asText(message.toolCallId ?? data.toolCallId ?? data.callId ?? asRecord(message.source).callId);
        const tool = callId ? tools.get(callId) : undefined;
        if (tool) {
          tool.output = toolText(textBlocks(message.content));
          tool.status = message.isError === true || data.isError === true ? "failed" : "completed";
        }
        break;
      }
    }
  }
  return { messages, title, cwd };
}

function formatForkContext(messages: ChatMessage[], title?: string): string {
  const tail = messages.slice(-16).filter(m => m.text.trim().length > 0);
  if (!tail.length) return "";
  const transcript = tail.map(m => `${m.role === "user" ? "Пользователь" : "Ассистент"}: ${m.text.slice(0, 1200)}`).join("\n\n");
  return `[Контекст предыдущего чата${title ? ` «${title}»` : ""}, который заблокирован на компьютере:\n${transcript}\n]\n\n`;
}

function extractModelsFromConfigOptions(configOptions: unknown[] | undefined): SubagentModelRef[] {
  if (!Array.isArray(configOptions)) return [];
  const modelOpt = configOptions.map(asRecord).find(opt => opt.category === "model" || opt.id === "model");
  if (!modelOpt) return [];
  const refs: SubagentModelRef[] = [];
  const visit = (item: unknown) => {
    const entry = asRecord(item);
    if (Array.isArray(entry.options)) {
      for (const child of entry.options) visit(child);
      return;
    }
    const value = asText(entry.value);
    const label = asText(entry.name) ?? value;
    if (!value) return;
    try {
      const parsed = JSON.parse(value);
      if (Array.isArray(parsed) && typeof parsed[0] === "string" && typeof parsed[1] === "string") {
        refs.push({ provider: parsed[0], model: parsed[1], label });
      }
    } catch {
      // Ignore non-tuple values.
    }
  };
  for (const option of asArray(modelOpt.options)) visit(option);
  return refs;
}

type DshHub = Pick<AcpHub, "request" | "resumeSession" | "isSessionActive"> &
  Partial<Pick<AcpHub, "closeSession" | "setSessionAutoApprove" | "isSessionAutoApprove" |
    "setSessionPermissionMode" | "setDefaultPermissionMode" | "getSessionPermissionMode">>;

function hasModelOption(opts?: Pick<ChatNewResult, "configOptions">): boolean {
  if (!Array.isArray(opts?.configOptions)) return false;
  return opts.configOptions.some(raw => {
    const opt = asRecord(raw);
    if (opt.id !== "model" && opt.category !== "model") return false;
    return asArray(opt.options).some(entry => {
      const rec = asRecord(entry);
      return Array.isArray(rec.options) ? rec.options.length > 0 : Boolean(asText(rec.value));
    });
  });
}

function matchModelChoiceValue(modelOpt: Record<string, unknown>, preferredModel: string): string | undefined {
  let matched: string | undefined;
  const visit = (item: unknown) => {
    if (matched) return;
    const entry = asRecord(item);
    if (Array.isArray(entry.options)) {
      for (const child of entry.options) visit(child);
      return;
    }
    const val = asText(entry.value);
    if (!val) return;
    if (val === preferredModel) {
      matched = val;
      return;
    }
    try {
      const parsed = JSON.parse(val);
      if (Array.isArray(parsed) && typeof parsed[1] === "string") {
        if (parsed[1] === preferredModel || `${parsed[0]}/${parsed[1]}` === preferredModel) {
          matched = val;
        }
      }
    } catch {
      // Ignore non-JSON model values.
    }
  };
  for (const entry of asArray(modelOpt.options)) visit(entry);
  return matched;
}

function applyPreferredModel(
  opts: Pick<ChatNewResult, "models" | "configOptions">,
  preferredModel?: string,
): Pick<ChatNewResult, "models" | "configOptions"> {
  if (!preferredModel || !Array.isArray(opts.configOptions)) return opts;
  const next = opts.configOptions.map(raw => {
    const opt = asRecord(raw);
    if ((opt.id !== "model" && opt.category !== "model") || asText(opt.currentValue)) return raw;
    const matched = matchModelChoiceValue(opt, preferredModel);
    return matched ? { ...opt, currentValue: matched } : raw;
  });
  return { ...opts, configOptions: next };
}

function mergeNativeOptions(
  primary?: Pick<ChatNewResult, "models" | "configOptions">,
  fallback?: Pick<ChatNewResult, "models" | "configOptions">,
): Pick<ChatNewResult, "models" | "configOptions"> {
  const resultList: unknown[] = [];
  const seen = new Set<string>();
  const add = (raw: unknown, replaceEmptyModel: boolean) => {
    const opt = asRecord(raw);
    const id = asText(opt.id);
    if (!id) return;
    if (id === "model" && replaceEmptyModel && !asArray(opt.options).length) return;
    if (!seen.has(id)) {
      seen.add(id);
      resultList.push(raw);
    }
  };
  for (const raw of primary?.configOptions ?? []) add(raw, true);
  for (const raw of fallback?.configOptions ?? []) add(raw, false);
  return {
    models: primary?.models ?? fallback?.models,
    configOptions: resultList.length ? resultList : undefined,
  };
}

const DSH_QUOTA_TTL_MS = 30_000;

export function parseDshCredentialsGrant(raw: string): { token: string; issuer: string } | undefined {
  const blockMatch = /deepseek-account-platform\/default["']?\s*:\s*([\s\S]*?)(?=\n  \S|\n\S|$)/.exec(raw);
  if (!blockMatch) return undefined;
  const block = blockMatch[1];
  const inline = block.trim();
  if (inline.startsWith("{") || inline.startsWith('"{') || inline.startsWith("'{")) {
    const cleaned = inline.replace(/^["']|["']$/g, "").replace(/\\"/g, '"');
    try {
      const parsed = asRecord(JSON.parse(cleaned));
      const token = asText(parsed.token);
      if (token) return { token, issuer: (asText(parsed.issuer) ?? "https://platform.deepseek.com").replace(/\/+$/, "") };
    } catch {
      // Fall through to YAML key extraction.
    }
  }
  const token = /^\s*token:\s*["']?([^\s"']+)["']?/m.exec(block)?.[1];
  if (!token) return undefined;
  const issuer = (/^\s*issuer:\s*["']?([^\s"']+)["']?/m.exec(block)?.[1] ?? "https://platform.deepseek.com").replace(/\/+$/, "");
  return { token, issuer };
}

function formatMoney(amount: number, currency: string): string {
  const sym = currency === "CNY" ? "¥" : "$";
  return `${sym}${amount.toFixed(2)}`;
}

export function parseDshUserSummary(raw: unknown): AgentQuotaInfo | undefined {
  const root = asRecord(raw);
  const data = asRecord(root.data);
  const biz = Object.keys(asRecord(data.biz_data)).length > 0
    ? asRecord(data.biz_data)
    : Object.keys(asRecord(root.biz_data)).length > 0 ? asRecord(root.biz_data) : root;
  const normal = asArray(biz.normal_wallets).map(asRecord);
  const bonus = asArray(biz.bonus_wallets).map(asRecord);
  if (!normal.length && !bonus.length) return undefined;

  const totals = new Map<string, { normal: number; bonus: number }>();
  const addWallet = (list: Record<string, unknown>[], kind: "normal" | "bonus") => {
    for (const w of list) {
      const cur = (asText(w.currency) ?? "USD").toUpperCase();
      const val = Number(w.balance);
      if (!Number.isFinite(val)) continue;
      const entry = totals.get(cur) ?? { normal: 0, bonus: 0 };
      entry[kind] += val;
      totals.set(cur, entry);
    }
  };
  addWallet(normal, "normal");
  addWallet(bonus, "bonus");
  if (totals.size === 0) return undefined;

  const primaryCur = totals.has("USD") && ((totals.get("USD")!.normal + totals.get("USD")!.bonus) > 0 || !totals.has("CNY"))
    ? "USD"
    : [...totals.keys()][0];
  const primary = totals.get(primaryCur)!;
  const totalBalance = primary.normal + primary.bonus;
  const anyPositive = [...totals.values()].some(v => v.normal + v.bonus > 0);
  const exhausted = !anyPositive;

  const balanceLabel = primary.bonus > 0.005
    ? `${formatMoney(totalBalance, primaryCur)} (бонус ${formatMoney(primary.bonus, primaryCur)})`
    : formatMoney(totalBalance, primaryCur);

  const costs = asArray(biz.total_costs).map(asRecord);
  const spentPrimary = costs.find(c => (asText(c.currency) ?? "").toUpperCase() === primaryCur);
  const spentVal = spentPrimary ? Number(spentPrimary.amount) : Number.NaN;
  const spentPart = Number.isFinite(spentVal) && spentVal > 0 ? ` · потрачено ${formatMoney(spentVal, primaryCur)}` : "";

  const summary = exhausted
    ? `Баланс DeepSeek исчерпан (${formatMoney(0, primaryCur)})`
    : `Баланс DeepSeek: ${balanceLabel}${spentPart}`;

  return {
    exhausted,
    planType: "DeepSeek",
    summary,
    creditsBalance: formatMoney(totalBalance, primaryCur),
    windows: [],
  };
}

/**
 * True only for DeepSeek Harness desktop processes (and never for our ACP
 * harness child, whose command line carries `--profile acp`). Used before
 * SIGTERM-ing a process that holds a DSH session lock.
 */
export function isDeepSeekHarnessProcess(commandLine: string): boolean {
  const line = commandLine.replace(/\0/g, " ");
  if (/(?:^|\s)--profile\s+acp\b/.test(line) || /--profile\0?acp\b/.test(commandLine)) return false;
  return /DeepSeek Harness(?:\.app\/|\.exe\b|\s+Helper)/.test(line)
    || /DeepSeekHarness/.test(line)
    || /runtime\/cli\/bin\/dsh\b/.test(line)
    || /@deepseek-ai\/dsh-desktop-host/.test(line);
}

export class DshChats implements ChatProvider {
  private readonly cachedOptions = new Map<string, Pick<ChatNewResult, "models" | "configOptions">>();
  private latestOptions?: Pick<ChatNewResult, "models" | "configOptions">;
  private readonly openedSessions = new Set<string>();
  private readonly forkedChats = new Map<string, ChatSummary>();
  private readonly pendingForkPrefix = new Map<string, string>();
  private readonly sessionModes = new Map<string, PermissionMode>();
  private readonly deckHome: string;
  private latestQuota?: AgentQuotaInfo;
  private quotaFetchedAt = 0;

  constructor(
    private readonly hub: DshHub,
    private readonly home = process.env.DSH_HOME || join(homedir(), ".dsh"),
    private readonly opts: DshChatsOptions = {},
  ) {
    this.deckHome = opts.deckHome ?? agentDeckHome();
  }

  consumePromptPrefix(sessionId: string): string | undefined {
    const prefix = this.pendingForkPrefix.get(sessionId);
    if (prefix) this.pendingForkPrefix.delete(sessionId);
    return prefix;
  }

  promptPrefix(sessionId: string): string | undefined {
    const forkPrefix = this.consumePromptPrefix(sessionId) ?? "";
    const planPrefix = this.currentPermissionMode(sessionId) === "plan" ? PLAN_MODE_PROMPT_PREFIX : "";
    const combined = forkPrefix + planPrefix;
    return combined || undefined;
  }

  private defaultPermissionMode(): PermissionMode {
    const prefs = loadAgentPrefs(this.deckHome).dsh;
    if (prefs?.autoApproveAll) return "full";
    return normalizePermissionMode(prefs?.permissionMode, "ask_major");
  }

  private currentPermissionMode(sessionId?: string): PermissionMode {
    if (sessionId) {
      const tracked = this.sessionModes.get(sessionId);
      if (tracked) return tracked;
      if (this.hub.isSessionAutoApprove?.(sessionId)) return "full";
      const fromHub = this.hub.getSessionPermissionMode?.(sessionId);
      if (fromHub) return fromHub;
    }
    return this.defaultPermissionMode();
  }

  async setPermissionMode(sessionId: string | undefined, mode: PermissionMode, all = false): Promise<void> {
    if (sessionId) {
      this.sessionModes.set(sessionId, mode);
      this.hub.setSessionPermissionMode?.(sessionId, mode);
    }
    if (all || !sessionId) {
      const prefs = loadAgentPrefs(this.deckHome);
      prefs.dsh = { ...prefs.dsh, permissionMode: mode, autoApproveAll: mode === "full" };
      saveAgentPrefs(prefs, this.deckHome);
      this.hub.setDefaultPermissionMode?.(mode);
      await this.opts.onPermissionModeChanged?.(mode);
    }
  }

  /** One projection-cache summary for a session id, if the cache exists. */
  private async summary(id: string): Promise<ChatSummary | undefined> {
    const path = join(this.home, "storages", "session_projcache", "sessions", id + ".json");
    let envelope: Record<string, unknown>;
    try {
      envelope = asRecord(JSON.parse(await readFile(path, "utf8")));
    } catch (error) {
      if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    const rows = asRecord(asRecord(envelope.record ?? envelope).rows);
    const val = (key: string) => asRecord(rows[key]).val;
    const metadata = asRecord(val("sessionListMetadata"));
    const cwd = asText(val("workingDirectory"));
    if (!cwd || metadata.blank === true || val("blank") === true) return undefined;
    const outline = asArray(asRecord(val("turnOutline")).turns ?? val("turnOutline")).map(asRecord)[0];
    let preview = asText(asRecord(asRecord(val("titleInput")).first).text) || asText(outline?.prompt);
    const title = asText(val("title"))?.trim();
    if (!title && !preview) {
      try {
        preview = (await this.history(id)).messages.find(message => message.role === "user")?.text;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    if (!title && !preview) return undefined;
    return {
      id, title: title || preview!.trim().slice(0, 120), preview: preview?.trim().slice(0, 240),
      cwd, updatedAt: isoDate(metadata.lastPromptAt) ?? isoDate((await stat(path).catch(() => undefined))?.mtimeMs),
      source: "dsh", agentId: "dsh", model: asText(asRecord(asRecord(val("modelSelection")).lastUsed).model),
      main: true,
    };
  }

  private storedChatsPath(): string {
    return join(this.deckHome, "dsh-chats.json");
  }

  private loadStoredChats(): Record<string, StoredDshChat> {
    try {
      const raw = readJson(this.storedChatsPath());
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
      const out: Record<string, StoredDshChat> = {};
      for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
        const rec = asRecord(val);
        const id = asText(rec.id) ?? key;
        const cwd = asText(rec.cwd);
        const title = asText(rec.title);
        const updatedAt = asText(rec.updatedAt);
        if (id && cwd && title && updatedAt) {
          out[id] = {
            id,
            cwd,
            title,
            updatedAt,
            model: asText(rec.model),
            forkedFrom: asText(rec.forkedFrom),
          };
        }
      }
      return out;
    } catch {
      return {};
    }
  }

  private saveStoredChat(entry: StoredDshChat): void {
    try {
      const current = this.loadStoredChats();
      current[entry.id] = entry;
      const entries = Object.values(current)
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .slice(0, 200);
      writeJson(this.storedChatsPath(), Object.fromEntries(entries.map(item => [item.id, item])));
    } catch {
      // Ignore persistence failures on read-only or ephemeral test homes.
    }
  }

  /**
   * Main chats exactly as the Harness sidebar shows them: the workspace registry
   * (workspace.json) lists the root sessions belonging to each project, plus persistent
   * phone-created chats and copies stored by AgentDeck.
   */
  async list(): Promise<ChatSummary[]> {
    const registryPath = join(this.home, "storages", "workspace.json");
    let registry: Record<string, unknown> | undefined;
    try {
      registry = asRecord(JSON.parse(await readFile(registryPath, "utf8")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const workspaces = asRecord(asRecord(asRecord(registry?.tables).workspaces));
    const ordered = Object.values(workspaces).map(asRecord)
      .sort((a, b) => Number(b.updatedAt ? Date.parse(String(b.updatedAt)) : 0) - Number(a.updatedAt ? Date.parse(String(a.updatedAt)) : 0));
    const result: ChatSummary[] = [];
    const seenIds = new Set<string>();
    const workspaceByPath = new Map<string, { project: string; projectPath?: string; order: number }>();

    for (const [index, workspace] of ordered.entries()) {
      const project = asText(workspace.title) || basename(asText(workspace.path) ?? "");
      const projectPath = asText(workspace.path);
      if (projectPath) workspaceByPath.set(projectPath, { project, projectPath, order: index });
      const ids = asArray(workspace.sessionIds).filter((id): id is string => typeof id === "string");
      const summaries = await Promise.all(ids.map(id => this.summary(id)));
      const visible = summaries.filter((chat): chat is ChatSummary => chat !== undefined)
        .sort((a, b) => (b.updatedAt ? Date.parse(b.updatedAt) : 0) - (a.updatedAt ? Date.parse(a.updatedAt) : 0));
      for (const chat of visible) {
        seenIds.add(chat.id);
        result.push({ ...chat, project, projectPath, order: index, main: true });
      }
    }

    const storedEntries = Object.values(this.loadStoredChats())
      .filter(entry => !seenIds.has(entry.id))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    for (const entry of storedEntries) {
      const log = await this.findLogPath(entry.id).catch(() => undefined);
      if (!log) continue;
      const cached = await this.summary(entry.id).catch(() => undefined);
      let title = cached?.title;
      let preview = cached?.preview;
      if (!title) {
        const hist = await this.history(entry.id).catch(() => undefined);
        const firstUser = hist?.messages.find(m => m.role === "user")?.text?.trim();
        title = hist?.title?.trim() || (entry.title !== "Новый чат" ? entry.title : undefined) || firstUser?.slice(0, 120) || entry.title || "Новый чат";
        preview ??= firstUser?.slice(0, 240);
      }
      const ws = workspaceByPath.get(entry.cwd);
      seenIds.add(entry.id);
      result.push({
        id: entry.id,
        title,
        preview,
        cwd: entry.cwd,
        updatedAt: cached?.updatedAt ?? entry.updatedAt,
        source: "dsh",
        agentId: "dsh",
        model: cached?.model ?? entry.model,
        project: ws?.project ?? basename(entry.cwd),
        projectPath: ws?.projectPath ?? entry.cwd,
        order: ws?.order ?? ordered.length,
        main: true,
      });
    }
    return result;
  }

  private async findLogPath(sessionId: string): Promise<{ workspaceDir: string; filePath: string }> {
    if (!sessionId || /[/\\\0]/.test(sessionId) || sessionId === "." || sessionId === "..") {
      throw new Error("Invalid DSH session ID");
    }
    const root = join(this.home, "sessions");
    for (const workspace of await readdir(root, { withFileTypes: true })) {
      if (!workspace.isDirectory()) continue;
      const filePath = join(root, workspace.name, sessionId, "session.v4.jsonl.zstd");
      try {
        await stat(filePath);
        return { workspaceDir: join(root, workspace.name), filePath };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    throw Object.assign(new Error("DSH chat history was not found"), { code: "ENOENT" });
  }

  async history(sessionId: string): Promise<DshHistory> {
    const { filePath } = await this.findLogPath(sessionId);
    return parseDshLog(await readFile(filePath));
  }

  private async closeOtherIdleSessions(keepSessionId?: string): Promise<void> {
    if (!this.hub.closeSession) return;
    for (const id of [...this.openedSessions]) {
      if (id === keepSessionId || this.opts.isPrompting?.(id)) continue;
      this.openedSessions.delete(id);
      await this.hub.closeSession(id).catch(() => {});
    }
  }

  private async buildCatalogFallbackOptions(preferredModel?: string): Promise<Record<string, unknown> | undefined> {
    const catalog = await readDshDesktopCatalog(this.home);
    const groups = new Map<string, { group: string; name: string; options: Array<{ value: string; name: string }> }>();
    const addModel = (provider: string, providerName: string, model: string, label: string) => {
      const value = JSON.stringify([provider, model]);
      let group = groups.get(provider);
      if (!group) {
        group = { group: provider, name: providerName, options: [] };
        groups.set(provider, group);
      }
      if (!group.options.some(o => o.value === value)) {
        group.options.push({ value, name: label });
      }
    };
    addModel("deepseek-account", "DeepSeek Account", "deepseek-flash", "DeepSeek-V4.1-Flash");
    addModel("deepseek-account", "DeepSeek Account", "deepseek-v4-pro", "DeepSeek-V4-Pro");
    for (const item of catalog.models) {
      addModel(item.provider, item.providerName ?? item.provider, item.model, item.label);
    }
    const grouped = [...groups.values()];
    if (!grouped.length) return undefined;
    const opt: Record<string, unknown> = {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: JSON.stringify(["deepseek-account", "deepseek-flash"]),
      options: grouped,
    };
    if (preferredModel) {
      const matched = matchModelChoiceValue(opt, preferredModel);
      if (matched) opt.currentValue = matched;
    }
    return opt;
  }

  private async ensureModelOptions(
    base?: Pick<ChatNewResult, "models" | "configOptions">,
    preferredModel?: string,
  ): Promise<Pick<ChatNewResult, "models" | "configOptions">> {
    let resolved = base ?? {};
    if (hasModelOption(resolved)) {
      this.latestOptions = resolved;
      return applyPreferredModel(resolved, preferredModel);
    }
    if (hasModelOption(this.latestOptions)) {
      resolved = mergeNativeOptions(resolved, this.latestOptions);
      return applyPreferredModel(resolved, preferredModel);
    }
    const fallbackModel = await this.buildCatalogFallbackOptions(preferredModel);
    if (fallbackModel) {
      resolved = mergeNativeOptions(resolved, { configOptions: [fallbackModel] });
    }
    return applyPreferredModel(resolved, preferredModel);
  }

  private syntheticOptions(sessionId?: string): Record<string, unknown>[] {
    const prefs = loadAgentPrefs(this.deckHome).dsh;
    const permCurrent = this.currentPermissionMode(sessionId);
    const subagentEnabled = prefs?.subagentModelSelection ?? false;
    return [
      {
        id: "permission_mode",
        name: "Разрешения",
        category: "permission",
        type: "select",
        currentValue: permCurrent,
        options: PERMISSION_MODE_OPTIONS.map(o => ({ value: o.value, name: o.name, description: o.description })),
      },
      {
        id: "subagent_model_selection",
        name: "Выбор моделей субагентами",
        category: "subagents",
        type: "select",
        currentValue: subagentEnabled ? "enabled" : "disabled",
        options: [
          { value: "enabled", name: "Разрешён" },
          { value: "disabled", name: "Запрещён" },
        ],
      },
    ];
  }

  private mergeOptions(
    sessionId: string | undefined,
    base?: Pick<ChatNewResult, "models" | "configOptions">,
    includeSynthetic = Boolean(this.opts.syntheticOptions),
  ): Pick<ChatNewResult, "models" | "configOptions"> {
    const configOptions = base?.configOptions ? [...base.configOptions] : [];
    if (includeSynthetic && this.opts.syntheticOptions) {
      for (const opt of this.syntheticOptions(sessionId)) {
        if (!configOptions.some(existing => asRecord(existing).id === opt.id)) {
          configOptions.push(opt);
        }
      }
    }
    return {
      models: base?.models,
      configOptions: base?.configOptions || configOptions.length ? configOptions : undefined,
    };
  }

  private async refreshQuota(force = false): Promise<AgentQuotaInfo | undefined> {
    if (!force && this.latestQuota && Date.now() - this.quotaFetchedAt < DSH_QUOTA_TTL_MS) {
      return this.latestQuota;
    }
    try {
      const credRaw = await readFile(join(this.home, ".credentials.yaml"), "utf8").catch(() => undefined);
      if (!credRaw) return this.latestQuota;
      const grant = parseDshCredentialsGrant(credRaw);
      if (!grant) return this.latestQuota;
      const res = await fetch(`${grant.issuer}/api/v0/users/get_user_summary`, {
        headers: { "x-dsh-auth-token": grant.token },
        signal: AbortSignal.timeout(5_000),
      });
      if (!res.ok) return this.latestQuota;
      const parsed = parseDshUserSummary(await res.json());
      if (parsed) {
        this.latestQuota = parsed;
        this.quotaFetchedAt = Date.now();
      }
    } catch {
      // Non-fatal: keep last cached balance.
    }
    return this.latestQuota;
  }

  async options(forceQuota = false): Promise<{ configOptions?: unknown[]; models?: unknown; subagentSettings?: SubagentSettings; quota?: AgentQuotaInfo }> {
    const [hydrated, subagentSettings, quota] = await Promise.all([
      this.ensureModelOptions(this.latestOptions),
      this.getSubagentSettings(),
      this.refreshQuota(forceQuota),
    ]);
    const merged = this.mergeOptions(undefined, hydrated, true);
    return { ...merged, subagentSettings, ...(quota ? { quota } : {}) };
  }

  async getSubagentSettings(): Promise<SubagentSettings> {
    const [catalog, prefs] = await Promise.all([
      readDshDesktopCatalog(this.home),
      Promise.resolve(loadAgentPrefs(this.deckHome).dsh),
    ]);
    const availableMap = new Map<string, SubagentModelRef>();
    for (const ref of extractModelsFromConfigOptions(this.latestOptions?.configOptions)) {
      availableMap.set(`${ref.provider}:${ref.model}`, ref);
    }
    for (const item of catalog.models) {
      const key = `${item.provider}:${item.model}`;
      if (!availableMap.has(key)) {
        availableMap.set(key, {
          provider: item.provider,
          model: item.model,
          label: item.providerName ? `${item.providerName} · ${item.label}` : item.label,
        });
      }
    }
    return {
      enabled: prefs?.subagentModelSelection ?? catalog.subagentEnabled,
      allowedModels: prefs?.subagentAllowedModels ?? catalog.subagentAllowedModels,
      availableModels: [...availableMap.values()],
    };
  }

  async updateSubagentSettings(update: { enabled?: boolean; allowedModels?: SubagentModelRef[] }): Promise<SubagentSettings> {
    const prefs = loadAgentPrefs(this.deckHome);
    const current = await this.getSubagentSettings();
    prefs.dsh = {
      ...prefs.dsh,
      subagentModelSelection: update.enabled ?? current.enabled,
      subagentAllowedModels: (update.allowedModels ?? current.allowedModels).map(({ provider, model }) => ({ provider, model })),
    };
    saveAgentPrefs(prefs, this.deckHome);
    await this.opts.onSubagentPrefsChanged?.();
    return this.getSubagentSettings();
  }

  async setSyntheticOption(sessionId: string, configId: string, value: string): Promise<{ configOptions: unknown[] } | undefined> {
    if (configId === "permission_mode") {
      const validRaw = isPermissionMode(value) || value === "read-only" || value === "workspace-write" || value === "danger-full-access";
      if (!validRaw) throw new Error("Invalid permission mode");
      const mode = normalizePermissionMode(value);
      await this.setPermissionMode(sessionId, mode, true);
      const cached = await this.ensureModelOptions(this.cachedOptions.get(sessionId) ?? this.latestOptions);
      return { configOptions: this.mergeOptions(sessionId, cached, true).configOptions ?? [] };
    }
    if (configId === "subagent_model_selection") {
      const enabled = value === "enabled" || value === "true";
      await this.updateSubagentSettings({ enabled });
      const cached = await this.ensureModelOptions(this.cachedOptions.get(sessionId) ?? this.latestOptions);
      return { configOptions: this.mergeOptions(sessionId, cached, true).configOptions ?? [] };
    }
    return undefined;
  }

  private async findChat(sessionId: string): Promise<ChatSummary | undefined> {
    const fromForks = this.forkedChats.get(sessionId);
    if (fromForks) return fromForks;
    const listed = (await this.list()).find(summary => summary.id === sessionId);
    if (listed) return listed;
    const stored = this.loadStoredChats()[sessionId];
    if (stored) {
      return {
        id: stored.id,
        title: stored.title,
        cwd: stored.cwd,
        updatedAt: stored.updatedAt,
        model: stored.model,
        source: "dsh",
        agentId: "dsh",
        project: basename(stored.cwd),
        projectPath: stored.cwd,
        main: true,
      };
    }
    const fromCache = await this.summary(sessionId).catch(() => undefined);
    if (fromCache) return fromCache;
    const log = await this.findLogPath(sessionId).catch(() => undefined);
    if (!log) return undefined;
    const hist = await this.history(sessionId).catch(() => undefined);
    if (!hist?.cwd) return undefined;
    return {
      id: sessionId,
      title: hist.title || hist.messages.find(m => m.role === "user")?.text.slice(0, 120) || "Чат",
      cwd: hist.cwd,
      source: "dsh",
      agentId: "dsh",
      project: basename(hist.cwd),
      projectPath: hist.cwd,
      main: true,
    };
  }

  private async releaseExternalLockHolders(lockPath: string): Promise<void> {
    const excluded = new Set<number>([process.pid]);
    const agentPid = this.opts.agentPid?.();
    if (agentPid && agentPid > 0) excluded.add(agentPid);

    if (process.platform === "darwin") {
      await execFileAsync("osascript", ["-e", 'tell application "DeepSeek Harness" to quit'], { timeout: 3_000 }).catch(() => undefined);
      for (let attempt = 0; attempt < 6; attempt++) {
        const lsofOut = await execFileAsync("/usr/sbin/lsof", ["-t", lockPath], { timeout: 2_000 })
          .then(r => r.stdout)
          .catch(() => "");
        const externalPids = lsofOut.split(/\s+/).map(Number)
          .filter(pid => Number.isInteger(pid) && pid > 1 && !excluded.has(pid));
        if (externalPids.length === 0) break;
        if (attempt >= 3) {
          for (const pid of externalPids) {
            const cmdCheck = await execFileAsync("ps", ["-p", String(pid), "-o", "ppid=,command="], { timeout: 1_500 })
              .then(r => r.stdout)
              .catch(() => "");
            if (!isDeepSeekHarnessProcess(cmdCheck)) continue;
            try { process.kill(pid, "SIGTERM"); } catch {}
          }
        }
        await delay(350);
      }
      return;
    }

    if (process.platform === "win32") {
      const filter = "Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'DeepSeek Harness.exe' -and $_.CommandLine -notmatch '--profile\\s+acp' } | ForEach-Object { \"$($_.ProcessId) $($_.ParentProcessId)\" }";
      const out = await execFileAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", filter], { timeout: 4_000, windowsHide: true })
        .then(r => r.stdout)
        .catch(() => "");
      const targets = out.split(/\r?\n/)
        .map(line => line.trim().split(/\s+/).map(Number))
        .filter(([pid, ppid]) => Number.isInteger(pid) && pid > 1 && !excluded.has(pid) && !excluded.has(ppid))
        .map(([pid]) => pid);
      for (const pid of targets) {
        await execFileAsync("taskkill.exe", ["/PID", String(pid)], { timeout: 2_000, windowsHide: true }).catch(() => undefined);
      }
      if (targets.length > 0) {
        await delay(900);
        for (const pid of targets) {
          await execFileAsync("taskkill.exe", ["/PID", String(pid), "/T", "/F"], { timeout: 2_000, windowsHide: true }).catch(() => undefined);
        }
      }
      return;
    }

    if (process.platform === "linux") {
      const procEntries = await readdir("/proc").catch(() => []);
      for (const name of procEntries) {
        if (!/^\d+$/.test(name)) continue;
        const pid = Number(name);
        if (pid <= 1 || excluded.has(pid)) continue;
        const fds = await readdir(`/proc/${name}/fd`).catch(() => []);
        let holdsLock = false;
        for (const fd of fds) {
          const target = await readlink(`/proc/${name}/fd/${fd}`).catch(() => "");
          if (target === lockPath) {
            holdsLock = true;
            break;
          }
        }
        if (!holdsLock) continue;
        const cmdline = await readFile(`/proc/${name}/cmdline`, "utf8").catch(() => "");
        if (!isDeepSeekHarnessProcess(cmdline)) continue;
        try { process.kill(pid, "SIGTERM"); } catch {}
      }
      await delay(500);
    }
  }

  async open(sessionId: string): Promise<ChatOpenResult> {
    const chat = await this.findChat(sessionId);
    if (!chat) throw new Error("DSH chat was not found");
    const { messages, title } = await this.history(sessionId);
    const base = { sessionId, cwd: chat.cwd, title: title ?? chat.title, ...recentHistory(messages) };
    await this.closeOtherIdleSessions(sessionId);

    const mode = this.currentPermissionMode(sessionId);
    this.sessionModes.set(sessionId, mode);
    this.hub.setSessionPermissionMode?.(sessionId, mode);

    const quota = await this.refreshQuota();

    if (this.hub.isSessionActive(sessionId)) {
      this.openedSessions.add(sessionId);
      const cached = await this.ensureModelOptions(this.cachedOptions.get(sessionId) ?? this.latestOptions, chat.model);
      const activeMode = this.currentPermissionMode(sessionId);
      return {
        ...base,
        ...this.mergeOptions(sessionId, cached),
        ...(quota ? { quota } : {}),
        permissionMode: activeMode,
        autoApprove: activeMode === "full" || undefined,
      };
    }

    const attemptResume = async () => {
      const result = await this.hub.resumeSession(sessionId, chat.cwd);
      const rawOpts = sessionOptions(result);
      const opts = await this.ensureModelOptions(rawOpts, chat.model);
      this.cachedOptions.set(sessionId, opts);
      this.openedSessions.add(sessionId);
      const activeMode = this.currentPermissionMode(sessionId);
      return {
        ...base,
        ...this.mergeOptions(sessionId, opts),
        ...(quota ? { quota } : {}),
        permissionMode: activeMode,
        autoApprove: activeMode === "full" || undefined,
      } satisfies ChatOpenResult;
    };

    try {
      return await attemptResume();
    } catch (error) {
      let message = error instanceof Error ? error.message.replace(/\s+/g, " ").trim() : String(error);
      if (this.hub.isSessionActive(sessionId)) {
        this.openedSessions.add(sessionId);
        const cached = await this.ensureModelOptions(this.cachedOptions.get(sessionId) ?? this.latestOptions, chat.model);
        const activeMode = this.currentPermissionMode(sessionId);
        return {
          ...base,
          ...this.mergeOptions(sessionId, cached),
          permissionMode: activeMode,
          autoApprove: activeMode === "full" || undefined,
        };
      }
      let missingWorkspace = /Workspace directory|workdir|working directory|ENOENT/i.test(message);
      if (!missingWorkspace && this.opts.stopWebUi) {
        await Promise.resolve(this.opts.stopWebUi()).catch(() => undefined);
        try {
          return await attemptResume();
        } catch (retryError) {
          message = retryError instanceof Error ? retryError.message.replace(/\s+/g, " ").trim() : String(retryError);
          missingWorkspace = /Workspace directory|workdir|working directory|ENOENT/i.test(message);
        }
      }
      const fallbackOpts = await this.ensureModelOptions(this.latestOptions, chat.model);
      return {
        ...base,
        readOnly: true,
        canTakeover: !missingWorkspace || undefined,
        canFork: !missingWorkspace || undefined,
        ...this.mergeOptions(sessionId, fallbackOpts),
        ...(quota ? { quota } : {}),
        notice: missingWorkspace
          ? "Рабочая папка этого чата больше не существует — история доступна только для чтения."
          : "Чат сейчас открыт на компьютере. Нажмите «Продолжить здесь (закрыть на ПК)», чтобы продолжить в этом же чате, или создайте копию.",
      };
    }
  }

  async takeover(sessionId: string): Promise<ChatOpenResult> {
    const chat = await this.findChat(sessionId);
    if (!chat) throw new Error("DSH chat was not found");
    const { workspaceDir } = await this.findLogPath(sessionId);
    const lockPath = join(workspaceDir, sessionId, "session.lock");
    await Promise.resolve(this.opts.stopWebUi?.()).catch(() => undefined);
    await this.releaseExternalLockHolders(lockPath);

    let last = await this.open(sessionId);
    for (let attempt = 0; attempt < 5 && last.readOnly; attempt++) {
      await delay(350);
      last = await this.open(sessionId);
    }
    if (!last.readOnly) {
      return {
        ...last,
        notice: last.notice ?? "Чат перехвачен с компьютера и готов к продолжению.",
      };
    }
    return {
      ...last,
      notice: "Не удалось автоматически снять блокировку с компьютера. Закройте этот чат на ПК и нажмите «Проверить снова» или создайте копию.",
    };
  }

  async fork(sessionId: string): Promise<ChatOpenResult> {
    const chat = await this.findChat(sessionId);
    if (!chat) throw new Error("DSH chat was not found");
    const { messages, title } = await this.history(sessionId);
    const forkTitle = (title ?? chat.title) + " · копия";
    const base = { cwd: chat.cwd, title: forkTitle, ...recentHistory(messages) };
    await this.closeOtherIdleSessions();

    const activeMode = this.defaultPermissionMode();
    const forkId = randomUUID();
    let clonedDir: string | undefined;
    try {
      const { workspaceDir, filePath } = await this.findLogPath(sessionId);
      const raw = Buffer.from(decompress(await readFile(filePath))).toString("utf8");
      const lines = raw.split("\n");
      const headerIdx = lines.findIndex(line => {
        if (!line.trim()) return false;
        try { return asRecord(JSON.parse(line)).type === "session"; } catch { return false; }
      });
      if (headerIdx < 0) throw new Error("Missing DSH session header");
      const header = asRecord(JSON.parse(lines[headerIdx]));
      lines[headerIdx] = JSON.stringify({ ...header, id: forkId });
      const clonedBytes = zstdCompressSync(Buffer.from(lines.join("\n"), "utf8"));
      clonedDir = join(workspaceDir, forkId);
      await mkdir(clonedDir, { recursive: true, mode: 0o700 });
      await writeFile(join(clonedDir, "session.v4.jsonl.zstd"), clonedBytes, { mode: 0o600 });

      const resumed = await this.hub.resumeSession(forkId, chat.cwd);
      const opts = await this.ensureModelOptions(sessionOptions(resumed), chat.model);
      this.cachedOptions.set(forkId, opts);
      this.openedSessions.add(forkId);
      const summary: ChatSummary = { ...chat, id: forkId, title: forkTitle, updatedAt: new Date().toISOString() };
      this.forkedChats.set(forkId, summary);
      this.saveStoredChat({
        id: forkId,
        title: forkTitle,
        cwd: chat.cwd,
        model: chat.model,
        forkedFrom: sessionId,
        updatedAt: summary.updatedAt!,
      });
      this.sessionModes.set(forkId, activeMode);
      this.hub.setSessionPermissionMode?.(forkId, activeMode);
      return {
        ...base,
        sessionId: forkId,
        forkedFrom: sessionId,
        ...this.mergeOptions(forkId, opts, true),
        permissionMode: activeMode,
        autoApprove: activeMode === "full" || undefined,
        notice: "Создана копия чата с полной историей. Оригинал на компьютере не затронут.",
      };
    } catch {
      if (clonedDir) await rm(clonedDir, { recursive: true, force: true }).catch(() => {});
    }

    // Fallback: start a clean ACP session and inject context into the first prompt.
    const created = await this.hub.request("session/new", { cwd: chat.cwd, mcpServers: [] });
    const newSessionId = asText(asRecord(created).sessionId);
    if (!newSessionId) throw new Error("Agent did not return a session ID");
    const opts = await this.ensureModelOptions(sessionOptions(created), chat.model);
    this.cachedOptions.set(newSessionId, opts);
    this.openedSessions.add(newSessionId);
    const summary: ChatSummary = { ...chat, id: newSessionId, title: forkTitle, updatedAt: new Date().toISOString() };
    this.forkedChats.set(newSessionId, summary);
    this.saveStoredChat({
      id: newSessionId,
      title: forkTitle,
      cwd: chat.cwd,
      model: chat.model,
      forkedFrom: sessionId,
      updatedAt: summary.updatedAt!,
    });
    this.sessionModes.set(newSessionId, activeMode);
    this.hub.setSessionPermissionMode?.(newSessionId, activeMode);
    const context = formatForkContext(messages, title ?? chat.title);
    if (context) this.pendingForkPrefix.set(newSessionId, context);
    return {
      ...base,
      sessionId: newSessionId,
      forkedFrom: sessionId,
      ...this.mergeOptions(newSessionId, opts, true),
      permissionMode: activeMode,
      autoApprove: activeMode === "full" || undefined,
      notice: "Создан новый чат с контекстом переписки (оригинал занят на компьютере).",
    };
  }

  async new({ cwd, model }: ChatNewRequest) {
    await this.closeOtherIdleSessions();
    const raw = await this.hub.request("session/new", { cwd, mcpServers: [] });
    const created = newAcpSession(raw, cwd);
    const opts = await this.ensureModelOptions({ models: created.models, configOptions: created.configOptions }, model);
    this.cachedOptions.set(created.sessionId, opts);
    this.openedSessions.add(created.sessionId);
    const now = new Date().toISOString();
    this.saveStoredChat({
      id: created.sessionId,
      title: "Новый чат",
      cwd,
      model,
      updatedAt: now,
    });
    const activeMode = this.defaultPermissionMode();
    this.sessionModes.set(created.sessionId, activeMode);
    this.hub.setSessionPermissionMode?.(created.sessionId, activeMode);
    const quota = await this.refreshQuota();
    return {
      ...created,
      ...this.mergeOptions(created.sessionId, opts),
      ...(quota ? { quota } : {}),
      permissionMode: activeMode,
      autoApprove: activeMode === "full" || undefined,
    };
  }

  async branch(req: ChatBranchRequest): Promise<ChatOpenResult> {
    const forked = await this.fork(req.chatId);
    const branchTitle = (forked.title ?? "Чат").replace(/\s*·\s*копия$/, "") + " · ветка";
    const stored = this.forkedChats.get(forked.sessionId);
    if (stored) {
      stored.title = branchTitle;
      this.saveStoredChat({
        id: forked.sessionId,
        title: branchTitle,
        cwd: forked.cwd,
        model: stored.model,
        forkedFrom: req.chatId,
        updatedAt: new Date().toISOString(),
      });
    }
    const quota = await this.refreshQuota();
    return {
      ...forked,
      title: branchTitle,
      ...(quota ? { quota } : {}),
      ...(req.quote ? { seedQuote: req.quote } : {}),
      notice: "Создана ветка чата DeepSeek Harness от выбранного фрагмента.",
    };
  }
}