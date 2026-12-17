import type { ClientEvent, TaskInfo } from "../shared.ts";
import { tailText, taskStatusLabel } from "../utils.ts";
import {
  agentById, api, esc, execAgentsOf, fmtDateTime, friendlyError, hooks, S, showToast, type TaskHistoryEntry,
} from "./state.ts";
import { renderTokenEstimate } from "./tokens.ts";

function historyStorageKey(): string {
  return `agentdeck-desktop-tasks:${S.auth?.origin || "local"}:${S.auth?.user?.id || "anon"}`;
}

export function loadTaskHistory(): void {
  try {
    const raw = localStorage.getItem(historyStorageKey());
    const parsed = raw ? JSON.parse(raw) as unknown : [];
    if (Array.isArray(parsed)) {
      S.taskHistory = parsed.filter((entry): entry is TaskHistoryEntry => Boolean(entry) && typeof entry === "object"
        && typeof (entry as TaskHistoryEntry).id === "string"
        && typeof (entry as TaskHistoryEntry).hostId === "string"
        && typeof (entry as TaskHistoryEntry).agentId === "string");
    } else {
      S.taskHistory = [];
    }
  } catch {
    S.taskHistory = [];
  }
}

function saveTaskHistory(): void {
  try {
    localStorage.setItem(historyStorageKey(), JSON.stringify(S.taskHistory.slice(0, 50)));
  } catch {
    // Task history is a convenience feature; ignore storage errors.
  }
}

function rememberTask(task: TaskInfo, prompt: string, cwd?: string): void {
  const existing = S.taskHistory.find(entry => entry.id === task.id);
  if (existing) {
    existing.status = task.status;
  } else {
    S.taskHistory.unshift({
      id: task.id, hostId: task.hostId, agentId: task.agentId,
      prompt: prompt.slice(0, 2000), ...(cwd ? { cwd } : {}),
      status: task.status, startedAt: task.startedAt,
    });
    S.taskHistory = S.taskHistory.slice(0, 50);
  }
  saveTaskHistory();
}

function updateHistoryStatus(taskId: string, status: string): void {
  const entry = S.taskHistory.find(item => item.id === taskId);
  if (entry) {
    entry.status = status;
    saveTaskHistory();
  }
}

export function ensureTaskSelection(): void {
  let host = S.hosts.find(item => item.id === S.taskHostId);
  if (!host) {
    host = S.hosts.find(item => item.online && execAgentsOf(item).length) || S.hosts.find(item => execAgentsOf(item).length);
    S.taskHostId = host?.id || S.hosts[0]?.id || "";
    S.taskAgentId = execAgentsOf(host)[0]?.id || "";
  } else if (!execAgentsOf(host).some(agent => agent.id === S.taskAgentId)) {
    S.taskAgentId = execAgentsOf(host)[0]?.id || "";
  }
}

export async function refreshTaskCwdOptions(hostId: string): Promise<void> {
  if (!hostId) {
    S.taskCwdOptions = [];
    return;
  }
  const host = S.hosts.find(item => item.id === hostId);
  const localOptions = Array.from(new Set(host?.agents.flatMap(agent => agent.allowedWorkspaces || []) || []));
  try {
    const remote = await api.getWorkspaces(hostId);
    if (S.taskHostId === hostId) {
      S.taskCwdOptions = Array.from(new Set([...remote, ...localOptions]));
      hooks.render();
    }
  } catch {
    if (S.taskHostId === hostId) S.taskCwdOptions = localOptions;
  }
}

export function openTasksView(hostId?: string, agentId?: string): void {
  S.view = "tasks";
  if (hostId) {
    S.taskHostId = hostId;
    const host = S.hosts.find(item => item.id === hostId);
    if (agentId) S.taskAgentId = agentId;
    if (!execAgentsOf(host).some(agent => agent.id === S.taskAgentId)) {
      S.taskAgentId = execAgentsOf(host)[0]?.id || "";
    }
    S.taskCwd = "";
    void refreshTaskCwdOptions(hostId);
  } else {
    ensureTaskSelection();
  }
  hooks.render();
}

