import {
  harnessModelCatalog,
  type AgentInfo, type Room, type RoomTeam, type RoomTeamActor,
} from "../../protocol/src/index.ts";
import { asObject, badRequest } from "./http.ts";

/** Minimal host projection the leader engine needs to pick an executor. */
export interface LeaderHostInfo {
  id: string;
  name?: string;
  ownerId?: string;
  online: boolean;
  agents: AgentInfo[];
}

/** An agent actor from the room team that can actually run `task.create` on its host. */
export interface LeaderExecutor {
  /** canonical actor id: `agent:<hostId>:<agentId>` */
  id: string;
  hostId: string;
  agentId: string;
  model?: string;
  label?: string;
  role?: string;
  skills: string[];
  hostOnline: boolean;
  canExec: boolean;
}

/** Minimal task starter the relay provides to the leader engine. */
export type LeaderCreateTask = (hostId: string, agentId: string, prompt: string, cwd?: string, model?: string) => Promise<{ taskId: string }>;

export interface LeaderTaskSpec {
  id: string;
  title: string;
  prompt?: string;
  subtasks?: unknown;
  maxAttempts?: number;
  assignee?: string;
  /** Room user who initiated the task (used to notify the host owner about remote launches). */
  requestedBy?: string;
}

export interface LeaderSubtaskPlan {
  title: string;
  prompt: string;
  assignee: string;
  hostId: string;
  agentId: string;
  model?: string;
  maxAttempts: number;
}

export interface LeaderEngineDeps {
  room(roomId: string): Room | undefined;
  hosts(): LeaderHostInfo[];
  roomCommand(roomId: string, cmd: string, payload: Record<string, unknown>): Promise<unknown>;
  /** Starts a task on the host (`task.create`) and returns its relay task id. */
  createTask(hostId: string, agentId: string, prompt: string, cwd?: string, model?: string): Promise<{ taskId: string }>;
  /** Optional hook to cancel a running task on its executor host. */
  cancelTask?(hostId: string, taskId: string): Promise<void>;
  /** Optional live event emitter for room WebSocket subscribers. */
  onRoomEvent?(roomId: string, type: string, detail?: Record<string, unknown>): void;
  /** Current relay status of a task; used to catch tasks that finished before registration. */
  taskStatus?(hostId: string, taskId: string): string | undefined;
  /** Decoded stdout/stderr of a task. */
  taskOutput?(hostId: string, taskId: string): string;
  /** Persisted unfinished leader runs (restored after a relay restart). */
  loadRuns?(): unknown[];
  saveRuns?(runs: unknown[]): void;
  /** Called when a task is launched on a host owned by another room participant. */
  notifyHostOwner?(input: {
    hostId: string; ownerId: string; hostName?: string; roomId: string;
    parentTaskId: string; taskTitle: string; subtaskTitle: string;
    subtaskTaskId?: string; requestedBy: string;
  }): void;
  /** Base delay for exponential retry backoff (default 1000 ms). */
  retryBaseDelayMs?: number;
  log?(message: string, error?: boolean): void;
}

export interface LeaderStartResult {
  started: boolean;
  reason?: string;
  parentTaskId: string;
  subtasks?: Array<{ taskId?: string; title: string; assignee: string; model?: string }>;
}

interface LeaderSubtaskState {
  plan: LeaderSubtaskPlan;
  roomTaskId?: string;
  attempts: number;
  status: "pending" | "running" | "done" | "error";
  relayTaskId?: string;
  artifact?: string;
  summary?: string;
}

interface LeaderRun {
  roomId: string;
  parentTaskId: string;
  parentTitle: string;
  leaderId: string;
  projectPath?: string;
  subtasks: LeaderSubtaskState[];
  finalized: boolean;
  requestedBy?: string;
}

const ACTOR_AGENT = /^agent:([^:]+):(.+)$/;
const MAX_KNOWLEDGE_OUTPUT = 64_000;
const MAX_SUMMARY = 8_000;
export const MAX_LEADER_SUBTASKS = 32;
const MAX_RETRY_DELAY_MS = 30_000;

/** Exponential delay before retrying a failed subtask: 1s, 2s, 4s... capped at 30s. */
export function leaderRetryDelay(attempt: number, baseMs = 1_000): number {
  const base = Number.isFinite(baseMs) && baseMs > 0 ? baseMs : 1_000;
  const retriesDone = Math.max(0, Math.trunc(attempt) - 1);
  return Math.min(MAX_RETRY_DELAY_MS, Math.round(base * 2 ** Math.min(retriesDone, 10)));
}

export function parseAgentActorId(value: string | undefined): { hostId: string; agentId: string } | undefined {
  const match = ACTOR_AGENT.exec(value ?? "");
  return match ? { hostId: match[1], agentId: match[2] } : undefined;
}

function agentCanExec(agent: AgentInfo | undefined): boolean {
  if (!agent) return false;
  return agent.capabilities?.exec === true || agent.capabilities?.chat === true;
}

