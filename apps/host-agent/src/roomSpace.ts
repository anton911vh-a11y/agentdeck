import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, unlink, writeFile } from "node:fs/promises";
import { basename, join, resolve, sep } from "node:path";
import type { AgentInfo, RoomEvent, RoomKnowledgeDocument, RoomKnowledgeEntry, RoomMessage } from "@agentdeck/protocol";
import { HostError, record, string, optionalString } from "./util.ts";

const TTL_LOCK = 300_000;
const ROOM_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const TASK_ID_PATTERN = /^rtask-\d{6}$/;
const SAFE_NAME_PATTERN = /^[\p{L}\p{N}][\p{L}\p{N}._ -]{0,127}$/u;
const MAX_MESSAGE_TEXT = 16_000;

function extractTitleAndPreview(filename: string, content: string, explicitTitle?: string): { title: string; preview: string; bytes: number } {
  const bytes = Buffer.byteLength(content, "utf8");
  const lines = content.split(/\r?\n/);
  const heading = lines.find(line => /^#{1,3}\s+\S/.test(line))?.replace(/^#{1,3}\s+/, "").trim();
  const title = (explicitTitle?.trim() || heading || filename.replace(/\.md$/i, "")).slice(0, 160);
  const plain = content
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/[`*_~>#]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  const preview = plain.length > 240 ? plain.slice(0, 237) + "…" : plain;
  return { title, preview, bytes };
}

function normalizeCapabilities(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return [...new Set(raw.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map(item => item.trim().toLowerCase()))];
  }
  if (raw && typeof raw === "object") {
    const caps = raw as Record<string, unknown>;
    return [
      ...(caps.acp ? ["acp"] : []),
      ...(caps.webUi || caps.webui ? ["webui"] : []),
      ...(caps.exec ? ["exec"] : []),
      ...(caps.chat ? ["chat"] : []),
    ];
  }
  return [];
}

function clampLimit(raw: unknown, fallback: number, max: number): number {
  const n = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : NaN;
  if (!Number.isFinite(n)) return fallback;
  return Math.max(1, Math.min(max, Math.trunc(n)));
}

function safeName(value: string, field: string): string {
  if (!SAFE_NAME_PATTERN.test(value) || value === "." || value === ".." || basename(value) !== value) {
    throw new HostError("bad-request", `Invalid ${field}`);
  }
  return value;
}

function assertTaskId(value: string): string {
  if (!TASK_ID_PATTERN.test(value)) throw new HostError("bad-request", "Invalid taskId");
  return value;
}

export interface RoomAgent {
  id: string;
  harness: string;
  model: string;
  kind: string;
  capabilities: string[];
  skills: string[];
  weight: number;
  expertOnly?: boolean;
}

interface RoomTeam {
  mode: "manual" | "auto";
  leader: string | null;
  subordinates: string[];
  experts: Record<string, string>;
  members?: Array<Record<string, unknown>>;
  autoFallback?: boolean;
}

export class RoomSpace {
  private readonly root: string;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(
    home: string,
    readonly roomId: string,
  ) {
    if (!ROOM_ID_PATTERN.test(roomId)) throw new HostError("bad-request", "Invalid roomId");
    this.root = join(home, "shared", "rooms", roomId);
  }

  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.catch(() => undefined).then(fn);
    this.chain = next.catch(() => undefined);
    return next;
  }

  private path(...parts: string[]): string {
    return join(this.root, ...parts);
  }

  private async ensure(): Promise<void> {
    await mkdir(this.path("knowledge", "_drafts"), { recursive: true, mode: 0o700 });
    await mkdir(this.path("tasks"), { recursive: true });
    await mkdir(this.path("locks"), { recursive: true });
    await mkdir(this.path("agents"), { recursive: true });
    await mkdir(this.path("events"), { recursive: true });
    await mkdir(this.path("messages"), { recursive: true });
  }

  private async readJson<T>(file: string): Promise<T | null> {
    try { return JSON.parse(await readFile(file, "utf8")) as T; } catch { return null; }
  }

  private async writeJsonAtomic(file: string, value: unknown): Promise<void> {
    const tmp = `${file}.tmp.${randomUUID()}`;
    await writeFile(tmp, JSON.stringify(value, null, 2));
    await rename(tmp, file);
  }

  private async appendEvent(type: string, agent: string, taskId: string | undefined, payload: Record<string, unknown> = {}): Promise<void> {
    const line = JSON.stringify({ ts: Date.now(), type, agent, taskId, payload }) + "\n";
    await writeFile(this.path("events", "events.jsonl"), line, { flag: "a" });
  }

  private async acquireLock(resource: string, holder: string): Promise<boolean> {
    const lockDir = this.path("locks", `${resource}.lock`);
    const tryCreate = async (): Promise<boolean> => {
      try {
        await mkdir(lockDir);
        await writeFile(join(lockDir, "info"), JSON.stringify({ holder, ts: Date.now(), ttl: TTL_LOCK }));
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") return false;
        return false;
      }
    };
    if (await tryCreate()) return true;
    // Recover a lock left behind by a crashed process once its TTL expires.
    try {
      const info = JSON.parse(await readFile(join(lockDir, "info"), "utf8")) as { ts?: number; ttl?: number };
      const ts = Number(info.ts);
      const ttl = Number.isFinite(Number(info.ttl)) && Number(info.ttl) > 0 ? Number(info.ttl) : TTL_LOCK;
      if (!Number.isFinite(ts) || Date.now() - ts <= ttl) return false;
      await rm(lockDir, { recursive: true, force: true });
    } catch {
      // A lock being created right now has no info file yet; treat it as fresh.
      return false;
    }
    return tryCreate();
  }

  private async releaseLock(resource: string): Promise<void> {
    try { await rm(this.path("locks", `${resource}.lock`), { recursive: true, force: true }); } catch { /* ignore */ }
  }

  private async registry(): Promise<{ agents: RoomAgent[]; team: RoomTeam } | null> {
    return this.readJson(this.path("agents", "registry.json"));
  }

  private async writeRegistry(value: { agents: RoomAgent[]; team: RoomTeam }): Promise<void> {
    await this.writeJsonAtomic(this.path("agents", "registry.json"), value);
  }

  /** Обновить каталог агентов комнаты из состава host-агентов (capabilities/skills/weight). */
  async syncCatalog(agents: Array<AgentInfo | Record<string, unknown>>): Promise<RoomAgent[]> {
    return this.serialize(async () => {
      await this.ensure();
      const current = await this.registry();
      const catalog: RoomAgent[] = [];
      for (const raw of Array.isArray(agents) ? agents : []) {
        const a = raw as Record<string, unknown>;
        const id = typeof a.id === "string" ? a.id.trim() : "";
        if (!id) continue;
        const capabilities = normalizeCapabilities(a.capabilities);
        if (!capabilities.includes("acp") && !capabilities.includes("exec") && !capabilities.includes("chat")) continue;
        catalog.push({
          id,
          harness: typeof a.name === "string" && a.name.trim() ? a.name.trim() : id,
          model: typeof a.version === "string" && a.version.trim() ? a.version.trim() : id,
          kind: typeof a.kind === "string" && a.kind.trim() ? a.kind.trim() : "exec",
          capabilities,
          skills: [id],
          weight: 1,
        });
      }
      const team: RoomTeam = current?.team ?? { mode: "manual", leader: null, subordinates: [], experts: {} };
      await this.writeRegistry({ agents: catalog, team });
      return catalog;
    });
  }

  /** Записать команду комнаты (manual/auto), обновить экспертов при auto. */
  async setTeam(team: RoomTeam): Promise<RoomTeam> {
    return this.serialize(async () => {
      await this.ensure();
      const current = (await this.registry()) ?? { agents: [], team: {} as RoomTeam };
      const next: RoomTeam = {
        mode: team?.mode === "auto" ? "auto" : "manual",
        leader: team?.leader ?? null,
        subordinates: Array.isArray(team?.subordinates) ? team.subordinates : [],
        experts: team?.experts ?? {},
        ...(Array.isArray(team?.members) ? { members: team.members } : {}),
        ...(typeof team?.autoFallback === "boolean" ? { autoFallback: team.autoFallback } : {}),
      };
      if (next.mode === "auto") {
        const alive = current.agents.filter(a => !a.expertOnly);
        alive.sort((a, b) => (b.weight ?? 0) - (a.weight ?? 0) || (b.capabilities.length - a.capabilities.length) || a.id.localeCompare(b.id));
        const leader = alive[0];
        if (leader) {
          next.leader = leader.id;
          const experts: Record<string, string> = {};
          for (const a of alive) for (const s of a.skills || []) if (!experts[s] || a.id === leader.id) experts[s] = a.id;
          next.experts = experts;
          next.subordinates = alive.filter(a => a.id !== leader.id).map(a => a.id);
        }
        await this.appendEvent("team.auto_elected", next.leader ?? "system", undefined, { experts: next.experts });
      }
      current.team = next;
      await this.writeRegistry(current);
      await this.appendEvent("team.assigned", next.leader ?? "system", undefined, { mode: next.mode });
      return next;
    });
  }

  async getTeam(): Promise<RoomTeam> {
    return (await this.registry())?.team ?? { mode: "manual", leader: null, subordinates: [], experts: {} };
  }

  async listAgents(): Promise<RoomAgent[]> {
    return (await this.registry())?.agents ?? [];
  }

  private queuePath(): string {
    return this.path("tasks", "queue.jsonl");
  }

  private async readQueue(): Promise<Record<string, unknown>[]> {
    try {
      const text = await readFile(this.queuePath(), "utf8");
      return text.split("\n").filter(line => line.trim()).flatMap(line => {
        try {
          const parsed = JSON.parse(line) as unknown;
          return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? [parsed as Record<string, unknown>] : [];
        } catch {
          return [];
        }
      });
    } catch {
      return [];
    }
  }

  private async writeQueue(records: Record<string, unknown>[]): Promise<void> {
    const file = this.queuePath();
    const tmp = `${file}.tmp.${randomUUID()}`;
    await writeFile(tmp, records.map(record => JSON.stringify(record)).join("\n") + (records.length ? "\n" : ""));
    await rename(tmp, file);
  }

  private async upsertQueue(record: Record<string, unknown>): Promise<void> {
    const records = await this.readQueue();
    const index = records.findIndex(row => row.id === record.id);
    if (index >= 0) records[index] = { ...records[index], ...record };
    else records.push(record);
    await this.writeQueue(records);
  }

  private nextTaskId(taken: Set<string>): string {
    let suffix = Date.now() % 1_000_000;
    let id = `rtask-${String(suffix).padStart(6, "0")}`;
    while (taken.has(id)) {
      suffix = (suffix + 1) % 1_000_000;
      id = `rtask-${String(suffix).padStart(6, "0")}`;
    }
    return id;
  }

  /** Создать комнатную задачу (в том числе подзадачу лидера: assignee + model + parentId). */
  async createTask(payload: Record<string, unknown>): Promise<{ taskId: string; title: string; assignee: string | null; model: string | null; maxAttempts: number }> {
    return this.serialize(async () => {
      await this.ensure();
      const title = string(payload.title ?? payload.prompt, "title");
      const prompt = optionalString(payload.prompt, "prompt") ?? title;
      const assignee = optionalString(payload.assignee, "assignee") ?? null;
      const assigneeName = optionalString(payload.assigneeName, "assigneeName");
      const model = optionalString(payload.model, "model") ?? null;
      const parentId = payload.parentId === undefined || payload.parentId === null
        ? null
        : assertTaskId(string(payload.parentId, "parentId"));
      const dependsOn = payload.dependsOn === undefined
        ? []
        : (Array.isArray(payload.dependsOn) ? payload.dependsOn.map(item => assertTaskId(string(item, "dependsOn"))) : (() => { throw new HostError("bad-request", "Invalid dependsOn"); })());
      const rawMaxAttempts = typeof payload.maxAttempts === "number" && Number.isInteger(payload.maxAttempts) ? payload.maxAttempts : 3;
      const maxAttempts = Math.max(1, Math.min(20, rawMaxAttempts));
      const createdBy = optionalString(payload.createdBy, "createdBy");
      const createdByName = optionalString(payload.createdByName, "createdByName");
      const queue = await this.readQueue();
      const id = this.nextTaskId(new Set(queue.map(row => typeof row.id === "string" ? row.id : "")));
      const rec = {
        id, title, prompt, scope: "room", status: "open", createdAt: Date.now(),
        assignee, model, parentId, attempts: 0, maxAttempts, dependsOn,
        ...(assigneeName ? { assigneeName } : {}),
        ...(createdBy ? { createdBy } : {}),
        ...(createdByName ? { createdByName } : {}),
      };
      await writeFile(this.queuePath(), JSON.stringify(rec) + "\n", { flag: "a" });
      await this.writeJsonAtomic(this.path("tasks", `${id}.json`), { ...rec, spec: prompt, result: null });
      await this.appendEvent("task.created", createdByName ?? createdBy ?? "system", id, {
        title, ...(assignee ? { assignee } : {}), ...(model ? { model } : {}), ...(parentId ? { parentId } : {}),
      });
      return { taskId: id, title, assignee, model, maxAttempts };
    });
  }

  /** Взять задачу в работу (advisory lock). Повторный claim тем же исполнителем — новая попытка. */
  async claimTask(payload: Record<string, unknown>): Promise<{ ok: boolean; taskId: string; attempts?: number }> {
    return this.serialize(async () => {
      const taskId = assertTaskId(string(payload.taskId, "taskId"));
      const agentId = optionalString(payload.agentId, "agentId") ?? "system";
      const assigneeName = optionalString(payload.assigneeName, "assigneeName");
      await this.ensure();
      let ok = await this.acquireLock(`task-${taskId}`, agentId);
      if (!ok) {
        try {
          const info = JSON.parse(await readFile(this.path("locks", `task-${taskId}.lock`, "info"), "utf8")) as { holder?: string };
          ok = info.holder === agentId;
        } catch {
          ok = false;
        }
      }
      if (!ok) return { ok: false, taskId };
      const queue = await this.readQueue();
      const index = queue.findIndex(row => row.id === taskId);
      const meta = (await this.readJson<Record<string, unknown>>(this.path("tasks", `${taskId}.json`))) ?? {};
      const base: Record<string, unknown> = { ...meta, ...(index >= 0 ? queue[index] : {}), id: taskId };
      const attempts = (typeof base.attempts === "number" ? base.attempts : 0) + 1;
      const updated = {
        ...base,
        status: "in_progress",
        assignee: agentId,
        ...(assigneeName ? { assigneeName } : {}),
        attempts,
        startedAt: typeof base.startedAt === "number" ? base.startedAt : Date.now(),
      };
      await this.writeJsonAtomic(this.path("tasks", `${taskId}.json`),
        { ...updated, spec: base.spec ?? base.prompt ?? base.title ?? taskId, result: base.result ?? null });
      await this.upsertQueue(updated);
      await this.appendEvent("task.claimed", assigneeName ?? agentId, taskId, { attempts, assignee: agentId });
      return { ok: true, taskId, attempts };
    });
  }

  /** Зафиксировать результат (сводку, артефакт) и снять блокировку. */
  async finishTask(payload: Record<string, unknown>): Promise<{ ok: boolean; taskId: string; status: string }> {
    return this.serialize(async () => {
      const taskId = assertTaskId(string(payload.taskId, "taskId"));
      await this.ensure();
      const agentId = optionalString(payload.agentId, "agentId") ?? "system";
      const assigneeName = optionalString(payload.assigneeName, "assigneeName");
      const outcome = string(payload.outcome ?? "done", "outcome");
      const artifact = optionalString(payload.artifact, "artifact");
      const summary = typeof payload.summary === "string" ? payload.summary : undefined;
      const status = outcome === "done" ? "done" : outcome === "cancelled" ? "cancelled" : "error";
      const meta = (await this.readJson<Record<string, unknown>>(this.path("tasks", `${taskId}.json`))) ?? {};
      const queue = await this.readQueue();
      const index = queue.findIndex(row => row.id === taskId);
      const base: Record<string, unknown> = { ...meta, ...(index >= 0 ? queue[index] : {}), id: taskId };
      const updated = {
        ...base,
        status, outcome, finishedAt: Date.now(), artifact: artifact ?? null,
        ...(assigneeName ? { assigneeName } : {}),
        ...(summary !== undefined ? { summary } : {}),
      };
      await this.writeJsonAtomic(this.path("tasks", `${taskId}.json`),
        { ...updated, spec: base.spec ?? base.prompt ?? base.title ?? taskId, result: base.result ?? null });
      await this.upsertQueue(updated);
      await this.appendEvent(status === "cancelled" ? "task.cancelled" : "task.done", assigneeName ?? agentId, taskId, {
        outcome, ...(artifact ? { artifact } : {}), ...(summary ? { summary } : {}),
      });
      await this.releaseLock(`task-${taskId}`);
      return { ok: true, taskId, status };
    });
  }

  /** Отменить задачу и снять advisory lock. */
  async cancelTask(payload: Record<string, unknown>): Promise<{ ok: boolean; taskId: string; status: string }> {
    return this.serialize(async () => {
      const taskId = assertTaskId(string(payload.taskId, "taskId"));
      await this.ensure();
      const agentId = optionalString(payload.agentId, "agentId") ?? "system";
      const assigneeName = optionalString(payload.assigneeName, "assigneeName");
      const summary = typeof payload.summary === "string" && payload.summary.trim() ? payload.summary.trim() : "Задача отменена";
      const meta = (await this.readJson<Record<string, unknown>>(this.path("tasks", `${taskId}.json`))) ?? {};
      const queue = await this.readQueue();
      const index = queue.findIndex(row => row.id === taskId);
      const base: Record<string, unknown> = { ...meta, ...(index >= 0 ? queue[index] : {}), id: taskId };
      const updated = {
        ...base,
        status: "cancelled",
        outcome: "cancelled",
        finishedAt: Date.now(),
        summary,
        ...(assigneeName ? { assigneeName } : {}),
      };
      await this.writeJsonAtomic(this.path("tasks", `${taskId}.json`),
        { ...updated, spec: base.spec ?? base.prompt ?? base.title ?? taskId, result: base.result ?? null });
      await this.upsertQueue(updated);
      await this.appendEvent("task.cancelled", assigneeName ?? agentId, taskId, { summary });
      await this.releaseLock(`task-${taskId}`);
      return { ok: true, taskId, status: "cancelled" };
    });
  }

  async getTask(payload: Record<string, unknown>): Promise<Record<string, unknown> | null> {
    const taskId = assertTaskId(string(payload.taskId, "taskId"));
    const meta = await this.readJson<Record<string, unknown>>(this.path("tasks", `${taskId}.json`));
    const queue = await this.readQueue();
    const entry = queue.find(row => row.id === taskId);
    if (!meta && !entry) return null;
    return { ...(entry ?? {}), ...(meta ?? {}) };
  }

  async listTasks(): Promise<unknown[]> {
    return this.readQueue();
  }

  /** Опубликовать знание: черновик → rename в knowledge/, обновить index. */
  async publishKnowledge(payload: Record<string, unknown>): Promise<{ file: string; source: string; title: string; bytes: number }> {
    return this.serialize(async () => {
      const filename = safeName(string(payload.filename, "filename"), "filename");
      if (filename === "index.json") throw new HostError("bad-request", "Invalid filename");
      const source = safeName(optionalString(payload.source, "source") ?? "system", "source");
      const content = string(payload.content ?? "", "content", true);
      const explicitTitle = optionalString(payload.title, "title");
      const knowledgeRoot = resolve(this.root, "knowledge");
      const draftDir = resolve(knowledgeRoot, "_drafts", source);
      const targetPath = resolve(knowledgeRoot, filename);
      if (!draftDir.startsWith(knowledgeRoot + sep) || !targetPath.startsWith(knowledgeRoot + sep)) {
        throw new HostError("bad-request", "Invalid knowledge path");
      }
      await this.ensure();
      await mkdir(draftDir, { recursive: true });
      await writeFile(join(draftDir, filename), content, "utf8");
      await rename(join(draftDir, filename), targetPath);
      const { title, preview, bytes } = extractTitleAndPreview(filename, content, explicitTitle);
      const idx = (await this.readJson<{ entries: Array<Record<string, unknown>> }>(this.path("knowledge", "index.json"))) ?? { entries: [] };
      const entry: RoomKnowledgeEntry = {
        id: `kb-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
        path: `knowledge/${filename}`,
        filename,
        updatedAt: Date.now(),
        source,
        title,
        preview,
        bytes,
      };
      const existing = idx.entries.findIndex(e => e.path === `knowledge/${filename}`);
      if (existing >= 0) idx.entries[existing] = entry as unknown as Record<string, unknown>;
      else idx.entries.push(entry as unknown as Record<string, unknown>);
      await this.writeJsonAtomic(this.path("knowledge", "index.json"), idx);
      await this.appendEvent("knowledge.published", source, undefined, { filename, title, bytes });
      return { file: filename, source, title, bytes };
    });
  }

  async listKnowledge(): Promise<RoomKnowledgeEntry[]> {
    const entries = (await this.readJson<{ entries: Array<Record<string, unknown>> }>(this.path("knowledge", "index.json")))?.entries ?? [];
    const knowledgeRoot = resolve(this.root, "knowledge");
    const out: RoomKnowledgeEntry[] = [];
    for (const raw of entries) {
      const filename = typeof raw.filename === "string" ? raw.filename : "";
      let title = typeof raw.title === "string" ? raw.title : undefined;
      let preview = typeof raw.preview === "string" ? raw.preview : undefined;
      let bytes = typeof raw.bytes === "number" ? raw.bytes : undefined;
      if (filename && (preview === undefined || bytes === undefined || !title)) {
        try {
          const safe = safeName(filename, "filename");
          const targetPath = resolve(knowledgeRoot, safe);
          if (targetPath.startsWith(knowledgeRoot + sep)) {
            const content = await readFile(targetPath, "utf8");
            const meta = extractTitleAndPreview(safe, content, title);
            title = title || meta.title;
            preview = preview ?? meta.preview;
            bytes = bytes ?? meta.bytes;
          }
        } catch { /* legacy entry without file on disk */ }
      }
      out.push({
        id: typeof raw.id === "string" ? raw.id : `kb-${filename}`,
        path: typeof raw.path === "string" ? raw.path : `knowledge/${filename}`,
        filename,
        updatedAt: typeof raw.updatedAt === "number" ? raw.updatedAt : 0,
        source: typeof raw.source === "string" ? raw.source : "system",
        ...(title ? { title } : {}),
        ...(preview !== undefined ? { preview } : {}),
        ...(bytes !== undefined ? { bytes } : {}),
      });
    }
    return out.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  }

  async readKnowledge(payload: Record<string, unknown>): Promise<RoomKnowledgeDocument> {
    const filename = safeName(string(payload.filename, "filename"), "filename");
    if (filename === "index.json") throw new HostError("bad-request", "Invalid filename");
    const knowledgeRoot = resolve(this.root, "knowledge");
    const targetPath = resolve(knowledgeRoot, filename);
    if (!targetPath.startsWith(knowledgeRoot + sep)) throw new HostError("bad-request", "Invalid knowledge path");
    let content: string;
    try {
      content = await readFile(targetPath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new HostError("not-found", "Knowledge document not found");
      throw error;
    }
    const idx = await this.readJson<{ entries: Array<Record<string, unknown>> }>(this.path("knowledge", "index.json"));
    const existing = idx?.entries?.find(e => e.filename === filename || e.path === `knowledge/${filename}`);
    const meta = extractTitleAndPreview(filename, content, typeof existing?.title === "string" ? existing.title : undefined);
    return {
      filename,
      path: `knowledge/${filename}`,
      source: typeof existing?.source === "string" ? existing.source : "system",
      updatedAt: typeof existing?.updatedAt === "number" ? existing.updatedAt : Date.now(),
      content,
      bytes: meta.bytes,
      title: meta.title,
    };
  }

  async deleteKnowledge(payload: Record<string, unknown>): Promise<{ ok: boolean; file: string }> {
    return this.serialize(async () => {
      const filename = safeName(string(payload.filename, "filename"), "filename");
      if (filename === "index.json") throw new HostError("bad-request", "Invalid filename");
      const actor = optionalString(payload.source, "source") ?? "system";
      const knowledgeRoot = resolve(this.root, "knowledge");
      const targetPath = resolve(knowledgeRoot, filename);
      if (!targetPath.startsWith(knowledgeRoot + sep)) throw new HostError("bad-request", "Invalid knowledge path");
      try {
        await unlink(targetPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      const idx = (await this.readJson<{ entries: Array<Record<string, unknown>> }>(this.path("knowledge", "index.json"))) ?? { entries: [] };
      const filtered = idx.entries.filter(e => e.filename !== filename && e.path !== `knowledge/${filename}`);
      await this.writeJsonAtomic(this.path("knowledge", "index.json"), { entries: filtered });
      await this.appendEvent("knowledge.deleted", actor, undefined, { filename });
      return { ok: true, file: filename };
    });
  }

  private messagesPath(): string {
    return this.path("messages", "messages.jsonl");
  }

  async postMessage(payload: Record<string, unknown>): Promise<RoomMessage> {
    return this.serialize(async () => {
      await this.ensure();
      const text = string(payload.text, "text").trim();
      if (!text) throw new HostError("bad-request", "Message text is required");
      if (text.length > MAX_MESSAGE_TEXT) throw new HostError("bad-request", "Message text is too long");
      const authorId = optionalString(payload.authorId, "authorId") ?? "system";
      const authorName = optionalString(payload.authorName, "authorName") ?? authorId;
      const authorRole = optionalString(payload.authorRole, "authorRole");
      const rawKind = payload.kind;
      const kind: RoomMessage["kind"] = rawKind === "agent" || rawKind === "system" ? rawKind : "user";
      const taskIdRaw = optionalString(payload.taskId, "taskId");
      const taskId = taskIdRaw ? assertTaskId(taskIdRaw) : undefined;
      const message: RoomMessage = {
        id: `rmsg-${Date.now()}-${randomUUID().slice(0, 8)}`,
        authorId,
        authorName,
        ...(authorRole ? { authorRole } : {}),
        kind,
        text,
        ...(taskId ? { taskId } : {}),
        createdAt: Date.now(),
      };
      await writeFile(this.messagesPath(), JSON.stringify(message) + "\n", { flag: "a" });
      await this.appendEvent("message.posted", authorName, taskId, {
        kind, preview: text.length > 120 ? text.slice(0, 117) + "…" : text,
      });
      return message;
    });
  }

  async listMessages(payload: Record<string, unknown> = {}): Promise<RoomMessage[]> {
    const limit = clampLimit(payload.limit, 100, 200);
    try {
      const raw = await readFile(this.messagesPath(), "utf8");
      const messages = raw.split("\n").filter(line => line.trim()).flatMap(line => {
        try {
          const parsed = JSON.parse(line) as RoomMessage;
          return parsed && typeof parsed.id === "string" && typeof parsed.text === "string" ? [parsed] : [];
        } catch {
          return [];
        }
      });
      return messages.slice(-limit);
    } catch {
      return [];
    }
  }

  async listEvents(payload: Record<string, unknown> = {}): Promise<RoomEvent[]> {
    const limit = clampLimit(payload.limit, 100, 300);
    try {
      const raw = await readFile(this.path("events", "events.jsonl"), "utf8");
      const events = raw.split("\n").filter(line => line.trim()).flatMap(line => {
        try {
          const parsed = JSON.parse(line) as RoomEvent;
          return parsed && typeof parsed.type === "string" && typeof parsed.ts === "number" ? [parsed] : [];
        } catch {
          return [];
        }
      });
      return events.slice(-limit).reverse();
    } catch {
      return [];
    }
  }

  async dispatch(cmd: string, payload: Record<string, unknown>): Promise<unknown> {
    const name = cmd.replace(/^rooms\./, "");
    switch (name) {
      case "tasks.create": return this.createTask(payload);
      case "tasks.claim": return this.claimTask(payload);
      case "tasks.finish": return this.finishTask(payload);
      case "tasks.cancel": return this.cancelTask(payload);
      case "tasks.get": return this.getTask(payload);
      case "tasks.list": return this.listTasks();
      case "knowledge.list": return this.listKnowledge();
      case "knowledge.publish": return this.publishKnowledge(payload);
      case "knowledge.read": return this.readKnowledge(payload);
      case "knowledge.delete": return this.deleteKnowledge(payload);
      case "messages.list": return this.listMessages(payload);
      case "messages.post": return this.postMessage(payload);
      case "events.list": return this.listEvents(payload);
      case "team.get": return this.getTeam();
      case "team.set": return this.setTeam(payload.team as RoomTeam);
      case "agents.list": return this.listAgents();
      case "agents.sync": return this.syncCatalog(Array.isArray(payload.agents) ? payload.agents as Array<AgentInfo | Record<string, unknown>> : []);
      default: throw new HostError("bad-request", `Unknown room command ${cmd}`);
    }
  }
}