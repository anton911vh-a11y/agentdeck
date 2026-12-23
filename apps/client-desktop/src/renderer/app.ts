import type { ClientEvent } from "../shared.ts";
import * as Auth from "./auth.ts";
import * as Chat from "./chat.ts";
import { projectBaseName, projectMonogram, quotaBadgeHtml, renderChatView, updateChatTokenEstimate } from "./chat-view.ts";
import * as Devtools from "./devtools.ts";
import * as Hosts from "./hosts.ts";
import { closeModal, renderModal } from "./modals.ts";
import * as Rooms from "./rooms.ts";
import { renderSettingsView } from "./settings.ts";
import { api, currentHost, esc, friendlyError, hooks, originLabel, S, showToast, type View } from "./state.ts";
import * as Tasks from "./tasks.ts";

const VIEW_META: Record<View, [string, string]> = {
  hosts: ["Компьютеры", "Управляйте агентами на удалённых компьютерах через Relay"],
  chat: ["Чаты", "Диалоги с DeepSeek Harness, Codex, Claude Code и Antigravity"],
  tasks: ["Задачи", "Запуск CLI-агентов и потоковый вывод с удалённых компьютеров"],
  rooms: ["Комнаты", "Коллаборативное единое пространство: приглашайте пользователей и работайте над одним проектом"],
  settings: ["Настройки", "Аккаунт, подключённые серверы и информация о приложении"],
};

let renderTimer: number | undefined;

function scheduleRender(delay = 30): void {
  if (renderTimer) return;
  renderTimer = window.setTimeout(() => {
    renderTimer = undefined;
    render();
  }, delay);
}

