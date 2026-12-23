import type { AgentDraft, HostSummary } from "../shared.ts";
import { agentKindLabel, hostOsLabel } from "../utils.ts";
import {
  agentById, api, chatAgentsOf, esc, execAgentsOf, fmtDateTime, friendlyError, hooks, S, showToast,
} from "./state.ts";

function statusPill(status: string): string {
  const cls = status === "running" ? "ok" : status === "error" ? "err" : status === "starting" ? "warn" : "";
  const label = status === "running" ? "работает" : status === "error" ? "ошибка" : status === "starting" ? "запуск" : "остановлен";
  return `<span class="pill ${cls}">${label}</span>`;
}

function agentRow(host: HostSummary, agent: HostSummary["agents"][number]): string {
  const caps = agent.capabilities ?? {};
  const chips: string[] = [];
  if (caps.acp) chips.push("ACP");
  if (caps.chat) chips.push("Чат");
  if (caps.webUi) chips.push("Web UI");
  if (caps.exec) chips.push("Задачи");
  if (caps.remoteControl) chips.push("Remote");
  return `
    <div class="agent-row">
      <div class="agent-icon">${esc((agent.name || "A").trim().charAt(0).toUpperCase())}</div>
      <div class="agent-main">
        <div class="agent-name">${esc(agent.name)} <span class="pill">${esc(agentKindLabel(agent.kind))}</span> ${statusPill(agent.status)}</div>
        <div class="agent-sub">${esc(agent.version ? `v${agent.version}` : "версия не определена")}${agent.lastError ? ` · ${esc(agent.lastError)}` : ""}${chips.length ? ` · ${esc(chips.join(" · "))}` : ""}</div>
      </div>
      <div class="agent-actions">
        ${caps.chat ? `<button class="btn tiny primary" type="button" data-action="agent-chat" data-host="${esc(host.id)}" data-agent="${esc(agent.id)}">Чат</button>` : ""}
        ${caps.exec ? `<button class="btn tiny" type="button" data-action="agent-tasks" data-host="${esc(host.id)}" data-agent="${esc(agent.id)}">Задачи</button>` : ""}
        ${caps.webUi ? `<button class="btn tiny" type="button" data-action="agent-webui" data-host="${esc(host.id)}" data-agent="${esc(agent.id)}">Web UI</button>` : ""}
        <button class="btn tiny" type="button" data-action="agent-control" data-host="${esc(host.id)}" data-agent="${esc(agent.id)}" data-cmd="${agent.status === "running" ? "stop" : "start"}" ${!host.online ? "disabled" : ""}>${agent.status === "running" ? "Стоп" : "Старт"}</button>
        ${!agent.builtin ? `<button class="btn tiny danger" type="button" data-action="agent-delete-open" data-host="${esc(host.id)}" data-agent="${esc(agent.id)}" data-name="${esc(agent.name)}" title="Удалить агента">×</button>` : ""}
      </div>
    </div>`;
}

function hostCard(host: HostSummary): string {
  const os = hostOsLabel(host.platform);
  const agents = host.agents?.length
    ? host.agents.map(agent => agentRow(host, agent)).join("")
    : '<div class="muted small" style="padding:6px 2px">Агенты не найдены. Установите харнесы на компьютере и нажмите «Пересканить».</div>';
  return `
    <div class="host-card ${host.online ? "" : "offline"}">
      <div class="host-head">
        <div class="host-icon">
          <svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/></svg>
        </div>
        <div class="grow">
          <div class="row" style="gap:7px">
            <div class="host-title">${esc(host.name)}</div>
            <span class="pill ${host.online ? "ok" : ""}"><span class="dot ${host.online ? "ok" : "err"}"></span>${host.online ? "В сети" : "Не в сети"}</span>
          </div>
          <div class="host-meta">${esc(os)} · ${esc(host.platform)} · v${esc(host.version)}${host.lastSeen ? ` · ${esc(fmtDateTime(host.lastSeen))}` : ""}</div>
          <div class="host-meta mono">${esc(host.id)}</div>
        </div>
        <button class="btn tiny" type="button" data-action="host-rescan" data-host="${esc(host.id)}" ${!host.online ? "disabled" : ""}>Пересканить</button>
      </div>
      <div class="agent-list">${agents}</div>
      <div class="host-actions">
        <button class="btn small" type="button" data-action="workspaces-open" data-host="${esc(host.id)}" ${!host.online ? "disabled" : ""}>Папки</button>
        <button class="btn small" type="button" data-action="ports-modal-open" data-host="${esc(host.id)}" ${!host.online ? "disabled" : ""}>Порты</button>
        <button class="btn small" type="button" data-action="logs-open" data-host="${esc(host.id)}" ${!host.online ? "disabled" : ""}>Логи</button>
        <button class="btn small" type="button" data-action="rename-host-open" data-host="${esc(host.id)}">Имя</button>
        <button class="btn small" type="button" data-action="add-agent-open" data-host="${esc(host.id)}" ${!host.online ? "disabled" : ""}>+ Свой агент</button>
        <button class="btn small danger" type="button" data-action="delete-host-open" data-host="${esc(host.id)}">Удалить</button>
      </div>
    </div>`;
}