export function selectTaskHost(hostId: string): void {
  S.taskHostId = hostId;
  const host = S.hosts.find(item => item.id === hostId);
  S.taskAgentId = execAgentsOf(host)[0]?.id || "";
  S.taskCwd = "";
  void refreshTaskCwdOptions(hostId);
  hooks.render();
}

export function selectTaskAgent(agentId: string): void {
  S.taskAgentId = agentId;
  hooks.render();
}

function resetDecoders(): void {
  S.taskDecoders = { stdout: new TextDecoder("utf-8"), stderr: new TextDecoder("utf-8") };
}

function flushDecoders(): void {
  for (const key of ["stdout", "stderr"] as const) {
    try {
      const rest = S.taskDecoders[key].decode(undefined, { stream: false });
      if (rest) S.taskLog = tailText(S.taskLog + rest, 400_000);
    } catch {
      // ignore decoder errors
    }
  }
}

function applyTaskStatus(taskId: string, status: string, exitCode?: number | null): void {
  if (!S.task || S.task.id !== taskId) return;
  S.task = {
    ...S.task,
    status: status || S.task.status,
    ...(typeof exitCode === "number" || exitCode === null ? { exitCode } : {}),
  };
  if (status === "done" || status === "error" || status === "cancelled") {
    flushDecoders();
    S.taskStreaming = false;
  }
  updateHistoryStatus(taskId, status);
}

export async function startTask(): Promise<void> {
  if (S.taskCreating) return;
  const prompt = S.taskPrompt.trim();
  if (!S.taskHostId || !S.taskAgentId) {
    S.taskError = "Выберите компьютер и агента";
    hooks.render();
    return;
  }
  if (!prompt) {
    S.taskError = "Введите задачу для агента";
    hooks.render();
    return;
  }
  S.taskCreating = true;
  S.taskError = "";
  hooks.render();
  try {
    const created = await api.createTask(S.taskHostId, S.taskAgentId, prompt, S.taskCwd.trim() || undefined);
    S.task = created;
    S.taskLog = "";
    S.taskConnectionError = "";
    S.taskError = "";
    S.taskStreaming = true;
    resetDecoders();
    rememberTask(created, prompt, S.taskCwd.trim() || undefined);
    S.taskPrompt = "";
    hooks.render();
    await api.startTaskStream(created.id);
  } catch (error) {
    S.taskError = friendlyError(error);
  } finally {
    S.taskCreating = false;
    hooks.render();
  }
}

export function onTaskFrame(event: Extract<ClientEvent, { type: "task-frame" }>): void {
  if (!S.task || event.taskId !== S.task.id) return;
  const frame = event.frame && typeof event.frame === "object" ? event.frame as Record<string, unknown> : {};
  if (frame.type === "output" && typeof frame.data === "string") {
    const stream = frame.stream === "stderr" ? "stderr" : "stdout";
    try {
      const binary = atob(frame.data);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      const text = S.taskDecoders[stream].decode(bytes, { stream: true });
      if (text) {
        S.taskLog = tailText(S.taskLog + text, 400_000);
        hooks.scheduleRender(40);
      }
    } catch {
      // Ignore malformed output chunks.
    }
  } else if (frame.type === "status" && typeof frame.status === "string") {
    const exitCode = typeof frame.exitCode === "number" || frame.exitCode === null ? frame.exitCode : undefined;
    applyTaskStatus(event.taskId, frame.status, exitCode);
    hooks.scheduleRender(20);
  }
}

export function onTaskStream(event: Extract<ClientEvent, { type: "task-stream" }>): void {
  if (!S.task || event.taskId !== S.task.id) return;
  if (event.state === "open") {
    S.taskStreaming = true;
    S.taskConnectionError = "";
    hooks.scheduleRender(20);
  } else if (event.state === "closed") {
    S.taskStreaming = false;
    hooks.scheduleRender(20);
    if (S.task && S.task.status === "running") void refreshTaskFromServer(S.task.id);
  } else if (event.state === "error") {
    S.taskConnectionError = event.error || "Ошибка потока вывода";
    hooks.scheduleRender(20);
  }
}