function render(): void {
  const app = document.getElementById("app");
  if (!app) return;
  if (!S.auth) {
    app.innerHTML = '<div class="auth-wrap"><div class="muted">Загрузка AgentDeck Desktop…</div></div>';
    return;
  }
  if (!S.auth.authenticated) {
    app.innerHTML = Auth.renderAuth();
    return;
  }

  const active = document.activeElement as HTMLInputElement | HTMLTextAreaElement | null;
  const activeId = active?.id || "";
  let selStart: number | null = null;
  let selEnd: number | null = null;
  if (active && typeof active.selectionStart === "number") {
    selStart = active.selectionStart;
    selEnd = active.selectionEnd;
  }
  const messagesEl = document.getElementById("chat-messages");
  const nearChatBottom = !messagesEl || messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 120;
  const scrollEl = document.getElementById("main-scroll");
  const scrollTop = scrollEl?.scrollTop ?? 0;

  const [title, subtitle] = VIEW_META[S.view];
  const onlineHosts = S.hosts.filter(host => host.online).length;
  const user = S.auth.user;
  const userInitial = ((user?.displayName || user?.email || "A").trim()[0] || "A").toUpperCase();
  const roomInvCount = S.roomInvitations.length;

  const navItems: Array<[View, string, string, string]> = [
    ["chat", "Чаты", '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a8 8 0 0 1-8 8H5l-2 2V12a8 8 0 0 1 8-8h2a8 8 0 0 1 8 8z"/></svg>', S.chats.length ? String(S.chats.length) : ""],
    ["hosts", "Компьютеры", '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/></svg>', S.hosts.length ? `${onlineHosts}/${S.hosts.length}` : ""],
    ["rooms", "Комнаты", '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="5" width="16" height="14" rx="2"/><path d="M4 10h16M10 15h4"/></svg>', roomInvCount ? `+${roomInvCount}` : (S.rooms.length ? String(S.rooms.length) : "")],
    ["tasks", "Задачи", '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 6h16M4 12h16M4 18h10"/></svg>', S.task?.status === "running" ? "●" : ""],
    ["settings", "Настройки", '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .34 1.87l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.7 1.7 0 0 0-1.87-.34 1.7 1.7 0 0 0-1.03 1.56V21a2 2 0 1 1-4 0v-.09a1.7 1.7 0 0 0-1.11-1.56 1.7 1.7 0 0 0-1.87.34l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.7 1.7 0 0 0 .34-1.87 1.7 1.7 0 0 0-1.56-1.03H3a2 2 0 1 1 0-4h.09a1.7 1.7 0 0 0 1.56-1.11 1.7 1.7 0 0 0-.34-1.87l-.08-.08a2 2 0 1 1 2.83-2.83l.06.06a1.7 1.7 0 0 0 1.87.34h.08A1.7 1.7 0 0 0 10 5.09V5a2 2 0 1 1 4 0v.09a1.7 1.7 0 0 0 1.03 1.56 1.7 1.7 0 0 0 1.87-.34l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.7 1.7 0 0 0-.34 1.87v.08c.24.62.83 1.03 1.5 1.03H21a2 2 0 1 1 0 4h-.09a1.7 1.7 0 0 0-1.51 1.03z"/></svg>', ""],
  ];

  let viewHtml = "";
  if (S.view === "hosts") viewHtml = Hosts.renderHostsView();
  else if (S.view === "chat") viewHtml = renderChatView();
  else if (S.view === "tasks") viewHtml = Tasks.renderTasksView();
  else if (S.view === "rooms") viewHtml = S.roomDetail ? Rooms.roomDetailHtml() : Rooms.renderRoomsView();
  else viewHtml = renderSettingsView();

  let breadcrumbsHtml = "";
  let topActionsHtml = "";

  if (S.view === "chat") {
    const host = currentHost();
    const agent = host?.agents.find(item => item.id === S.chatAgentId);
    const room = S.room;
    const acpDot = S.acpState === "open" ? "ok" : S.acpState === "connecting" ? "warn" : S.acpState === "error" ? "err" : "";
    const acpText = S.acpState === "open" ? (agent?.name || "ACP") : S.acpState === "connecting" ? "Подключение…" : S.acpState === "error" ? "Ошибка ACP" : "Не подключён";
    if (room) {
      const proj = projectBaseName(room.cwd) || host?.name || "workspace";
      breadcrumbsHtml = `
        <span class="proj-badge">${esc(projectMonogram(proj))}</span>
        <span class="crumb-muted" title="${esc(room.cwd || proj)}">${esc(proj)}</span>
        ${room.cwd ? `<button class="icon-btn sm" type="button" data-action="rename-project-open" data-path="${esc(room.cwd)}" data-title="" title="Переименовать проект">✎</button>` : ""}
        <span class="crumb-sep">/</span>
        <span class="crumb-current">${esc(room.title || "Новый диалог")}</span>
        <button class="icon-btn sm" type="button" data-action="rename-chat-open" data-id="${esc(room.sessionId)}" data-title="${esc(room.title || "")}" title="Переименовать чат">✎</button>`;
      topActionsHtml = `
        ${quotaBadgeHtml()}
        <span class="pill ${S.acpState === "open" ? "ok" : S.acpState === "error" ? "err" : ""}"><span class="dot ${acpDot}"></span>${esc(acpText)}</span>
        ${room.cwd ? `<button class="btn tiny" type="button" data-action="git-modal-open" title="Worktrees, скрытые чекпоинты, Turn Diff и PR">⑂ Git</button>` : ""}
        <button class="btn tiny" type="button" data-action="handoff-modal-open" title="Передать сжатый контекст другому агенту">⇄ Handoff</button>
        ${host ? `<button class="btn tiny" type="button" data-action="ports-modal-open" data-host="${esc(host.id)}" title="Локальные dev-порты">Порты</button>` : ""}
        <button class="btn tiny" type="button" data-action="guest-modal-open" data-thread="${esc(room.sessionId)}" data-label="${esc(room.title || "Чат")}" title="Поделиться на 24ч с премодерацией">Гость 24ч</button>
        ${agent?.capabilities?.webUi ? `<button class="btn tiny" type="button" data-action="agent-webui" data-host="${esc(host?.id || "")}" data-agent="${esc(S.chatAgentId)}">Web UI</button>` : ""}
        <button class="icon-btn" type="button" data-action="refresh-room" title="Обновить диалог" ${S.roomLoading ? "disabled" : ""}>
          <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/></svg>
        </button>
        <button class="icon-btn" type="button" data-action="back-list" title="Закрыть поток">×</button>`;
    } else {
      const hostLabel = host?.name || "Чаты";
      breadcrumbsHtml = `
        <span class="proj-badge">${esc(projectMonogram(agent?.name || hostLabel))}</span>
        <span class="crumb-muted">${esc(hostLabel)}</span>
        <span class="crumb-sep">/</span>
        <span class="crumb-current">${esc(agent?.name || "Выберите чат")}</span>`;
      topActionsHtml = `
        ${quotaBadgeHtml()}
        <span class="pill ${S.acpState === "open" ? "ok" : S.acpState === "error" ? "err" : ""}"><span class="dot ${acpDot}"></span>${esc(acpText)}</span>
        ${host ? `<button class="btn tiny" type="button" data-action="ports-modal-open" data-host="${esc(host.id)}" title="Локальные dev-порты">Порты</button>` : ""}`;
    }
  } else if (S.view === "rooms" && S.roomDetail?.room) {
    const r = S.roomDetail.room;
    breadcrumbsHtml = `
      <button class="btn tiny ghost" type="button" data-action="room-back">← Комнаты</button>
      <span class="crumb-sep">/</span>
      <span class="proj-badge">${esc(projectMonogram(r.name))}</span>
      <span class="crumb-current">${esc(r.name)}</span>
      <span class="crumb-sub mono">${esc(projectBaseName(r.projectPath) || r.projectPath)}</span>`;
    topActionsHtml = `
      ${r.ownerId === S.auth.user?.id ? `<button class="btn tiny" type="button" data-action="guest-modal-open" data-room="${esc(r.id)}" data-label="${esc(r.name)}" title="Гостевая ссылка 24ч с премодерацией">Гость 24ч</button>` : ""}
      <button class="btn tiny" type="button" data-action="room-space-refresh" data-room="${esc(r.id)}">↻ Обновить</button>
      ${Rooms.canManageRoom(r) ? `<button class="btn tiny" type="button" data-action="room-rename-open" data-room="${esc(r.id)}" data-name="${esc(r.name)}">Настройки</button>` : ""}`;
  } else {
    breadcrumbsHtml = `
      <span class="crumb-section">${esc(title)}</span>
      <span class="crumb-sep">·</span>
      <span class="crumb-sub">${esc(subtitle)}</span>`;
    topActionsHtml = `<span class="pill"><span class="dot ${onlineHosts ? "ok" : ""}"></span>${onlineHosts} из ${S.hosts.length} в сети</span>`;
  }

  app.innerHTML = `
    <div class="shell">
      <aside class="sidebar">
        <div class="brand">
          <span class="logo">
            <svg viewBox="0 0 32 32" width="15" height="15"><circle cx="16" cy="9.5" r="2.8" fill="#fff"/><circle cx="9" cy="21.5" r="2.8" fill="#fff"/><circle cx="23" cy="21.5" r="2.8" fill="#fff"/><path d="M15 11.6 10 19.4M17 11.6l5 7.8M11.6 21.5h8.8" stroke="#fff" stroke-width="2" stroke-linecap="round"/></svg>
          </span>
          <span>AgentDeck</span>
          <span class="ver">${esc(S.boot?.appVersion ? `v${S.boot.appVersion}` : "")}</span>
        </div>
        <nav class="nav">
          ${navItems.map(([id, label, icon, badge]) => `
            <button class="nav-item ${S.view === id ? "active" : ""}" type="button" data-action="nav" data-view="${id}">
              ${icon}
              <span>${label}</span>
              ${badge ? `<span class="nav-badge ${id === "rooms" && roomInvCount ? "accent" : ""}">${esc(badge)}</span>` : ""}
            </button>`).join("")}
        </nav>
        <div class="sidebar-foot">
          <div class="profile-mini" title="${esc(user?.email || "")} · ${esc(originLabel(S.auth.origin))}">
            <span class="profile-avatar">${esc(userInitial)}</span>
            <div class="profile-meta">
              <b>${esc(user?.displayName || user?.email || "Аккаунт")}</b>
              <small>${esc(originLabel(S.auth.origin))}${user?.role === "admin" ? " · админ" : ""}</small>
            </div>
          </div>
          <div class="sidebar-dock">
            <span class="sidebar-dock-status">
              <span class="dot ${onlineHosts ? "ok" : ""}"></span>
              <span>${onlineHosts ? `В сети · ${onlineHosts}` : "Нет хостов"}</span>
            </span>
            <span class="sidebar-dock-actions">
              <button class="icon-btn sm" type="button" data-action="open-pairing" title="Добавить компьютер">+</button>
              <button class="icon-btn sm" type="button" data-action="refresh-all" ${S.hostsLoading ? "disabled" : ""} title="Обновить данные">↻</button>
            </span>
          </div>
        </div>
      </aside>
      <div class="content">
        <header class="topbar">
          <div class="breadcrumbs">${breadcrumbsHtml}</div>
          <div class="top-actions">${topActionsHtml}</div>
        </header>
        <div class="scroll-area ${S.view === "chat" ? "flush" : ""}" id="main-scroll">${viewHtml}</div>
      </div>
    </div>`;

  if (scrollTop && S.view !== "chat") {
    const nextScroll = document.getElementById("main-scroll");
    if (nextScroll) nextScroll.scrollTop = scrollTop;
  }
  if (S.view === "chat" && S.room && nearChatBottom) {
    const nextMessages = document.getElementById("chat-messages");
    if (nextMessages) nextMessages.scrollTop = nextMessages.scrollHeight;
  }
  if (activeId) {
    const el = document.getElementById(activeId) as HTMLInputElement | HTMLTextAreaElement | null;
    if (el && typeof el.focus === "function") {
      el.focus();
      if (selStart !== null && typeof el.setSelectionRange === "function") {
        try { el.setSelectionRange(selStart, selEnd ?? selStart); } catch { /* ignore */ }
      }
    }
  }
}