/**
 * Actors from the room team that can receive an exec subtask. Both
 * `team.members` (current team builder) and legacy `leader` / `experts` /
 * `subordinates` ids are considered.
 */
export function deriveLeaderExecutors(team: RoomTeam | undefined, hosts: LeaderHostInfo[]): LeaderExecutor[] {
  if (!team) return [];
  const actors = new Map<string, { hostId: string; agentId: string; actor?: RoomTeamActor }>();
  const addActor = (id: string | undefined, actor?: RoomTeamActor) => {
    const parsed = actor && actor.hostId && actor.agentId
      ? { hostId: actor.hostId, agentId: actor.agentId }
      : parseAgentActorId(id);
    if (!parsed) return;
    const canonical = `agent:${parsed.hostId}:${parsed.agentId}`;
    const existing = actors.get(canonical);
    if (existing) {
      if (actor && !existing.actor) existing.actor = actor;
      return;
    }
    actors.set(canonical, { ...parsed, ...(actor ? { actor } : {}) });
  };
  for (const member of team.members ?? []) {
    if (member.kind !== "agent") continue;
    addActor(member.id || (member.hostId && member.agentId ? `agent:${member.hostId}:${member.agentId}` : undefined), member);
  }
  addActor(team.leader);
  for (const actorId of Object.values(team.experts ?? {})) addActor(actorId);
  for (const sub of team.subordinates ?? []) {
    if (typeof sub === "string") addActor(sub);
  }

  const executors: LeaderExecutor[] = [];
  for (const [id, entry] of actors) {
    const host = hosts.find(row => row.id === entry.hostId);
    const agent = host?.agents.find(row => row.id === entry.agentId);
    const catalog = harnessModelCatalog(entry.agentId);
    const model = entry.actor?.model || catalog.defaultModel || agent?.version || undefined;
    const skills = [...(entry.actor?.skills ?? [])].map(skill => skill.toLowerCase()).filter(Boolean);
    executors.push({
      id,
      hostId: entry.hostId,
      agentId: entry.agentId,
      ...(model ? { model } : {}),
      label: entry.actor?.label ?? agent?.name ?? entry.agentId,
      ...(entry.actor?.role ? { role: entry.actor.role } : {}),
      skills,
      hostOnline: Boolean(host?.online),
      canExec: agentCanExec(agent),
    });
  }
  executors.sort((a, b) => a.id.localeCompare(b.id));
  return executors;
}

interface LeaderStep {
  title: string;
  prompt?: string;
  assignee?: string;
  model?: string;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Break the task into steps. Explicit `subtasks` (from the client) win; else
 * newline / numbered-list items become steps; a single line is one step.
 */
export function splitLeaderSteps(task: Pick<LeaderTaskSpec, "title" | "prompt" | "subtasks">): LeaderStep[] {
  if (Array.isArray(task.subtasks)) {
    const explicit: LeaderStep[] = [];
    for (const item of task.subtasks) {
      if (typeof item === "string") {
        const title = item.trim();
        if (title) explicit.push({ title });
        continue;
      }
      const rec = asObject(item);
      const title = typeof rec.title === "string" ? rec.title.trim()
        : typeof rec.prompt === "string" ? rec.prompt.trim() : "";
      if (!title) continue;
      explicit.push({
        title,
        ...(typeof rec.prompt === "string" && rec.prompt.trim() ? { prompt: rec.prompt.trim() } : {}),
        ...(typeof rec.assignee === "string" && rec.assignee.trim() ? { assignee: rec.assignee.trim() } : {}),
        ...(typeof rec.model === "string" && rec.model.trim() ? { model: rec.model.trim() } : {}),
      });
    }
    if (explicit.length) return explicit;
  }
  const text = (task.prompt?.trim() || task.title.trim());
  const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
    .map(line => line.replace(/^(?:[-*•]+|\d+[.)]|\(?\d+\))\s*/, "").trim())
    .filter(Boolean);
  if (lines.length > 1) return lines.map(title => ({ title }));
  const clauses = text.split(/;\s+/).map(part => part.trim()).filter(Boolean);
  if (clauses.length > 1) return clauses.map(title => ({ title }));
  return [{ title: task.title.trim() || text }];
}

function keywordScore(text: string, executor: LeaderExecutor): number {
  const tokens = text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(token => token.length >= 3);
  if (!tokens.length) return 0;
  const haystacks = [executor.agentId, executor.label ?? "", executor.model ?? "", ...executor.skills]
    .map(value => value.toLowerCase()).filter(Boolean);
  let score = 0;
  for (const token of tokens) {
    for (const hay of haystacks) {
      if (hay === token) score += 3;
      else if (hay.includes(token) || token.includes(hay)) score += 1;
    }
  }
  return score;
}