export function renderHostsView(): string {
  if (S.hostsLoading && !S.hosts.length) return '<div class="empty">Загружаем компьютеры…</div>';
  const error = S.hostsError ? `<div class="error-box">${esc(S.hostsError)}</div>` : "";
  if (!S.hosts.length && !S.hostsLoading) {
    return `${error}<div class="empty"><b>Подключённых компьютеров пока нет</b>Нажмите «Добавить компьютер», чтобы получить код привязки и установить AgentDeck Host на нужный компьютер.<div style="margin-top:14px"><button class="btn small primary" type="button" data-action="open-pairing">+ Добавить компьютер</button></div></div>`;
  }
  const online = S.hosts.filter(host => host.online).length;
  return `
    ${error}
    <div class="row between" style="margin-bottom:12px">
      <div class="muted small">${S.hosts.length} компьютеров · ${online} в сети · агенты запускаются на самих компьютерах</div>
      <div class="row">
        <button class="btn small" type="button" data-action="refresh-hosts" ${S.hostsLoading ? "disabled" : ""}>Обновить</button>
        <button class="btn small primary" type="button" data-action="open-pairing">+ Добавить компьютер</button>
      </div>
    </div>
    <div class="hosts-grid">${S.hosts.map(hostCard).join("")}</div>`;
}

export async function loadHosts(showSpinner = false): Promise<void> {
  if (showSpinner) {
    S.hostsLoading = true;
    hooks.render();
  }
  try {
    S.hosts = await api.listHosts();
    S.hostsError = "";
    ensureSelections();
  } catch (error) {
    S.hostsError = friendlyError(error);
  } finally {
    S.hostsLoading = false;
    hooks.render();
  }
}

export function ensureSelections(): void {
  let host = S.hosts.find(item => item.id === S.chatHostId);
  if (!host) {
    host = S.hosts.find(item => item.online && chatAgentsOf(item).length) || S.hosts.find(item => chatAgentsOf(item).length);
    if (host) {
      S.chatHostId = host.id;
      S.chatAgentId = chatAgentsOf(host)[0]?.id || "";
    } else if (!S.chatHostId && S.hosts[0]) {
      S.chatHostId = S.hosts[0].id;
      S.chatAgentId = "";
    }
  } else if (!chatAgentsOf(host).some(agent => agent.id === S.chatAgentId)) {
    S.chatAgentId = chatAgentsOf(host)[0]?.id || "";
  }

  let taskHost = S.hosts.find(item => item.id === S.taskHostId);
  if (!taskHost) {
    taskHost = S.hosts.find(item => item.online && execAgentsOf(item).length) || S.hosts.find(item => execAgentsOf(item).length);
    if (taskHost) {
      S.taskHostId = taskHost.id;
      S.taskAgentId = execAgentsOf(taskHost)[0]?.id || "";
    } else if (!S.taskHostId && S.hosts[0]) {
      S.taskHostId = S.hosts[0].id;
      S.taskAgentId = "";
    }
  } else if (!execAgentsOf(taskHost).some(agent => agent.id === S.taskAgentId)) {
    S.taskAgentId = execAgentsOf(taskHost)[0]?.id || "";
  }
}

export async function rescanHost(hostId: string): Promise<void> {
  try {
    await api.rescanAgents(hostId);
    showToast("Агенты пересканированы");
    await loadHosts(true);
  } catch (error) {
    showToast(friendlyError(error), true);
  }
}

export async function controlAgent(hostId: string, agentId: string, action: "start" | "stop"): Promise<void> {
  try {
    await api.agentControl(hostId, agentId, action);
    showToast(action === "start" ? "Команда запуска отправлена" : "Команда остановки отправлена");
    await loadHosts(true);
  } catch (error) {
    showToast(friendlyError(error), true);
  }
}