async function enterApp(): Promise<void> {
  S.view = "hosts";
  Tasks.loadTaskHistory();
  await Hosts.loadHosts(true);
  Hosts.ensureSelections();
  Tasks.ensureTaskSelection();
  void Rooms.loadRooms();
  if (S.taskHostId) void Tasks.refreshTaskCwdOptions(S.taskHostId);
  Chat.clearChatSelection();
  render();
}

async function handleSessionExpired(): Promise<void> {
  showToast("Сессия истекла. Войдите снова.", true);
  try {
    const boot = await api.bootstrap();
    S.boot = boot;
    Auth.applyAuthState(boot.auth);
  } catch {
    if (S.auth) S.auth = { ...S.auth, authenticated: false, user: null };
  }
  Auth.resetClientData();
  S.view = "hosts";
  render();
}

async function handleAction(action: string, element: HTMLElement): Promise<void> {
  const dataset = element.dataset;
  switch (action) {
    case "auth-mode":
      S.authMode = dataset.mode === "register" ? "register" : "login";
      S.authError = "";
      render();
      break;
    case "auth-health":
      await Auth.checkServerHealth();
      break;
    case "switch-profile":
      await Auth.switchProfile(dataset.origin || "");
      break;
    case "prefill-profile":
      Auth.prefillProfile(dataset.origin || "");
      break;
    case "remove-profile":
      await Auth.removeProfile(dataset.origin || "");
      break;
    case "logout":
      await Auth.logout();
      break;
    case "nav": {
      const view = dataset.view as View;
      if (view === "chat") Chat.openChatView();
      else if (view === "tasks") Tasks.openTasksView();
      else if (view === "rooms") { S.view = "rooms"; void Rooms.loadRooms(); render(); }
      else {
        S.view = view;
        render();
      }
      break;
    }
    case "refresh-all":
    case "refresh-hosts":
      await Hosts.loadHosts(true);
      void Rooms.loadRooms();
      break;
    case "open-pairing":
      await Hosts.openPairingModal();
      break;
    case "pairing-tab":
      if (S.pairingModal) {
        S.pairingModal.tab = (dataset.tab as any) || "app";
        renderModal();
      }
      break;
    case "copy-text": {
      const source = dataset.copyId ? document.getElementById(dataset.copyId) : null;
      await Hosts.copyPairingText(source?.textContent || "");
      break;
    }
    case "open-releases":
      await api.openExternal("https://github.com/anton911vh-a11y/agentdeck/releases/latest").catch(error => showToast(friendlyError(error), true));
      break;
    case "open-github":
      await api.openExternal("https://github.com/anton911vh-a11y/agentdeck").catch(error => showToast(friendlyError(error), true));
      break;
    case "host-rescan":
      await Hosts.rescanHost(dataset.host || "");
      break;
    case "agent-control":
      await Hosts.controlAgent(dataset.host || "", dataset.agent || "", dataset.cmd === "stop" ? "stop" : "start");
      break;
    case "agent-webui":
      await Hosts.openWebUi(dataset.host || "", dataset.agent || "");
      break;
    case "agent-chat":
      Chat.openChatView(dataset.host || "", dataset.agent || "");
      break;
    case "agent-tasks":
      Tasks.openTasksView(dataset.host || "", dataset.agent || "");
      break;
    case "agent-delete-open":
      Hosts.openDeleteAgentModal(dataset.host || "", dataset.agent || "", dataset.name || "");
      break;
    case "delete-agent-confirm":
      await Hosts.confirmDeleteAgent();
      break;
    case "workspaces-open":
      Hosts.openWorkspacesModal(dataset.host || "");
      break;
    case "ws-refresh":
      await Hosts.refreshWorkspacesModal();
      break;
    case "ws-browse":
      await Hosts.browseWorkspacesModal(dataset.path || undefined);
      break;
    case "ws-remove":
      await Hosts.workspacesModalRemove(dataset.path || "");
      break;
    case "ws-add-manual":
      await Hosts.workspacesModalAdd(S.workspacesModal?.manual || "");
      break;
    case "ws-add-path":
      await Hosts.workspacesModalAdd(dataset.path || "");
      break;
    case "ws-add-current":
      await Hosts.workspacesModalAdd(S.workspacesModal?.browse?.path || "");
      break;
    case "logs-open":
      Hosts.openLogsModal(dataset.host || "");
      break;
    case "logs-refresh":
      await Hosts.refreshLogsModal();
      break;
    case "logs-copy": {
      const source = document.getElementById("logs-modal-text");
      await Hosts.copyPairingText(source?.textContent || "");
      break;
    }
    case "rename-host-open":
      Hosts.openRenameModal(dataset.host || "");
      break;
    case "delete-host-open":
      Hosts.openDeleteModal(dataset.host || "");
      break;
    case "delete-confirm":
      await Hosts.confirmDeleteHost();
      break;
    case "add-agent-open":
      Hosts.openAddAgentModal(dataset.host || "");
      break;
    case "close-modal":
      closeModal();
      break;

    case "rooms-refresh":
      await Rooms.loadRooms(true);
      break;
    case "room-create-open":
      Rooms.openCreateRoomModal();
      break;
    case "room-create-browse":
      Rooms.createRoomBrowse(dataset.path || "");
      break;
    case "room-create-pick":
      Rooms.setCreateRoomPath(dataset.path || "");
      break;
    case "room-create-save":
      await Rooms.saveRoomModal();
      break;
    case "room-open":
      await Rooms.openRoom(dataset.room || "");
      break;
    case "room-back":
      Rooms.closeRoomDetail();
      break;
    case "room-space-refresh":
      await Rooms.refreshRoomSpace(dataset.room || "", true);
      break;
    case "room-tab":
      Rooms.setRoomTab((dataset.tab as any) || "chat");
      break;
    case "room-task-filter":
      Rooms.setRoomTaskFilter((dataset.filter as any) || "all");
      break;
    case "room-invitation-join":
      await Rooms.joinInvitation(dataset.room || "");
      break;
    case "room-invitation-decline":
      await Rooms.declineInvitation(dataset.room || "");
      break;
    case "room-enable-host":
      await Rooms.enableRoomHost(dataset.room || "", dataset.host || "");
      break;
    case "room-disable-host":
      await Rooms.disableRoomHost(dataset.room || "", dataset.host || "");
      break;
    case "room-member-role":
      await Rooms.setMemberRole(dataset.room || "", dataset.user || "", dataset.role === "admin" ? "admin" : "member");
      break;
    case "room-invite":
      Rooms.openInviteModal(dataset.room || "");
      break;
    case "room-invite-pick":
      await Rooms.inviteUserById(dataset.user || "", dataset.label || "");
      break;
    case "room-invite-save":
      await Rooms.saveInviteModal();
      break;
    case "room-remove-member":
      await Rooms.removeMember(dataset.room || "", dataset.user || "", dataset.name || "");
      break;
    case "room-task-create-open":
      Rooms.openRoomTaskModal(dataset.room || "");
      break;
    case "room-task-create-save":
      await Rooms.saveRoomTaskModal();
      break;
    case "room-task-claim":
      await Rooms.claimRoomTask(dataset.room || "", dataset.task || "");
      break;
    case "room-task-finish":
      await Rooms.finishRoomTask(dataset.room || "", dataset.task || "");
      break;
    case "room-task-cancel":
      await Rooms.cancelRoomTask(dataset.room || "", dataset.task || "");
      break;
    case "room-task-retry":
      await Rooms.retryRoomTask(dataset.room || "", dataset.task || "");
      break;
    case "room-task-dispatch":
      await Rooms.dispatchRoomTask(dataset.room || "", dataset.task || "");
      break;
    case "room-msg-chip":
      Rooms.insertRoomMention(dataset.mention || "");
      break;
    case "room-msg-toggle-command":
      Rooms.toggleRoomCommandMode();
      break;
    case "room-msg-send":
      await Rooms.sendRoomMessage(dataset.room || "");
      break;
    case "room-knowledge-open":
      await Rooms.openRoomKnowledgeModal(dataset.room || "", dataset.file || "");
      break;
    case "room-knowledge-create-open":
      Rooms.openCreateKnowledgeModal(dataset.room || "");
      break;
    case "room-knowledge-save":
      await Rooms.saveRoomKnowledgeModal();
      break;
    case "room-knowledge-delete":
      await Rooms.deleteRoomKnowledge(dataset.room || "", dataset.file || "");
      break;
    case "room-leave":
      await Rooms.leaveRoom(dataset.room || "", dataset.name || "");
      break;
    case "room-delete-open":
      await Rooms.deleteRoom(dataset.room || "", dataset.name || "");
      break;
    case "room-rename-open":
      Rooms.openRoomRenameModal(dataset.room || "", dataset.name || "");
      break;
    case "room-rename-save":
      await Rooms.saveRoomRenameModal();
      break;
    case "room-team-open":
      Rooms.openRoomTeamModal(dataset.room || "");
      break;
    case "room-team-toggle-user":
      Rooms.toggleTeamActor("user", { userId: dataset.user || "" });
      break;
    case "room-team-toggle-host":
      Rooms.toggleTeamActor("host", { hostId: dataset.host || "" });
      break;
    case "room-team-toggle-agent":
      Rooms.toggleTeamActor("agent", { hostId: dataset.host || "", agentId: dataset.agent || "" });
      break;
    case "room-team-mode":
      Rooms.setRoomTeamMode(dataset.mode === "auto" ? "auto" : "manual");
      break;
    case "room-team-save":
      await Rooms.saveRoomTeamModal();
      break;

    case "refresh-chats":
      await Chat.refreshChats();
      break;
    case "open-chat":
      await Chat.openChat(dataset.id || "");
      break;
    case "rename-chat-open":
      Chat.openRenameChatModal(dataset.id || "", dataset.title || "");
      break;
    case "rename-project-open":
      Chat.openRenameProjectModal(dataset.path || "", dataset.title || "");
      break;
    case "new-chat-open":
      await Chat.openNewChatModal();
      break;
    case "newchat-pick-cwd":
      if (S.newChatModal) {
        S.newChatModal.cwd = dataset.path || "";
        renderModal();
      }
      break;
    case "back-list":
      await Chat.backToList();
      break;
    case "reconnect-chat":
      await Chat.reconnectChat();
      break;
    case "refresh-room":
      await Chat.refreshCurrentRoom();
      break;
    case "takeover-chat":
      await Chat.takeoverChat();
      break;
    case "fork-chat":
      await Chat.forkChat();
      break;
    case "toggle-auto":
      await Chat.toggleAuto();
      break;
    case "toggle-turn":
      Chat.toggleTurn(Number(dataset.group));
      break;
    case "toggle-thinking":
      Chat.toggleThinking(Number(dataset.idx));
      break;
    case "auto-continue-toggle":
      await Chat.setAutoContinue(dataset.enabled === "1");
      break;
    case "auto-continue-now":
      await Chat.resumeAutoContinue();
      break;
    case "auto-continue-cancel":
      await Chat.cancelAutoContinue();
      break;
    case "quote-msg":
      Chat.quoteMessage(Number(dataset.idx));
      break;
    case "branch-msg":
      await Chat.branchMessage(Number(dataset.idx));
      break;
    case "remove-note":
      Chat.removeNote(Number(dataset.idx));
      break;
    case "remove-att":
      Chat.removeAttachment(Number(dataset.idx));
      break;
    case "attach-files":
      await Chat.pickChatFiles();
      break;
    case "send-prompt":
      await Chat.sendPrompt();
      break;
    case "stop-prompt":
      await Chat.stopPrompt();
      break;
    case "answer-perm":
      await Chat.answerPermission(Number(dataset.idx), dataset.opt || null);
      break;
    case "allow-all-perm":
      await Chat.allowAllPermissions(Number(dataset.idx));
      break;

    case "task-start":
      await Tasks.startTask();
      break;
    case "task-cancel":
      await Tasks.cancelCurrentTask();
      break;
    case "task-refresh":
      await Tasks.refreshCurrentTask();
      break;
    case "task-open-history":
      await Tasks.openTaskHistory(dataset.id || "");
      break;

    case "ports-modal-open":
      Devtools.openPortsModal(dataset.host || S.chatHostId);
      break;
    case "ports-refresh":
      await Devtools.refreshPortsModal();
      break;
    case "port-toggle":
      await Devtools.toggleHostPort(Number(dataset.port), dataset.allow === "1");
      break;
    case "port-open-url":
      if (dataset.url) await api.openExternal(dataset.url);
      break;

    case "git-modal-open":
      Devtools.openGitModal((dataset.tab as any) || "checkpoints");
      break;
    case "git-tab":
      Devtools.setGitModalTab((dataset.tab as any) || "checkpoints");
      break;
    case "git-refresh":
      await Devtools.refreshGitModal();
      break;
    case "git-cp-create":
      await Devtools.createCheckpointNow();
      break;
    case "git-cp-diff":
      await Devtools.viewCheckpointDiff(dataset.oid || "");
      break;
    case "git-cp-rollback":
      await Devtools.rollbackToCheckpoint(dataset.oid || "");
      break;
    case "git-wt-create":
      await Devtools.createWorktreeNow();
      break;
    case "git-wt-chat":
      await Devtools.openChatInWorktree(dataset.path || "");
      break;
    case "git-commit-run":
      await Devtools.commitNow();
      break;
    case "git-push-run":
      await Devtools.pushNow();
      break;
    case "git-pr-create":
      await Devtools.createPrNow();
      break;
    case "git-pr-watch-start":
      await Devtools.startPrWatchNow();
      break;
    case "git-pr-watch-stop":
      await Devtools.stopPrWatchNow(dataset.id || "");
      break;

    case "handoff-modal-open":
      Devtools.openHandoffModal();
      break;
    case "handoff-build":
      await Devtools.generateHandoff(false);
      break;
    case "handoff-run-bg":
      await Devtools.generateHandoff(true);
      break;
    case "handoff-open-chat":
      Devtools.switchChatWithHandoff();
      break;

    case "guest-modal-open":
      Devtools.openGuestModal({
        roomId: dataset.room || undefined,
        threadId: dataset.thread || undefined,
        label: dataset.label || "",
      });
      break;
    case "guest-refresh":
      await Devtools.refreshGuestLinks();
      break;
    case "guest-create":
      await Devtools.createGuestLinkNow();
      break;
    case "guest-select":
      await Devtools.selectGuestLinkForModeration(dataset.id || "");
      break;
    case "guest-approve":
      await Devtools.moderateGuestRequest(dataset.link || "", dataset.req || "", true);
      break;
    case "guest-dismiss":
      await Devtools.moderateGuestRequest(dataset.link || "", dataset.req || "", false);
      break;
    case "guest-revoke":
      await Devtools.revokeGuestLinkNow(dataset.id || "");
      break;
  }
}