function chooseExecutor(
  stepText: string,
  eligible: LeaderExecutor[],
  team: RoomTeam | undefined,
  counts: Map<string, number>,
  preferred?: LeaderExecutor,
): LeaderExecutor {
  if (preferred) return preferred;
  const lower = stepText.toLowerCase();
  for (const [skill, actorId] of Object.entries(team?.experts ?? {})) {
    const name = skill.trim().toLowerCase();
    if (!name) continue;
    const pattern = new RegExp(`(^|[^\\p{L}\\p{N}_])${escapeRegExp(name)}(?=$|[^\\p{L}\\p{N}_])`, "u");
    if (!pattern.test(lower)) continue;
    const expert = eligible.find(executor => executor.id === actorId);
    if (expert) return expert;
  }
  const scored = eligible
    .map(executor => ({ executor, score: keywordScore(lower, executor) }))
    .filter(item => item.score > 0);
  if (scored.length) {
    scored.sort((a, b) => b.score - a.score
      || (counts.get(a.executor.id) ?? 0) - (counts.get(b.executor.id) ?? 0)
      || a.executor.id.localeCompare(b.executor.id));
    return scored[0].executor;
  }
  const workers = eligible.filter(executor => executor.role !== "leader");
  const pool = workers.length ? workers : eligible;
  return [...pool].sort((a, b) => (counts.get(a.id) ?? 0) - (counts.get(b.id) ?? 0) || a.id.localeCompare(b.id))[0];
}

/** Choose who leads a task: explicit team leader, then the actor that can run subtasks. */
export function pickLeaderId(team: RoomTeam | undefined, executors: LeaderExecutor[], taskAssignee?: string): string | undefined {
  const eligible = executors.filter(executor => executor.canExec);
  if (team?.leader) {
    const parsed = parseAgentActorId(team.leader);
    if (parsed) {
      const canonical = `agent:${parsed.hostId}:${parsed.agentId}`;
      if (executors.some(executor => executor.id === canonical)) return canonical;
    } else if (team.leader.trim()) {
      return team.leader.trim();
    }
  }
  if (taskAssignee) {
    const match = eligible.find(executor => executor.id === taskAssignee || executor.agentId === taskAssignee);
    if (match) return match.id;
  }
  const withExec = executors.find(executor => executor.canExec);
  if (withExec) return withExec.id;
  const firstAgent = executors[0];
  if (firstAgent) return firstAgent.id;
  return team?.leader || taskAssignee || undefined;
}

function buildSubtaskPrompt(
  parentTitle: string,
  title: string,
  explicitPrompt: string | undefined,
  projectPath: string | undefined,
  roomContext?: string,
): string {
  const body = (explicitPrompt ?? title).trim();
  const lines = [body];
  if (body !== parentTitle.trim()) {
    lines.push("", `Общая задача: ${parentTitle.trim()}`);
  }
  if (projectPath) lines.push(`Проект: ${projectPath}`);
  if (roomContext) lines.push("", "Контекст комнаты:", roomContext);
  return lines.join("\n");
}

/**
 * Decompose a room task into subtasks with assignee + model. Each step goes to
 * an exec-capable team actor: an explicit assignee wins, then `team.experts`
 * matches, then keyword/skill matches, then the least-loaded worker.
 */