export async function openWebUi(hostId: string, agentId: string): Promise<void> {
  try {
    await api.openWebUi(hostId, agentId);
  } catch (error) {
    showToast(friendlyError(error), true);
  }
}

export async function openPairingModal(): Promise<void> {
  try {
    const info = await api.createPairingCode();
    S.pairingModal = { ...info, tab: "app" };
    hooks.renderModal();
  } catch (error) {
    showToast(friendlyError(error), true);
  }
}

export function openWorkspacesModal(hostId: string): void {
  const host = S.hosts.find(item => item.id === hostId);
  S.workspacesModal = {
    hostId,
    hostName: host?.name || hostId,
    list: [],
    browse: null,
    loading: true,
    busy: false,
    error: "",
    manual: "",
  };
  hooks.renderModal();
  void refreshWorkspacesModal();
}

export async function refreshWorkspacesModal(): Promise<void> {
  const modal = S.workspacesModal;
  if (!modal) return;
  modal.loading = true;
  modal.error = "";
  hooks.renderModal();
  try {
    const [list, browse] = await Promise.all([
      api.getWorkspaces(modal.hostId),
      modal.browse ? api.browseWorkspaces(modal.hostId, modal.browse.path) : api.browseWorkspaces(modal.hostId),
    ]);
    if (S.workspacesModal !== modal) return;
    modal.list = list;
    modal.browse = browse;
    modal.loading = false;
  } catch (error) {
    if (S.workspacesModal === modal) {
      modal.loading = false;
      modal.error = friendlyError(error);
    }
  }
  hooks.renderModal();
}

export async function browseWorkspacesModal(path?: string): Promise<void> {
  const modal = S.workspacesModal;
  if (!modal) return;
  modal.error = "";
  modal.loading = true;
  hooks.renderModal();
  try {
    const browse = await api.browseWorkspaces(modal.hostId, path);
    if (S.workspacesModal !== modal) return;
    modal.browse = browse;
    modal.loading = false;
  } catch (error) {
    if (S.workspacesModal === modal) {
      modal.loading = false;
      modal.error = friendlyError(error);
    }
  }
  hooks.renderModal();
}

async function saveWorkspacesList(next: string[]): Promise<boolean> {
  const modal = S.workspacesModal;
  if (!modal) return false;
  modal.busy = true;
  modal.error = "";
  hooks.renderModal();
  try {
    const saved = await api.updateWorkspaces(modal.hostId, next);
    if (S.workspacesModal !== modal) return true;
    modal.list = saved;
    modal.busy = false;
    modal.error = "";
    hooks.renderModal();
    return true;
  } catch (error) {
    if (S.workspacesModal === modal) {
      modal.busy = false;
      modal.error = friendlyError(error);
    }
    hooks.renderModal();
    return false;
  }
}

export async function workspacesModalRemove(path: string): Promise<void> {
  const modal = S.workspacesModal;
  if (!modal) return;
  if (modal.list.length <= 1) {
    showToast("Должна остаться хотя бы одна разрешённая папка", true);
    return;
  }
  if (await saveWorkspacesList(modal.list.filter(item => item !== path))) {
    showToast("Папка удалена");
  }
}

export async function workspacesModalAdd(path: string): Promise<void> {
  const modal = S.workspacesModal;
  if (!modal) return;
  const trimmed = path.trim();
  if (!trimmed) {
    showToast("Укажите путь к папке", true);
    return;
  }
  if (modal.list.includes(trimmed)) {
    showToast("Эта папка уже разрешена", true);
    return;
  }
  if (await saveWorkspacesList([...modal.list, trimmed])) {
    modal.manual = "";
    showToast("Папка добавлена");
    hooks.renderModal();
  }
}

export function openLogsModal(hostId: string): void {
  const host = S.hosts.find(item => item.id === hostId);
  S.logsModal = { hostId, hostName: host?.name || hostId, data: null, loading: true, error: "" };
  hooks.renderModal();
  void refreshLogsModal();
}

export async function refreshLogsModal(): Promise<void> {
  const modal = S.logsModal;
  if (!modal) return;
  modal.loading = true;
  modal.error = "";
  hooks.renderModal();
  try {
    const data = await api.getHostLogs(modal.hostId, 400);
    if (S.logsModal !== modal) return;
    modal.data = data;
    modal.loading = false;
  } catch (error) {
    if (S.logsModal === modal) {
      modal.loading = false;
      modal.error = friendlyError(error);
    }
  }
  hooks.renderModal();
}