async function refreshTaskFromServer(taskId: string): Promise<void> {
  try {
    const task = await api.getTask(taskId);
    if (!S.task || S.task.id !== taskId) return;
    S.task = task;
    updateHistoryStatus(taskId, task.status);
    if (task.status !== "running") {
      flushDecoders();
      S.taskStreaming = false;
    }
    hooks.render();
  } catch {
    // The stream reconnect loop will retry automatically.
  }
}

export async function refreshCurrentTask(): Promise<void> {
  if (!S.task) return;
  try {
    const fresh = await api.getTask(S.task.id);
    S.task = fresh;
    if (fresh.status !== "running") {
      flushDecoders();
      S.taskStreaming = false;
    }
    hooks.render();
  } catch (error) {
    showToast(friendlyError(error), true);
  }
}

export async function cancelCurrentTask(): Promise<void> {
  if (!S.task || S.task.status !== "running") return;
  try {
    await api.cancelTask(S.task.id);
    showToast("Задача отменяется");
  } catch (error) {
    showToast(friendlyError(error), true);
  }
}

export async function openTaskHistory(taskId: string): Promise<void> {
  const entry = S.taskHistory.find(item => item.id === taskId);
  if (!entry) return;
  S.taskHostId = entry.hostId;
  S.taskAgentId = entry.agentId;
  S.task = {
    id: entry.id, hostId: entry.hostId, agentId: entry.agentId,
    status: entry.status || "running", startedAt: entry.startedAt, exitCode: null,
  };
  S.taskLog = "";
  S.taskError = "";
  S.taskConnectionError = "";
  S.taskStreaming = false;
  resetDecoders();
  hooks.render();
  try {
    const fresh = await api.getTask(entry.id);
    if (S.task?.id === entry.id) S.task = fresh;
    if (fresh.status === "running") S.taskStreaming = true;
    hooks.render();
    await api.startTaskStream(entry.id);
  } catch (error) {
    if (S.task?.id === entry.id) S.taskError = friendlyError(error);
    hooks.render();
  }
}

function statusPill(status: string): string {
  const cls = status === "running" ? "warn" : status === "done" ? "ok" : status === "error" ? "err" : "";
  return `<span class="pill ${cls}">${esc(taskStatusLabel(status))}</span>`;
}

