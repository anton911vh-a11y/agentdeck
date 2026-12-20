import WebSocket from "ws";
import { nowIso, type TaskInfo } from "../../protocol/src/index.ts";
import { agentError, asObject, notFound } from "./http.ts";
import { Store } from "./store.ts";
import { BUFFER_LIMIT, Tunnel } from "./tunnel.ts";

type Output = { type: "output"; stream: "stdout" | "stderr"; data: string };
type TaskEvent = { topic: string; payload: Record<string, unknown> };
type LiveTask = { bytes: number; retained: number; output: Output[]; clients: Set<WebSocket> };

const terminal = ["done", "error", "cancelled"];
const OUTPUT_LIMIT = 256 * 1024;
const EARLY_LIMIT = 1024 * 1024;
const key = (hostId: string, taskId: string) => hostId + "/" + taskId;

function retainHistory(tasks: TaskInfo[]) {
  const counts = new Map<string, number>();
  const count = (task: TaskInfo) => {
    const scope = key(task.hostId, task.agentId);
    const total = (counts.get(scope) ?? 0) + 1;
    counts.set(scope, total);
    return total;
  };
  let total = 0;
  for (const task of tasks) {
    if (task.status === "running") {
      count(task);
      total++;
    }
  }
  return tasks.slice().reverse().filter(task => {
    if (task.status === "running") return true;
    if (total >= 200 || count(task) > 50) return false;
    total++;
    return true;
  }).reverse();
}

export class Tasks {
  private live = new Map<string, LiveTask>();
  private creating = new Map<string, { count: number; earlyBytes: number; early: TaskEvent[] }>();
  /** Called once when a tracked task reaches a terminal status (done/error/cancelled). */
  onFinished?: (hostId: string, taskId: string, status: TaskInfo["status"]) => void;

  constructor(private store: Store) {}

  /** Decoded stdout/stderr text retained for a task (newest chunks up to the output limit). */
  output(hostId: string, taskId: string): string {
    const live = this.live.get(key(hostId, taskId));
    if (!live) return "";
    let text = "";
    for (const frame of live.output) {
      try { text += Buffer.from(frame.data, "base64").toString("utf8"); } catch { /* skip malformed chunk */ }
    }
    return text;
  }

  async create(hostId: string, agentId: string, tunnel: Tunnel, prompt: string, cwd?: string, model?: string) {
    const pending = this.creating.get(hostId) ?? { count: 0, earlyBytes: 0, early: [] };
    pending.count++;
    this.creating.set(hostId, pending);
    try {
      const result = asObject(await tunnel.command("task.create", {
        agentId, prompt, cwd, ...(model ? { model } : {}),
      }));
      const id = result.taskId;
      if (typeof id !== "string" || !id || id.length > 256 || this.store.snapshot.tasks.some(task => task.id === id)) {
        throw agentError("Host returned an invalid or duplicate task ID");
      }
      this.store.update(data => {
        if (!data.hosts.some(host => host.id === hostId)) throw notFound();
        data.tasks.push({ id, hostId, agentId, status: "running", startedAt: nowIso(), bytes: 0 });
        data.tasks = retainHistory(data.tasks);
      });
      this.prune();
      const early = pending.early.filter(event => event.payload.taskId === id);
      pending.early = pending.early.filter(event => event.payload.taskId !== id);
      for (const event of early) {
        if (typeof event.payload.data === "string") pending.earlyBytes -= event.payload.data.length;
        this.event(hostId, event.topic, event.payload);
      }
      return { taskId: id, status: "running" };
    } finally {
      if (--pending.count === 0) this.creating.delete(hostId);
    }
  }

  get(id: string) {
    const task = this.store.snapshot.tasks.find(row => row.id === id);
    if (!task) return undefined;
    return { ...task, bytes: this.live.get(key(task.hostId, id))?.bytes ?? task.bytes };
  }

