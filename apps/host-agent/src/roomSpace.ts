import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { basename, join, resolve, sep } from "node:path";
import { HostError, record, string, optionalString } from "./util.ts";

const TTL_LOCK = 300_000;
const ROOM_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const TASK_ID_PATTERN = /^rtask-\d{6}$/;
const SAFE_NAME_PATTERN = /^[\p{L}\p{N}][\p{L}\p{N}._ -]{0,127}$/u;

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

  constructor(
    home: string,
    readonly roomId: string,
  ) {
    if (!ROOM_ID_PATTERN.test(roomId)) throw new HostError("bad-request", "Invalid roomId");
    this.root = join(home, "shared", "rooms", roomId);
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
    try {
      await mkdir(lockDir);
      await writeFile(join(lockDir, "info"), JSON.stringify({ holder, ts: Date.now(), ttl: TTL_LOCK }));
      return true;
    } catch {
      return false;
    }
  }

  private async releaseLock(resource: string): Promise<void> {
    try { await unlink(this.path("locks", `${resource}.lock`, "info")); } catch { /* ignore */ }
    try { await unlink(this.path("locks", `${resource}.lock`)); } catch { /* ignore */ }
  }

  private async registry(): Promise<{ agents: RoomAgent[]; team: RoomTeam } | null> {
    return this.readJson(this.path("agents", "registry.json"));
  }

  private async writeRegistry(value: { agents: RoomAgent[]; team: RoomTeam }): Promise<void> {
    await this.writeJsonAtomic(this.path("agents", "registry.json"), value);
  }

  /** Обновить каталог агентов комнаты из состава host-агентов (capabilities/skills/weight). */
  async syncCatalog(agents: import("@agentdeck/protocol").AgentInfo[]): Promise<RoomAgent[]> {
    await this.ensure();
    const current = await this.registry();
    const catalog: RoomAgent[] = agents.filter(a => a.capabilities?.acp || a.capabilities?.exec || a.capabilities?.chat).map(a => ({
      id: a.id,
      harness: a.name,
      model: a.version ?? a.id,
      kind: a.kind,
      capabilities: [
        ...(a.capabilities?.acp ? ["acp"] : []),
        ...(a.capabilities?.webUi ? ["webui"] : []),
        ...(a.capabilities?.exec ? ["exec"] : []),
        ...(a.capabilities?.chat ? ["chat"] : []),
      ],
      skills: [a.id],
      weight: 1,
    }));
    const team: RoomTeam = current?.team ?? { mode: "manual", leader: null, subordinates: [], experts: {} };
    if (!current) await this.writeRegistry({ agents: catalog, team });
    return catalog;
  }

  /** Записать команду комнаты (manual/auto), обновить экспертов при auto. */
  async setTeam(team: RoomTeam): Promise<RoomTeam> {
    await this.ensure();
    const current = (await this.registry()) ?? { agents: [], team: {} as RoomTeam };
    if (team.mode === "auto") {
      const alive = current.agents.filter(a => !a.expertOnly);
      alive.sort((a, b) => (b.weight ?? 0) - (a.weight ?? 0) || (b.capabilities.length - a.capabilities.length) || a.id.localeCompare(b.id));
      const leader = alive[0];
      if (leader) {
        team.leader = leader.id;
        const experts: Record<string, string> = {};
        for (const a of alive) for (const s of a.skills || []) if (!experts[s] || a.id === leader.id) experts[s] = a.id;
        team.experts = experts;
        team.subordinates = alive.filter(a => a.id !== leader.id).map(a => a.id);
      }
      await this.appendEvent("team.auto_elected", team.leader ?? "system", undefined, { experts: team.experts });
    } else {
      team.experts = team.experts ?? {};
    }
    current.team = team;
    await this.writeRegistry(current);
    await this.appendEvent("team.assigned", team.leader ?? "system", undefined, { mode: team.mode });
    return team;
  }

  async getTeam(): Promise<RoomTeam> {
    return (await this.registry())?.team ?? { mode: "manual", leader: null, subordinates: [], experts: {} };
  }

  async listAgents(): Promise<RoomAgent[]> {
    return (await this.registry())?.agents ?? [];
  }

  /** Создать комнатную задачу в queue.jsonl. */
  async createTask(payload: Record<string, unknown>): Promise<{ taskId: string; title: string }> {
    await this.ensure();
    const title = string(payload.title ?? payload.prompt, "title");
    const assignee = optionalString(payload.assignee, "assignee") ?? null;
    const id = `rtask-${String(Date.now()).slice(-6)}`;
    const rec = { id, title, scope: "room", status: "open", createdAt: Date.now(), assignee, attempts: 0, maxAttempts: 3, dependsOn: [] as string[] };
    await writeFile(this.path("tasks", "queue.jsonl"), JSON.stringify(rec) + "\n", { flag: "a" });
    await this.writeJsonAtomic(this.path("tasks", `${id}.json`), { ...rec, spec: title, result: null });
    await this.appendEvent("task.created", "system", id, { title });
    return { taskId: id, title };
  }

  /** Взять задачу в работу (advisory lock). */
  async claimTask(payload: Record<string, unknown>): Promise<{ ok: boolean; taskId: string }> {
    const taskId = assertTaskId(string(payload.taskId, "taskId"));
    const agentId = optionalString(payload.agentId, "agentId") ?? "system";
    const ok = await this.acquireLock(`task-${taskId}`, agentId);
    if (ok) {
      await this.appendEvent("task.claimed", agentId, taskId, {});
      await this.writeJsonAtomic(this.path("tasks", `${taskId}.json`),
        { ...((await this.readJson(this.path("tasks", `${taskId}.json`))) ?? {}), assignee: agentId, startedAt: Date.now() });
    }
    return { ok, taskId };
  }

  /** Зафиксировать результат и снять блокировку. */
  async finishTask(payload: Record<string, unknown>): Promise<{ ok: boolean; taskId: string }> {
    const taskId = assertTaskId(string(payload.taskId, "taskId"));
    const agentId = optionalString(payload.agentId, "agentId") ?? "system";
    const outcome = string(payload.outcome ?? "done", "outcome");
    const artifact = optionalString(payload.artifact, "artifact");
    const meta = (await this.readJson<Record<string, unknown>>(this.path("tasks", `${taskId}.json`))) ?? {};
    await this.writeJsonAtomic(this.path("tasks", `${taskId}.json`), { ...meta, outcome, finishedAt: Date.now(), artifact: artifact ?? null });
    await this.appendEvent("task.done", agentId, taskId, { outcome, artifact });
    await this.releaseLock(`task-${taskId}`);
    return { ok: true, taskId };
  }

  async listTasks(): Promise<unknown[]> {
    try {
      const text = await readFile(this.path("tasks", "queue.jsonl"), "utf8");
      return text.trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
    } catch {
      return [];
    }
  }

  /** Опубликовать знание: черновик → rename в knowledge/, обновить index. */
  async publishKnowledge(payload: Record<string, unknown>): Promise<{ file: string; source: string }> {
    const filename = safeName(string(payload.filename, "filename"), "filename");
    if (filename === "index.json") throw new HostError("bad-request", "Invalid filename");
    const source = safeName(optionalString(payload.source, "source") ?? "system", "source");
    const content = string(payload.content ?? "", "content");
    const knowledgeRoot = resolve(this.root, "knowledge");
    const draftDir = resolve(knowledgeRoot, "_drafts", source);
    const targetPath = resolve(knowledgeRoot, filename);
    if (!draftDir.startsWith(knowledgeRoot + sep) || !targetPath.startsWith(knowledgeRoot + sep)) {
      throw new HostError("bad-request", "Invalid knowledge path");
    }
    await mkdir(draftDir, { recursive: true });
    await writeFile(join(draftDir, filename), content);
    await rename(join(draftDir, filename), targetPath);
    const idx = (await this.readJson<{ entries: Array<Record<string, unknown>> }>(this.path("knowledge", "index.json"))) ?? { entries: [] };
    const entry = { id: `kb-${Date.now()}`, path: `knowledge/${filename}`, updatedAt: Date.now(), source };
    const existing = idx.entries.findIndex(e => e.path === `knowledge/${filename}`);
    if (existing >= 0) idx.entries[existing] = entry; else idx.entries.push(entry);
    await this.writeJsonAtomic(this.path("knowledge", "index.json"), idx);
    await this.appendEvent("knowledge.published", source, undefined, { filename });
    return { file: filename, source };
  }

  async listKnowledge(): Promise<Record<string, unknown>[]> {
    return (await this.readJson<{ entries: Array<Record<string, unknown>> }>(this.path("knowledge", "index.json")))?.entries ?? [];
  }

  async dispatch(cmd: string, payload: Record<string, unknown>): Promise<unknown> {
    const name = cmd.replace(/^rooms\./, "");
    switch (name) {
      case "tasks.create": return this.createTask(payload);
      case "tasks.claim": return this.claimTask(payload);
      case "tasks.finish": return this.finishTask(payload);
      case "tasks.list": return this.listTasks();
      case "knowledge.list": return this.listKnowledge();
      case "knowledge.publish": return this.publishKnowledge(payload);
      case "team.get": return this.getTeam();
      case "team.set": return this.setTeam(payload.team as RoomTeam);
      case "agents.list": return this.listAgents();
      case "agents.sync": return this.syncCatalog(Array.isArray(payload.agents) ? payload.agents as import("@agentdeck/protocol").AgentInfo[] : []);
      default: throw new HostError("bad-request", `Unknown room command ${cmd}`);
    }
  }
}