export function renderTasksView(): string {
  if (!S.hosts.length) {
    return '<div class="empty"><b>Нет компьютеров</b>Добавьте компьютер, чтобы запускать задачи.<div style="margin-top:14px"><button class="btn small primary" type="button" data-action="open-pairing">+ Добавить компьютер</button></div></div>';
  }
  const hostOptions = S.hosts.map(host => (
    `<option value="${esc(host.id)}" ${host.id === S.taskHostId ? "selected" : ""}>${esc(host.name)}${host.online ? "" : " (не в сети)"}</option>`
  )).join("");
  const host = S.hosts.find(item => item.id === S.taskHostId);
  const agents = execAgentsOf(host);
  const agentOptions = agents.map(agent => (
    `<option value="${esc(agent.id)}" ${agent.id === S.taskAgentId ? "selected" : ""}>${esc(agent.name)}${agent.status === "running" ? " · работает" : ""}</option>`
  )).join("");
  const cwdOptions = S.taskCwdOptions.map(path => `<option value="${esc(path)}"></option>`).join("");
  const current = S.task;
  const history = S.taskHistory.length
    ? S.taskHistory.map(entry => {
        const hostName = S.hosts.find(item => item.id === entry.hostId)?.name || entry.hostId;
        const agentName = agentById(S.hosts.find(item => item.id === entry.hostId), entry.agentId)?.name || entry.agentId;
        return `<div class="task-item" data-action="task-open-history" data-id="${esc(entry.id)}">
          <b>${esc(entry.prompt || "Задача")}</b>
          <small>${esc(hostName)} · ${esc(agentName)} · ${esc(taskStatusLabel(entry.status))} · ${esc(fmtDateTime(entry.startedAt))}</small>
        </div>`;
      }).join("")
    : '<div class="muted small">История задач появится после первого запуска.</div>';

  return `
    <div class="card">
      <div class="card-head">
        <div>
          <h2>Запуск задачи</h2>
          <p>CLI-агент выполнит задачу на выбранном компьютере, а вывод будет транслироваться сюда.</p>
        </div>
      </div>
      <div class="row" style="margin-bottom:12px">
        <select data-change="task-host" style="max-width:280px">${hostOptions}</select>
        <select data-change="task-agent" style="max-width:240px" ${agents.length ? "" : "disabled"}>${agentOptions || '<option value="">Нет CLI-агентов</option>'}</select>
      </div>
      <label class="field">
        <span>Рабочая папка (необязательно)</span>
        <input id="task-cwd" type="text" list="task-cwd-list" placeholder="Путь на удалённом компьютере" value="${esc(S.taskCwd)}" spellcheck="false">
        <datalist id="task-cwd-list">${cwdOptions}</datalist>
      </label>
      <label class="field">
        <span>Задача</span>
        <textarea id="task-prompt" rows="4" placeholder="Что должен сделать агент?">${esc(S.taskPrompt)}</textarea>
      </label>
      <div id="task-token-estimate">${renderTokenEstimate(S.taskPrompt, S.hosts, S.quota)}</div>
      ${S.taskError ? `<div class="error-box">${esc(S.taskError)}</div>` : ""}
      <div class="row">
        <button class="btn primary" type="button" data-action="task-start" ${S.taskCreating || !agents.length ? "disabled" : ""}>
          ${S.taskCreating ? '<span class="spin"></span>' : ""} Запустить задачу
        </button>
        ${!agents.length ? '<span class="muted small">На этом компьютере нет CLI-агентов (Codex, Claude Code, Gemini, OpenCode).</span>' : ""}
      </div>
    </div>

    <div class="task-layout" style="margin-top:14px">
      <div class="card" style="margin:0">
        <div class="card-head">
          <div>
            <h2>Выполнение ${current ? statusPill(current.status) : ""}</h2>
            <p>${current ? `ID: <span class="mono">${esc(current.id)}</span>${current.exitCode !== undefined && current.exitCode !== null ? ` · код выхода: ${esc(current.exitCode)}` : ""}` : "Задача ещё не выбрана."}</p>
          </div>
          <div class="row">
            ${current && current.status === "running" ? '<button class="btn small danger" type="button" data-action="task-cancel">Отменить</button>' : ""}
            ${current ? '<button class="btn small" type="button" data-action="task-refresh">Обновить</button>' : ""}
          </div>
        </div>
        ${S.taskConnectionError ? `<div class="error-box">${esc(S.taskConnectionError)} · переподключение…</div>` : ""}
        ${S.taskError ? `<div class="error-box">${esc(S.taskError)}</div>` : ""}
        <pre class="task-log" id="task-log">${esc(S.taskLog || (current ? "Вывод появится здесь…" : "Запустите задачу, чтобы увидеть вывод."))}</pre>
      </div>
      <div class="card" style="margin:0">
        <div class="card-head">
          <div>
            <h2>История задач</h2>
            <p>Последние запуски на этом аккаунте.</p>
          </div>
        </div>
        <div class="task-history">${history}</div>
      </div>
    </div>`;
}

/** Re-render the token-estimate panel in place as the prompt changes. */
export function updateTaskEstimate(): void {
  const el = document.getElementById("task-token-estimate");
  if (!el) return;
  el.innerHTML = renderTokenEstimate(S.taskPrompt, S.hosts, S.quota);
}