  event(hostId: string, topic: string, payload: Record<string, unknown>) {
    const id = payload.taskId;
    if (typeof id !== "string") return;
    if (topic === "task.finished" && payload.status === undefined) {
      payload = { ...payload, status: payload.exitCode === 0 ? "done" : "error" };
    }
    if (topic === "task.output" && ((payload.stream !== "stdout" && payload.stream !== "stderr") ||
        typeof payload.data !== "string")) return;
    if (topic !== "task.output" && payload.status !== "running" && !terminal.includes(String(payload.status))) return;
    const task = this.store.snapshot.tasks.find(row => row.id === id && row.hostId === hostId);
    if (!task) {
      // A host can emit output before task.create has returned its ID.
      const pending = this.creating.get(hostId);
      if (pending && pending.early.length < 64) {
        const data = typeof payload.data === "string" ? payload.data : undefined;
        if (pending.earlyBytes + (data?.length ?? 0) <= EARLY_LIMIT) {
          pending.earlyBytes += data?.length ?? 0;
          pending.early.push({ topic, payload: { taskId: id, stream: payload.stream, data,
            status: payload.status, exitCode: payload.exitCode } });
        }
      }
      return;
    }
    if (task.status !== "running") return;

    const live = this.state(task);
    if (topic === "task.output") {
      const data = payload.data as string;
      const frame: Output = { type: "output", stream: payload.stream as Output["stream"], data };
      live.bytes += Buffer.from(data, "base64").length;
      if (data.length <= OUTPUT_LIMIT) {
        live.output.push(frame);
        live.retained += data.length;
        while (live.retained > OUTPUT_LIMIT || live.output.length > 1024) {
          live.retained -= live.output.shift()!.data.length;
        }
      } else {
        live.output = [];
        live.retained = 0;
      }
      for (const ws of live.clients) {
        if (ws.bufferedAmount > BUFFER_LIMIT) ws.close(1013, "Task client too slow");
        else if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(frame));
      }
      return;
    }
    if (payload.status === "running") return;
    const status = payload.status as TaskInfo["status"];
    const exitCode = Number.isInteger(payload.exitCode) || payload.exitCode === null
      ? payload.exitCode as number | null : undefined;
    this.store.update(data => {
      Object.assign(data.tasks.find(row => row.id === id)!, {
        status, exitCode, finishedAt: nowIso(), bytes: live.bytes,
      });
      data.tasks = retainHistory(data.tasks);
    });
    for (const ws of live.clients) this.status(ws, { ...task, status, exitCode });
    this.prune();
    this.onFinished?.(hostId, id, status);
  }

  attach(task: TaskInfo, ws: WebSocket) {
    const live = this.state(task);
    for (const frame of live.output) ws.send(JSON.stringify(frame));
    if (task.status !== "running") return this.status(ws, task);
    live.clients.add(ws);
    ws.once("close", () => live.clients.delete(ws));
  }

  prune() {
    const retained = new Set(this.store.snapshot.tasks.map(task => key(task.hostId, task.id)));
    for (const [id, live] of this.live) {
      if (retained.has(id)) continue;
      for (const ws of live.clients) ws.close(1008, "Task removed");
      this.live.delete(id);
    }
  }

  flush() {
    const changed = this.store.snapshot.tasks.some(task => {
      const live = this.live.get(key(task.hostId, task.id));
      return live && live.bytes !== task.bytes;
    });
    if (changed) {
      this.store.update(data => {
        for (const task of data.tasks) task.bytes = this.live.get(key(task.hostId, task.id))?.bytes ?? task.bytes;
      });
    }
  }

  private state(task: TaskInfo) {
    const id = key(task.hostId, task.id);
    let live = this.live.get(id);
    if (!live) {
      live = { bytes: task.bytes ?? 0, retained: 0, output: [], clients: new Set() };
      this.live.set(id, live);
    }
    return live;
  }

  private status(ws: WebSocket, task: TaskInfo) {
    if (ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify({ type: "status", status: task.status, exitCode: task.exitCode }));
    ws.close(1000);
  }
}
