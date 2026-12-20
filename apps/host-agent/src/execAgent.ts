import { spawn, type ChildProcess } from "node:child_process";
import { join } from "node:path";
import { nowIso, randomId, type TaskInfo } from "@agentdeck/protocol";
import type { Agent } from "./agentRegistry.ts";
import { readJson, writeJson } from "./config.ts";
import { detached, HostError, prepareSpawn, stopChild, validateCwd } from "./util.ts";

export type EmitEvent = (topic: string, payload: unknown) => void;

interface RunningTask {
  task: TaskInfo;
  child: ChildProcess;
  result: Promise<void>;
  stopping?: Promise<void>;
  reason?: "cancelled" | "error";
}

const maxTasks = 50;
const MODEL_FLAG_PATTERN = /^[A-Za-z0-9._:/-]{1,120}$/;

export function applyModelArg(agentId: string, args: string[], model?: string): string[] {
  const clean = model?.trim();
  if (!clean || !MODEL_FLAG_PATTERN.test(clean)) return [...args];
  if (args.some(arg => arg === "-m" || arg === "--model" || arg.startsWith("--model="))) return [...args];
  const next = [...args];
  if (agentId === "codex") {
    const execIndex = next.indexOf("exec");
    if (execIndex >= 0) next.splice(execIndex + 1, 0, "-m", clean);
    else next.unshift("-m", clean);
    return next;
  }
  if (agentId === "claude") {
    next.unshift("--model", clean);
    return next;
  }
  if (agentId === "gemini") {
    next.unshift("-m", clean);
    return next;
  }
  if (agentId === "zcode") {
    const promptIndex = next.indexOf("--prompt");
    if (promptIndex >= 0) next.splice(promptIndex, 0, "--model", clean);
    else next.push("--model", clean);
    return next;
  }
  return next;
}

export class ExecManager {
  private readonly tasks: TaskInfo[];
  private readonly running = new Map<string, RunningTask>();
  private readonly path: string;
  private closing = false;

  constructor(
    private readonly hostId: string,
    home: string,
    private readonly workspaces: string[],
    private readonly emit: EmitEvent,
    private readonly onChange: (agentId: string, running: boolean, failed?: boolean) => void,
    private readonly onSaveError: () => void = () => {},
    private readonly timeoutMs = 2 * 60 * 60 * 1000,
  ) {
    this.path = join(home, "tasks.json");
    let saved: unknown;
    try {
      saved = readJson(this.path);
    } catch {
      this.onSaveError();
    }
    this.tasks = Array.isArray(saved) ? saved.filter(task => task && typeof task.id === "string").slice(-maxTasks) as TaskInfo[] : [];
    let recovered = false;
    for (const task of this.tasks) {
      if (task.status !== "running") continue;
      Object.assign(task, { status: "error", exitCode: null, finishedAt: nowIso() });
      recovered = true;
    }
    if (recovered) this.persist();
  }

  async create(agent: Agent, prompt: string, cwd: string, model?: string): Promise<{ taskId: string }> {
    cwd = await validateCwd(cwd, this.workspaces);
    if (this.closing) throw new HostError("host-offline", "Host is shutting down");
    const baseArgs = applyModelArg(agent.info.id, agent.args, model);
    const fromArgs = baseArgs.some(arg => arg.includes("{prompt}"));
    const args = baseArgs.map(arg => arg.replaceAll("{prompt}", () => prompt));
    const task: TaskInfo = {
      id: randomId("t"), hostId: this.hostId, agentId: agent.info.id, status: "running",
      startedAt: nowIso(), bytes: 0,
    };
    this.tasks.push(task);
    if (this.tasks.length > maxTasks) this.tasks.shift();
    this.persist();

    let child: ReturnType<typeof spawn>;
    try {
      const prepared = prepareSpawn(agent.command, args);
      child = spawn(prepared.command, prepared.args, {
        cwd, env: { ...process.env, ...agent.env }, detached, shell: false, stdio: "pipe",
        windowsHide: true, windowsVerbatimArguments: prepared.windowsVerbatimArguments,
      });
    } catch {
      this.finish(task, "error", null);
      throw new HostError("agent-error", "Could not start the task process");
    }
    let complete!: () => void;
    const result = new Promise<void>(resolve => { complete = resolve; });
    const running: RunningTask = { task, child, result };
    this.running.set(task.id, running);
    const timer = setTimeout(() => { void this.stop(running, "error"); }, this.timeoutMs);
    child.once("error", () => { running.reason ??= "error"; });
    child.stdin!.on("error", () => {});
    child.stdin!.end(fromArgs ? undefined : prompt);
    this.onChange(task.agentId, true);

    // Publish the task ID before forwarding output from short-lived processes.
    child.stdout!.pause();
    child.stderr!.pause();
    let finished = false;
    child.once("close", code => {
      finished = true;
      clearTimeout(timer);
      this.running.delete(task.id);
      this.finish(task, running.reason ?? (code === 0 ? "done" : "error"), code);
      complete();
    });
    this.output(child.stdout!, task, "stdout");
    this.output(child.stderr!, task, "stderr");
    setImmediate(() => {
      if (!finished) this.emit("task.status", { taskId: task.id, status: "running", exitCode: null });
      child.stdout!.resume();
      child.stderr!.resume();
    });
    return { taskId: task.id };
  }

  async cancel(taskId: string): Promise<{ ok: boolean }> {
    const running = this.running.get(taskId);
    if (running) await this.stop(running, "cancelled");
    else if (!this.tasks.some(task => task.id === taskId && task.hostId === this.hostId)) throw new HostError("not-found", "Task not found");
    return { ok: true };
  }

  publishFinished(): void {
    for (const task of this.tasks) {
      if (task.hostId === this.hostId && task.status !== "running") this.publishStatus(task);
    }
  }

  updateWorkspaces(workspaces: string[]): void {
    this.workspaces.splice(0, this.workspaces.length, ...workspaces);
  }

  async shutdown(): Promise<void> {
    this.closing = true;
    await this.stopAgent();
  }

  async stopAgent(agentId?: string): Promise<void> {
    await Promise.all([...this.running.values()]
      .filter(run => !agentId || run.task.agentId === agentId).map(run => this.stop(run, "cancelled")));
  }

  private async stop(run: RunningTask, reason: "cancelled" | "error"): Promise<void> {
    if (!run.stopping) {
      run.reason = reason;
      run.stopping = stopChild(run.child);
    }
    await Promise.all([run.stopping, run.result]);
  }

  private output(stream: NodeJS.ReadableStream, task: TaskInfo, name: "stdout" | "stderr"): void {
    stream.on("data", (chunk: Buffer) => {
      task.bytes = (task.bytes ?? 0) + chunk.length;
      this.emit("task.output", { taskId: task.id, stream: name, data: chunk.toString("base64") });
    });
  }

  private finish(task: TaskInfo, status: TaskInfo["status"], exitCode: number | null): void {
    Object.assign(task, { status, exitCode, finishedAt: nowIso() });
    this.persist();
    this.publishStatus(task);
    const stillRunning = [...this.running.values()].some(run => run.task.agentId === task.agentId);
    this.onChange(task.agentId, stillRunning, status === "error");
  }

  private publishStatus(task: TaskInfo): void {
    this.emit("task.status", { taskId: task.id, status: task.status, exitCode: task.exitCode });
  }

  private persist(): void {
    try {
      writeJson(this.path, this.tasks);
    } catch {
      this.onSaveError();
    }
  }
}