function bindEvents(): void {
  document.addEventListener("click", event => {
    const target = event.target as HTMLElement;
    if (target.classList.contains("modal-backdrop")) {
      closeModal();
      return;
    }
    const actionEl = target.closest<HTMLElement>("[data-action]");
    if (actionEl?.dataset.action) {
      void handleAction(actionEl.dataset.action, actionEl).catch(error => showToast(friendlyError(error), true));
    }
  });

  document.addEventListener("change", event => {
    const target = event.target as HTMLInputElement | HTMLSelectElement;
    const change = target.dataset.change;
    if (!change) return;
    const value = target.value;
    if (change === "chat-host") Chat.selectChatHost(value);
    else if (change === "chat-agent") Chat.selectChatAgent(value);
    else if (change === "task-host") Tasks.selectTaskHost(value);
    else if (change === "task-agent") Tasks.selectTaskAgent(value);
    else if (change === "room-host") Rooms.selectCreateRoomHost(value);
    else if (change === "room-team-model") Rooms.setRoomTeamActorModel(target.dataset.actor || "", value);
    else if (change === "room-team-leader") Rooms.setRoomTeamLeader(value);
    else if (change === "room-task-assignee") { if (S.roomTaskModal) S.roomTaskModal.assignee = value; }
    else if (change === "room-task-dispatch") { if (S.roomTaskModal) S.roomTaskModal.dispatch = (target as HTMLInputElement).checked; }
    else if (change === "room-msg-leader") { if (S.roomDetail) S.roomDetail.triggerLeader = (target as HTMLInputElement).checked; }
    else if (change === "model-select") {
      const configId = target.dataset.configId || "";
      void Chat.changeModel(configId, value).catch(error => showToast(friendlyError(error), true));
    }
    else if (change === "git-pr-draft") {
      if (S.gitModal) S.gitModal.prDraft = (target as HTMLInputElement).checked;
    }
    else if (change === "git-watch-agent") {
      if (S.gitModal) S.gitModal.watchAgentId = value;
    }
    else if (change === "handoff-to-agent") {
      if (S.handoffModal) { S.handoffModal.toAgent = value; S.handoffModal.packet = null; renderModal(); }
    }
  });

  document.addEventListener("input", event => {
    const target = event.target as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
    const value = target.value;
    switch (target.id) {
      case "auth-origin": S.authOrigin = value; break;
      case "auth-email": S.authEmail = value; break;
      case "auth-password": S.authPassword = value; break;
      case "auth-name": S.authDisplayName = value; break;
      case "chat-search": S.chatSearch = value; render(); break;
      case "msg-box": {
        S.promptText = value;
        updateChatTokenEstimate();
        const box = target as HTMLTextAreaElement;
        box.style.height = "auto";
        box.style.height = `${Math.min(180, Math.max(44, box.scrollHeight))}px`;
        break;
      }
      case "task-prompt": S.taskPrompt = value; Tasks.updateTaskEstimate(); break;
      case "task-cwd": S.taskCwd = value; break;
      case "ws-manual": if (S.workspacesModal) S.workspacesModal.manual = value; break;
      case "room-name": Rooms.setCreateRoomName(value); break;
      case "room-project": Rooms.setCreateRoomPath(value); break;
      case "room-msg-input": {
        if (S.roomDetail) S.roomDetail.messageDraft = value;
        const box = target as HTMLTextAreaElement;
        box.style.height = "auto";
        box.style.height = `${Math.min(160, Math.max(42, box.scrollHeight))}px`;
        break;
      }
      case "room-invite-search": Rooms.setInviteQuery(value); break;
      case "room-invite-user": if (S.roomInviteModal) S.roomInviteModal.value = value; break;
      case "room-kb-title": if (S.roomKnowledgeModal) S.roomKnowledgeModal.title = value; break;
      case "room-kb-content": if (S.roomKnowledgeModal) S.roomKnowledgeModal.content = value; break;
      case "rename-input": if (S.renameModal) S.renameModal.name = value; break;
      case "label-rename-input": if (S.labelRenameModal) S.labelRenameModal.title = value; break;
      case "newchat-cwd": if (S.newChatModal) S.newChatModal.cwd = value; break;
      case "agent-name": if (S.addAgentModal) S.addAgentModal.name = value; break;
      case "agent-command": if (S.addAgentModal) S.addAgentModal.command = value; break;
      case "agent-args": if (S.addAgentModal) S.addAgentModal.args = value; break;
      case "agent-cwd": if (S.addAgentModal) S.addAgentModal.cwd = value; break;
      case "agent-kind": if (S.addAgentModal) S.addAgentModal.kind = value === "acp" ? "acp" : "exec"; break;
      case "git-cp-label": if (S.gitModal) S.gitModal.checkpointLabel = value; break;
      case "git-wt-name": if (S.gitModal) S.gitModal.worktreeName = value; break;
      case "git-wt-base": if (S.gitModal) S.gitModal.worktreeBase = value; break;
      case "git-commit-msg": if (S.gitModal) S.gitModal.commitMessage = value; break;
      case "git-pr-title": if (S.gitModal) S.gitModal.prTitle = value; break;
      case "git-pr-base": if (S.gitModal) S.gitModal.prBase = value; break;
      case "git-pr-body": if (S.gitModal) S.gitModal.prBody = value; break;
      case "handoff-cap": if (S.handoffModal) S.handoffModal.tokenCap = Math.max(1024, Math.min(64000, Number(value) || 16000)); break;
      case "handoff-note": if (S.handoffModal) S.handoffModal.note = value; break;
      case "guest-label": if (S.guestModal) S.guestModal.label = value; break;
      case "guest-ttl": if (S.guestModal) S.guestModal.ttlHours = Math.max(1, Math.min(24, Number(value) || 24)); break;
    }
  });

  document.addEventListener("submit", event => {
    const form = event.target as HTMLFormElement;
    const name = form.dataset.form;
    if (!name) return;
    event.preventDefault();
    if (name === "auth") void Auth.submitAuth(S.authMode === "register");
    else if (name === "rename") void Hosts.saveRenameModal();
    else if (name === "label-rename") void Chat.saveLabelRenameModal();
    else if (name === "newchat") void Chat.submitNewChat();
    else if (name === "add-agent") void Hosts.saveAgentModal();
  });

  document.addEventListener("keydown", event => {
    const target = event.target as HTMLElement;
    if (event.key === "Escape") {
      if (S.pairingModal || S.workspacesModal || S.logsModal || S.renameModal || S.labelRenameModal || S.deleteModal || S.deleteAgentModal || S.newChatModal || S.addAgentModal
        || S.createRoomModal || S.roomInviteModal || S.roomTaskModal || S.roomRenameModal || S.roomKnowledgeModal || S.roomTeamModal
        || S.portsModal || S.gitModal || S.handoffModal || S.guestModal) {
        closeModal();
      }
      return;
    }
    if (target.id === "msg-box" && event.key === "Enter" && !event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey) {
      event.preventDefault();
      void Chat.sendPrompt();
    }
    if (target.id === "room-msg-input" && event.key === "Enter" && !event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey) {
      event.preventDefault();
      if (S.roomDetail?.room?.id) void Rooms.sendRoomMessage(S.roomDetail.room.id);
    }
    if (target.id === "task-prompt" && event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      void Tasks.startTask();
    }
  });

  api.onEvent((event: ClientEvent) => {
    if (event.type === "session-expired") {
      void handleSessionExpired();
    } else if (event.type === "acp-state") {
      Chat.onAcpState(event);
    } else if (event.type === "acp-message") {
      Chat.onAcpMessage(event.message);
    } else if (event.type === "task-frame") {
      Tasks.onTaskFrame(event);
    } else if (event.type === "task-stream") {
      Tasks.onTaskStream(event);
    } else if (event.type === "room-event") {
      Rooms.onRoomEvent(event.roomId);
    }
  });
}

async function init(): Promise<void> {
  hooks.render = render;
  hooks.renderModal = renderModal;
  hooks.scheduleRender = scheduleRender;
  hooks.enterApp = enterApp;
  bindEvents();
  try {
    const boot = await api.bootstrap();
    S.boot = boot;
    Auth.applyAuthState(boot.auth);
    if (boot.auth.authenticated) {
      await enterApp();
    } else {
      render();
    }
  } catch (error) {
    showToast(friendlyError(error), true);
    render();
  }
}

void init();