export function planLeaderSubtasks(
  task: LeaderTaskSpec,
  executors: LeaderExecutor[],
  team?: RoomTeam,
  projectPath?: string,
  roomContext?: string,
): LeaderSubtaskPlan[] {
  const eligible = executors.filter(executor => executor.canExec);
  if (!eligible.length) return [];
  const wantedAssignee = typeof task.assignee === "string" && task.assignee.trim() ? task.assignee.trim() : "";
  const preferred = wantedAssignee
    ? eligible.find(executor => executor.id === wantedAssignee || executor.agentId === wantedAssignee || executor.label === wantedAssignee)
    : undefined;
  const rawAttempts = typeof task.maxAttempts === "number" && Number.isFinite(task.maxAttempts) ? Math.trunc(task.maxAttempts) : 3;
  const maxAttempts = Math.max(1, Math.min(20, rawAttempts));
  const steps = splitLeaderSteps(task);
  if (steps.length > MAX_LEADER_SUBTASKS) {
    throw badRequest(`Слишком много подзадач: максимум ${MAX_LEADER_SUBTASKS}, получено ${steps.length}`);
  }
  const counts = new Map<string, number>();
  const plans: LeaderSubtaskPlan[] = [];
  for (const step of steps) {
    const explicit = step.assignee
      ? eligible.find(executor => executor.id === step.assignee || executor.agentId === step.assignee || executor.label === step.assignee)
      : undefined;
    const executor = chooseExecutor(`${step.title} ${step.prompt ?? ""}`, eligible, team, counts, explicit ?? preferred);
    counts.set(executor.id, (counts.get(executor.id) ?? 0) + 1);
    const title = step.title.slice(0, 300);
    const model = step.model || executor.model;
    plans.push({
      title,
      prompt: buildSubtaskPrompt(task.title, title, step.prompt, projectPath, roomContext),
      assignee: executor.id,
      hostId: executor.hostId,
      agentId: executor.agentId,
      ...(model ? { model } : {}),
      maxAttempts,
    });
  }
  return plans;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** `publishKnowledge` requires a safe file/dir name: no colons or slashes. */
function knowledgeSource(value: string): string {
  const cleaned = value
    .replace(/[^\p{L}\p{N}._ -]+/gu, "-")
    .replace(/^[^\p{L}\p{N}]+/u, "")
    .replace(/[^\p{L}\p{N}]+$/u, "")
    .slice(0, 64);
  return cleaned || "leader";
}

function summarizeOutput(output: string): string {
  const lines = output.trim().split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (!lines.length) return "";
  const last = lines[lines.length - 1];
  const text = last.length >= 8 ? last : lines.slice(-2).join(" ");
  return text.length > 300 ? text.slice(0, 297) + "…" : text;
}

/**
 * The leader engine turns a room task into subtasks on the room host, runs each
 * subtask with `task.create` on the executor's computer, retries failed runs up
 * to `maxAttempts`, publishes every result to the room knowledge base and
 * writes the combined summary back into `task.done`.
 */
export class LeaderEngine {
  private readonly runs = new Map<string, LeaderRun>();
  private readonly tasks = new Map<string, { run: LeaderRun; subtask: LeaderSubtaskState }>();
  private readonly deferredRestores = new Set<string>();

  constructor(private readonly deps: LeaderEngineDeps) {
    this.restoreRuns();
  }

  private persist(): void {
    try {
      const runs = [...this.runs.values()].filter(run => !run.finalized).map(run => structuredClone(run));
      this.deps.saveRuns?.(runs);
    } catch (error) {
      this.log(`Leader: не удалось сохранить состояние: ${errorText(error)}`, true);
    }
  }

  private roomHostReady(run: LeaderRun): boolean {
    const room = this.deps.room(run.roomId);
    if (!room) return true; // Keep legacy behavior when room lookup is absent (e.g. unit tests).
    return Boolean(this.deps.hosts().find(host => host.id === room.hostId)?.online);
  }

  private restoreRuns(): void {
    const saved = this.deps.loadRuns?.();
    if (!Array.isArray(saved)) return;
    for (const value of saved) {
      if (!value || typeof value !== "object") continue;
      const run = value as LeaderRun;
      if (typeof run.roomId !== "string" || typeof run.parentTaskId !== "string" ||
          !Array.isArray(run.subtasks) || run.finalized) continue;
      const runKey = `${run.roomId}:${run.parentTaskId}`;
      this.runs.set(runKey, run);
      // Always re-attach already-running relay tasks immediately so fast events after restart are never missed.
      for (const sub of run.subtasks) {
        if (sub?.plan && sub.status === "running" && sub.relayTaskId &&
            this.deps.taskStatus?.(sub.plan.hostId, sub.relayTaskId) === "running") {
          this.tasks.set(`${sub.plan.hostId}/${sub.relayTaskId}`, { run, subtask: sub });
        }
      }
      if (!this.roomHostReady(run)) {
        this.deferredRestores.add(runKey);
        continue;
      }
      this.reconcileRun(runKey, run);
    }
  }

  private reconcileRun(runKey: string, run: LeaderRun): void {
    let stillWaiting = false;
    const hosts = this.deps.hosts();
    for (const sub of run.subtasks) {
      if (!sub?.plan || sub.status === "done" || sub.status === "error") continue;
      if (sub.status === "running" && sub.relayTaskId) {
        const status = this.deps.taskStatus?.(sub.plan.hostId, sub.relayTaskId);
        if (status === "running") {
          this.tasks.set(`${sub.plan.hostId}/${sub.relayTaskId}`, { run, subtask: sub });
        } else {
          void this.failRestoredSubtask(run, sub);
        }
        continue;
      }
      if (sub.status === "pending") {
        const room = this.deps.room(run.roomId);
        const targetOnline = !room || Boolean(hosts.find(host => host.id === sub.plan.hostId)?.online);
        if (!targetOnline) {
          stillWaiting = true;
          continue;
        }
        void this.dispatch(run, sub)
          .then(() => this.finalizeIfDone(run))
          .catch(error => this.failRestoredSubtask(run, sub, errorText(error)));
        continue;
      }
      void this.failRestoredSubtask(run, sub);
    }
    if (stillWaiting) this.deferredRestores.add(runKey);
    else this.deferredRestores.delete(runKey);
  }

  /** Reconcile deferred restored leader runs once a room or executor host reconnects. */
  onHostConnected(hostId: string): void {
    if (!this.deferredRestores.size) return;
    for (const runKey of [...this.deferredRestores]) {
      const run = this.runs.get(runKey);
      if (!run || run.finalized) {
        this.deferredRestores.delete(runKey);
        continue;
      }
      const room = this.deps.room(run.roomId);
      const relevant = !room || room.hostId === hostId || run.subtasks.some(sub => sub.plan?.hostId === hostId && sub.status !== "done" && sub.status !== "error");
      if (!relevant || !this.roomHostReady(run)) continue;
      this.reconcileRun(runKey, run);
    }
  }

  activeRelayTask(roomId: string, roomTaskId: string): { hostId: string; relayTaskId: string } | undefined {
    for (const run of this.runs.values()) {
      if (run.roomId !== roomId) continue;
      const sub = run.subtasks.find(item => item.roomTaskId === roomTaskId && item.relayTaskId);
      if (sub?.relayTaskId) return { hostId: sub.plan.hostId, relayTaskId: sub.relayTaskId };
    }
    return undefined;
  }

  async cancel(roomId: string, parentTaskId: string): Promise<boolean> {
    const runKey = `${roomId}:${parentTaskId}`;
    const run = this.runs.get(runKey);
    if (!run) return false;
    run.finalized = true;
    this.deferredRestores.delete(runKey);
    const toCancel: Array<{ hostId: string; relayTaskId: string }> = [];
    for (const sub of run.subtasks) {
      if (sub.relayTaskId && (sub.status === "running" || sub.status === "pending")) {
        const key = `${sub.plan.hostId}/${sub.relayTaskId}`;
        this.tasks.delete(key);
        toCancel.push({ hostId: sub.plan.hostId, relayTaskId: sub.relayTaskId });
      }
      if (sub.status === "pending" || sub.status === "running") {
        sub.status = "error";
        sub.summary = "Задача отменена";
        if (sub.roomTaskId) {
          await this.deps.roomCommand(roomId, "rooms.tasks.cancel", {
            taskId: sub.roomTaskId, agentId: sub.plan.assignee, summary: "Задача отменена",
          }).catch(() => undefined);
        }
      }
    }
    await Promise.allSettled(toCancel.map(item => this.deps.cancelTask?.(item.hostId, item.relayTaskId)));
    await this.deps.roomCommand(roomId, "rooms.tasks.cancel", {
      taskId: parentTaskId, agentId: run.leaderId, summary: "Задача отменена пользователем",
    }).catch(() => undefined);
    await this.postRoomMessage(roomId, run.leaderId, "agent", `Задача ${parentTaskId} «${run.parentTitle}» отменена.`, parentTaskId);
    this.runs.delete(runKey);
    this.persist();
    this.deps.onRoomEvent?.(roomId, "task.updated", { taskId: parentTaskId, status: "cancelled" });
    return true;
  }

  private async postRoomMessage(roomId: string, authorId: string, kind: "agent" | "system", text: string, taskId?: string): Promise<void> {
    try {
      await this.deps.roomCommand(roomId, "rooms.messages.post", {
        authorId,
        authorName: authorId.startsWith("agent:") ? `Лидер (${authorId.split(":").slice(2).join(":")})` : authorId,
        kind,
        text,
        ...(taskId ? { taskId } : {}),
      });
      this.deps.onRoomEvent?.(roomId, "message.created", { taskId });
    } catch {
      // Room feed messages are best-effort; never fail the task run for a missing handler.
    }
  }

  private async loadRoomContext(roomId: string): Promise<string | undefined> {
    const sections: string[] = [];
    try {
      const kbRaw = await this.deps.roomCommand(roomId, "rooms.knowledge.list", {});
      const entries = Array.isArray(kbRaw) ? kbRaw : (asObject(kbRaw).entries as unknown[] | undefined) ?? [];
      const top = entries.slice(0, 5).map(item => {
        const rec = asObject(item);
        const title = String(rec.title ?? rec.filename ?? "").trim();
        const preview = String(rec.preview ?? "").trim().slice(0, 220);
        return title ? `- ${title}${preview ? `: ${preview}` : ""}` : "";
      }).filter(Boolean);
      if (top.length) sections.push("Недавние знания:\n" + top.join("\n"));
    } catch { /* optional context */ }
    try {
      const msgRaw = await this.deps.roomCommand(roomId, "rooms.messages.list", { limit: 6 });
      const messages = Array.isArray(msgRaw) ? msgRaw : (asObject(msgRaw).messages as unknown[] | undefined) ?? [];
      const lines = messages.slice(-6).map(item => {
        const rec = asObject(item);
        const author = String(rec.authorName ?? rec.authorId ?? "Участник").trim();
        const text = String(rec.text ?? "").trim().slice(0, 220);
        return text ? `- ${author}: ${text}` : "";
      }).filter(Boolean);
      if (lines.length) sections.push("Последние сообщения комнаты:\n" + lines.join("\n"));
    } catch { /* optional context */ }
    if (!sections.length) return undefined;
    const joined = sections.join("\n\n");
    return joined.length > 3000 ? joined.slice(0, 2997) + "…" : joined;
  }

  private async failRestoredSubtask(run: LeaderRun, sub: LeaderSubtaskState, detail?: string): Promise<void> {
    const message = `relay перезапущен${detail ? `: ${detail}` : ""}`;
    if (sub.status === "error") return;
    sub.status = "error";
    sub.summary = message;
    this.persist();
    if (sub.roomTaskId) {
      try {
        await this.deps.roomCommand(run.roomId, "rooms.tasks.finish", {
          taskId: sub.roomTaskId, agentId: sub.plan.assignee, outcome: "error", summary: message,
        });
      } catch (error) {
        this.log(`Leader: не удалось отметить подзадачу ${sub.roomTaskId} после перезапуска: ${errorText(error)}`, true);
      }
    }
    this.persist();
    await this.finalizeIfDone(run);
  }

  private log(message: string, error = false): void {
    this.deps.log?.(message, error);
  }

  isRunning(roomId: string, parentTaskId: string): boolean {
    return this.runs.has(`${roomId}:${parentTaskId}`);
  }

  async start(room: Room, task: LeaderTaskSpec): Promise<LeaderStartResult> {
    const parentTaskId = task.id;
    const runKey = `${room.id}:${parentTaskId}`;
    if (this.runs.has(runKey)) return { started: false, reason: "already-running", parentTaskId };

    const executors = deriveLeaderExecutors(room.team, this.deps.hosts());
    const roomContext = await this.loadRoomContext(room.id);
    const plan = planLeaderSubtasks(task, executors, room.team, room.projectPath, roomContext);
    if (!plan.length) return { started: false, reason: "no-executors", parentTaskId };

    const leaderId = pickLeaderId(room.team, executors, task.assignee) ?? plan[0].assignee;
    const run: LeaderRun = {
      roomId: room.id,
      parentTaskId,
      parentTitle: task.title,
      leaderId,
      projectPath: room.projectPath,
      subtasks: plan.map(item => ({ plan: item, attempts: 0, status: "pending" })),
      finalized: false,
      ...(task.requestedBy ? { requestedBy: task.requestedBy } : {}),
    };
    this.runs.set(runKey, run);
    this.persist();

    // 1. Create a room subtask (assignee + model) for each planned step.
    for (const sub of run.subtasks) {
      try {
        const created = asObject(await this.deps.roomCommand(room.id, "rooms.tasks.create", {
          title: sub.plan.title,
          prompt: sub.plan.prompt,
          assignee: sub.plan.assignee,
          ...(sub.plan.model ? { model: sub.plan.model } : {}),
          parentId: run.parentTaskId,
          maxAttempts: sub.plan.maxAttempts,
          createdBy: run.leaderId,
        }));
        const subtaskId = typeof created.taskId === "string" && created.taskId ? created.taskId : undefined;
        if (!subtaskId) throw new Error("комната не вернула идентификатор подзадачи");
        sub.roomTaskId = subtaskId;
      } catch (error) {
        sub.status = "error";
        sub.summary = `Не удалось создать подзадачу: ${errorText(error)}`;
        this.log(`Leader: ${sub.summary}`, true);
      }
    }
    this.persist();
    if (!run.subtasks.some(sub => sub.roomTaskId)) {
      run.finalized = true;
      this.runs.delete(runKey);
      this.persist();
      return { started: false, reason: "subtasks-not-created", parentTaskId };
    }

    // 2. Dispatch every subtask through `task.create` on the executor's host.
    for (const sub of run.subtasks) {
      if (sub.status === "error") continue;
      await this.dispatch(run, sub);
    }
    this.deps.onRoomEvent?.(room.id, "task.updated", { taskId: parentTaskId });
    await this.postRoomMessage(
      room.id,
      run.leaderId,
      "agent",
      `Запущена задача ${parentTaskId} «${run.parentTitle}» — подзадач: ${run.subtasks.filter(s => s.roomTaskId).length}.`,
      parentTaskId,
    );
    await this.finalizeIfDone(run);

    return {
      started: true,
      parentTaskId,
      subtasks: run.subtasks.map(sub => ({
        ...(sub.roomTaskId ? { taskId: sub.roomTaskId } : {}),
        title: sub.plan.title,
        assignee: sub.plan.assignee,
        ...(sub.plan.model ? { model: sub.plan.model } : {}),
      })),
    };
  }

  private async dispatch(run: LeaderRun, sub: LeaderSubtaskState): Promise<void> {
    if (sub.status === "done" || sub.status === "error" || !sub.roomTaskId) return;
    if (sub.attempts >= sub.plan.maxAttempts) {
      await this.failSubtask(run, sub, "Исчерпано число попыток");
      return;
    }
    sub.attempts += 1;
    try {
      const claimed = asObject(await this.deps.roomCommand(run.roomId, "rooms.tasks.claim", {
        taskId: sub.roomTaskId,
        agentId: sub.plan.assignee,
      }));
      if (claimed.ok === false) throw new Error("не удалось взять подзадачу в работу");
      const started = asObject(await this.deps.createTask(sub.plan.hostId, sub.plan.agentId, sub.plan.prompt, run.projectPath, sub.plan.model));
      const relayTaskId = typeof started.taskId === "string" ? started.taskId : "";
      if (!relayTaskId) throw new Error("хост исполнителя не вернул идентификатор задачи");
      sub.relayTaskId = relayTaskId;
      sub.status = "running";
      this.tasks.set(`${sub.plan.hostId}/${relayTaskId}`, { run, subtask: sub });
      this.persist();
      this.deps.onRoomEvent?.(run.roomId, "task.updated", { taskId: sub.roomTaskId, parentTaskId: run.parentTaskId });
      if (run.requestedBy) {
        const host = this.deps.hosts().find(row => row.id === sub.plan.hostId);
        if (host?.ownerId && host.ownerId !== run.requestedBy) {
          try {
            this.deps.notifyHostOwner?.({
              hostId: sub.plan.hostId, ownerId: host.ownerId, ...(host.name ? { hostName: host.name } : {}),
              roomId: run.roomId, parentTaskId: run.parentTaskId, taskTitle: run.parentTitle,
              subtaskTitle: sub.plan.title, ...(sub.roomTaskId ? { subtaskTaskId: sub.roomTaskId } : {}),
              requestedBy: run.requestedBy,
            });
          } catch (error) {
            this.log(`Leader: не удалось отправить уведомление владельцу ${host.id}: ${errorText(error)}`, true);
          }
        }
      }
      // A very fast task may already have finished while `task.create` was in flight.
      const current = this.deps.taskStatus?.(sub.plan.hostId, relayTaskId);
      if (current && current !== "running") await this.onTaskFinished(sub.plan.hostId, relayTaskId, current);
    } catch (error) {
      this.log(`Leader: подзадача ${sub.roomTaskId} не запущена (попытка ${sub.attempts}/${sub.plan.maxAttempts}): ${errorText(error)}`, true);
      await this.retryOrFail(run, sub, `Не удалось запустить задачу: ${errorText(error)}`);
    }
  }

  private async retryOrFail(run: LeaderRun, sub: LeaderSubtaskState, message: string): Promise<void> {
    if (sub.attempts < sub.plan.maxAttempts) {
      sub.relayTaskId = undefined;
      sub.status = "pending";
      sub.summary = message;
      this.persist();
      const delay = leaderRetryDelay(sub.attempts, this.deps.retryBaseDelayMs);
      const runKey = `${run.roomId}:${run.parentTaskId}`;
      this.log(`Leader: повтор подзадачи ${sub.roomTaskId ?? sub.plan.title} через ${delay} мс (попытка ${sub.attempts + 1}/${sub.plan.maxAttempts})`);
      const timer = setTimeout(() => {
        if (this.runs.get(runKey) !== run || sub.status === "done" || sub.status === "error") return;
        void this.dispatch(run, sub)
          .then(() => this.finalizeIfDone(run))
          .catch(error => this.failSubtask(run, sub, `Не удалось повторить задачу: ${errorText(error)}`));
      }, delay);
      timer.unref?.();
      return;
    }
    await this.failSubtask(run, sub, message);
  }

  private async failSubtask(run: LeaderRun, sub: LeaderSubtaskState, message: string): Promise<void> {
    if (sub.status === "error") return;
    sub.status = "error";
    sub.summary = message;
    if (sub.roomTaskId) {
      try {
        await this.deps.roomCommand(run.roomId, "rooms.tasks.finish", {
          taskId: sub.roomTaskId,
          agentId: sub.plan.assignee,
          outcome: "error",
          summary: message,
        });
      } catch (error) {
        this.log(`Leader: не удалось завершить подзадачу ${sub.roomTaskId}: ${errorText(error)}`, true);
      }
    }
    await this.finalizeIfDone(run);
  }

  /** Called by the relay when an exec task tracked by `task.create` reaches a terminal status. */
  async onTaskFinished(hostId: string, relayTaskId: string, status: string): Promise<void> {
    const key = `${hostId}/${relayTaskId}`;
    const entry = this.tasks.get(key);
    if (!entry) return;
    this.tasks.delete(key);
    const { run, subtask } = entry;
    if (subtask.status !== "running") return;
    const output = this.deps.taskOutput?.(hostId, relayTaskId) ?? "";
    if (status === "done") {
      await this.completeSubtask(run, subtask, output);
      await this.finalizeIfDone(run);
      return;
    }
    if (status === "cancelled") {
      subtask.attempts = subtask.plan.maxAttempts;
      await this.failSubtask(run, subtask, "Задача отменена");
      return;
    }
    this.log(`Leader: подзадача ${subtask.roomTaskId ?? subtask.plan.title} завершилась со статусом ${status} (попытка ${subtask.attempts}/${subtask.plan.maxAttempts})`, true);
    const tail = summarizeOutput(output);
    await this.retryOrFail(run, subtask, `Задача завершилась со статусом ${status}${tail ? `: ${tail}` : ""}`);
  }

  private async completeSubtask(run: LeaderRun, sub: LeaderSubtaskState, rawOutput: string): Promise<void> {
    const output = rawOutput.trim().slice(0, MAX_KNOWLEDGE_OUTPUT);
    const excerpt = summarizeOutput(output);
    const filename = `${sub.roomTaskId}.md`;
    const content = [
      `# ${sub.plan.title}`,
      "",
      `- Родительская задача: ${run.parentTaskId}`,
      `- Подзадача: ${sub.roomTaskId}`,
      `- Исполнитель: ${sub.plan.assignee}${sub.plan.model ? ` (${sub.plan.model})` : ""}`,
      `- Попыток: ${sub.attempts}/${sub.plan.maxAttempts}`,
      "",
      "## Результат",
      "",
      output || "_Задача не вернула текстового вывода._",
      "",
    ].join("\n");
    let artifact: string | undefined;
    try {
      await this.deps.roomCommand(run.roomId, "rooms.knowledge.publish", {
        filename, content, source: knowledgeSource(sub.plan.assignee),
      });
      artifact = `knowledge/${filename}`;
    } catch (error) {
      this.log(`Leader: не удалось опубликовать ${filename}: ${errorText(error)}`, true);
    }
    try {
      await this.deps.roomCommand(run.roomId, "rooms.tasks.finish", {
        taskId: sub.roomTaskId,
        agentId: sub.plan.assignee,
        outcome: "done",
        ...(artifact ? { artifact } : {}),
        summary: excerpt || "Готово",
      });
    } catch (error) {
      this.log(`Leader: не удалось завершить подзадачу ${sub.roomTaskId}: ${errorText(error)}`, true);
    }
    sub.status = "done";
    if (artifact) sub.artifact = artifact;
    sub.summary = excerpt || "Готово";
    this.persist();
    if (artifact) this.deps.onRoomEvent?.(run.roomId, "knowledge.updated", { filename });
    this.deps.onRoomEvent?.(run.roomId, "task.updated", { taskId: sub.roomTaskId, status: "done" });
  }

  private async finalizeIfDone(run: LeaderRun): Promise<void> {
    if (run.finalized) return;
    if (run.subtasks.some(sub => sub.status === "pending" || sub.status === "running")) return;
    run.finalized = true;
    const done = run.subtasks.filter(sub => sub.status === "done").length;
    const failed = run.subtasks.filter(sub => sub.status === "error").length;
    const outcome = failed === 0 ? "done" : "error";
    const lines = run.subtasks.map((sub, index) => {
      const model = sub.plan.model ? ` (${sub.plan.model})` : "";
      const mark = sub.status === "done" ? "готово" : "ошибка";
      const artifact = sub.artifact ? ` — ${sub.artifact}` : "";
      const detail = sub.summary ? ` — ${sub.summary}` : "";
      return `${index + 1}. ${sub.plan.title} — ${sub.plan.assignee}${model} — ${mark}${artifact}${detail}`;
    });
    const summaryText = [
      `Задача ${run.parentTaskId} «${run.parentTitle}»: выполнено ${done} из ${run.subtasks.length}${failed ? `, ошибок: ${failed}` : ""}.`,
      "",
      ...lines,
    ].join("\n").slice(0, MAX_SUMMARY);
    const filename = `${run.parentTaskId}-summary.md`;
    const knowledge = [
      `# Сводка задачи ${run.parentTaskId}`,
      "",
      `- Задача: ${run.parentTitle}`,
      `- Лидер: ${run.leaderId}`,
      `- Итог: ${failed ? "есть ошибки" : "все подзадачи выполнены"}`,
      "",
      "## Подзадачи",
      "",
      ...lines,
      "",
    ].join("\n");
    let artifact: string | undefined;
    try {
      await this.deps.roomCommand(run.roomId, "rooms.knowledge.publish", {
        filename, content: knowledge, source: knowledgeSource(run.leaderId),
      });
      artifact = `knowledge/${filename}`;
    } catch (error) {
      this.log(`Leader: не удалось опубликовать сводку ${filename}: ${errorText(error)}`, true);
    }
    try {
      await this.deps.roomCommand(run.roomId, "rooms.tasks.finish", {
        taskId: run.parentTaskId,
        agentId: run.leaderId,
        outcome,
        ...(artifact ? { artifact } : {}),
        summary: summaryText,
      });
    } catch (error) {
      this.log(`Leader: не удалось завершить задачу ${run.parentTaskId}: ${errorText(error)}`, true);
    }
    this.runs.delete(`${run.roomId}:${run.parentTaskId}`);
    this.persist();
    if (artifact) this.deps.onRoomEvent?.(run.roomId, "knowledge.updated", { filename });
    this.deps.onRoomEvent?.(run.roomId, "task.updated", { taskId: run.parentTaskId, status: outcome });
    await this.postRoomMessage(run.roomId, run.leaderId, "agent", summaryText, run.parentTaskId);
  }
}