export function openRenameModal(hostId: string): void {
  const host = S.hosts.find(item => item.id === hostId);
  if (!host) return;
  S.renameModal = { hostId, name: host.name, busy: false, error: "" };
  hooks.renderModal();
}

export async function saveRenameModal(): Promise<void> {
  const modal = S.renameModal;
  if (!modal || modal.busy) return;
  modal.busy = true;
  modal.error = "";
  hooks.renderModal();
  try {
    await api.renameHost(modal.hostId, modal.name);
    S.renameModal = null;
    hooks.renderModal();
    showToast("Имя компьютера обновлено");
    await loadHosts(true);
  } catch (error) {
    if (S.renameModal === modal) {
      modal.busy = false;
      modal.error = friendlyError(error);
    }
    hooks.renderModal();
  }
}

export function openDeleteModal(hostId: string): void {
  const host = S.hosts.find(item => item.id === hostId);
  if (!host) return;
  S.deleteModal = { hostId, name: host.name, busy: false, error: "" };
  hooks.renderModal();
}

export async function confirmDeleteHost(): Promise<void> {
  const modal = S.deleteModal;
  if (!modal || modal.busy) return;
  modal.busy = true;
  modal.error = "";
  hooks.renderModal();
  try {
    await api.deleteHost(modal.hostId);
    S.deleteModal = null;
    hooks.renderModal();
    if (S.chatHostId === modal.hostId) {
      S.chatHostId = "";
      S.chatAgentId = "";
    }
    if (S.taskHostId === modal.hostId) {
      S.taskHostId = "";
      S.taskAgentId = "";
    }
    showToast("Компьютер удалён");
    await loadHosts(true);
  } catch (error) {
    if (S.deleteModal === modal) {
      modal.busy = false;
      modal.error = friendlyError(error);
    }
    hooks.renderModal();
  }
}

export function openAddAgentModal(hostId: string): void {
  const host = S.hosts.find(item => item.id === hostId);
  if (!host) return;
  S.addAgentModal = {
    hostId, hostName: host.name, name: "", kind: "exec", command: "", args: "", cwd: "", busy: false, error: "",
  };
  hooks.renderModal();
}

export async function saveAgentModal(): Promise<void> {
  const modal = S.addAgentModal;
  if (!modal || modal.busy) return;
  modal.error = "";
  if (!modal.name.trim() || !modal.command.trim()) {
    modal.error = "Укажите название и команду запуска";
    hooks.renderModal();
    return;
  }
  modal.busy = true;
  hooks.renderModal();
  try {
    const args = modal.args.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    const draft: AgentDraft = {
      name: modal.name.trim(),
      kind: modal.kind,
      command: modal.command.trim(),
      ...(args.length ? { args } : {}),
      ...(modal.cwd.trim() ? { cwd: modal.cwd.trim() } : {}),
    };
    await api.addAgent(modal.hostId, draft);
    S.addAgentModal = null;
    hooks.renderModal();
    showToast("Агент добавлен");
    await loadHosts(true);
  } catch (error) {
    if (S.addAgentModal === modal) {
      modal.busy = false;
      modal.error = friendlyError(error);
    }
    hooks.renderModal();
  }
}

export function openDeleteAgentModal(hostId: string, agentId: string, name: string): void {
  S.deleteAgentModal = { hostId, agentId, name, busy: false, error: "" };
  hooks.renderModal();
}

export async function confirmDeleteAgent(): Promise<void> {
  const modal = S.deleteAgentModal;
  if (!modal || modal.busy) return;
  modal.busy = true;
  modal.error = "";
  hooks.renderModal();
  try {
    await api.removeAgent(modal.hostId, modal.agentId);
    S.deleteAgentModal = null;
    hooks.renderModal();
    showToast("Агент удалён");
    await loadHosts(true);
  } catch (error) {
    if (S.deleteAgentModal === modal) {
      modal.busy = false;
      modal.error = friendlyError(error);
    }
    hooks.renderModal();
  }
}

export async function copyPairingText(text: string): Promise<void> {
  try {
    await api.copyText(text);
    showToast("Скопировано");
  } catch (error) {
    showToast(friendlyError(error), true);
  }
}

export function selectedAgentName(hostId: string, agentId: string): string {
  return agentById(S.hosts.find(host => host.id === hostId), agentId)?.name || agentId;
}
