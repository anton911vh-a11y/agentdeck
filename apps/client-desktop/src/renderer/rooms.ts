import type { Room, RoomMember, RoomTeam } from "../shared.ts";
import { api, esc, friendlyError, hooks, S, showToast, fmtDateTime } from "./state.ts";

function roleLabel(role: string): string {
  return role === "owner" ? "Владелец" : role === "admin" ? "Админ" : "Участник";
}

function teamSummary(team: RoomTeam | null): string {
  const t = team;
  if (!t) return "—";
  if (t.mode === "auto") {
    const experts = t.experts ? Object.entries(t.experts).map(([s, a]) => `${s}=${a}`).join(", ") : "—";
    return `Авто · старший: ${t.leader ?? "—"} · эксперты: ${experts}`;
  }
  const subs = Array.isArray(t.subordinates) ? t.subordinates.map(s => typeof s === "string" ? s : `{${s.harness}}`).join(", ") : "—";
  return `Ручной · старший: ${t.leader ?? "—"} · подчинённые: ${subs || "—"}`;
}

function memberRow(member: RoomMember, room: Room): string {
  return `
    <div class="agent-row">
      <div class="agent-icon">${esc((member.displayName || member.email || "?").charAt(0).toUpperCase())}</div>
      <div class="agent-main">
        <div class="agent-name">${esc(member.displayName)} <span class="pill">${esc(roleLabel(member.role))}</span></div>
        <div class="agent-sub">${esc(member.email)} · ${esc(fmtDateTime(member.joinedAt))}</div>
      </div>
      ${member.userId !== room.ownerId ? `<button class="btn tiny danger" type="button" data-action="room-remove-member" data-room="${esc(room.id)}" data-user="${esc(member.userId)}" data-name="${esc(member.displayName)}">Исключить</button>` : ""}
    </div>`;
}

function taskRow(task: Record<string, unknown>, roomId: string): string {
  const id = String(task.id ?? "");
  const status = String(task.status ?? "open");
  const title = String(task.title ?? id);
  const assignee = task.assignee ? String(task.assignee) : "";
  return `
    <div class="task-row">
      <div class="grow">
        <div class="agent-name">${esc(title)} <span class="pill">${esc(status)}</span></div>
        <div class="agent-sub">${id}${assignee ? ` · назначено: ${esc(assignee)}` : ""}</div>
      </div>
      ${status === "open"
        ? `<button class="btn tiny primary" type="button" data-action="room-task-claim" data-room="${esc(roomId)}" data-task="${esc(id)}">Взять</button>`
        : `<button class="btn tiny" type="button" data-action="room-task-finish" data-room="${esc(roomId)}" data-task="${esc(id)}" title="Завершить">✔</button>`}
    </div>`;
}

function knowledgeRow(entry: Record<string, unknown>): string {
  return `<div class="agent-row"><div class="agent-icon">📄</div><div class="agent-main"><div class="agent-name">${esc(String(entry.path ?? ""))}</div><div class="agent-sub">${esc(String(entry.source ?? ""))} · ${esc(fmtDateTime(String(entry.updatedAt ?? "")))}</div></div></div>`;
}

export function renderRoomsView(): string {
  if (S.roomsLoading && !S.rooms.length) return '<div class="empty">Загружаем комнаты…</div>';
  const error = S.roomsError ? `<div class="error-box">${esc(S.roomsError)}</div>` : "";
  if (!S.rooms.length && !S.roomsLoading) {
    return `${error}<div class="empty"><b>Комнат пока нет</b>Создайте комнату, чтобы пригласить пользователей и работать над одним проектом в общем пространстве.<div style="margin-top:14px"><button class="btn small primary" type="button" data-action="room-create-open">+ Создать комнату</button></div></div>`;
  }
  return `
    ${error}
    <div class="row between" style="margin-bottom:12px">
      <div class="muted small">${S.rooms.length} комнат · коллаборативное пространство с командой агентов</div>
      <button class="btn small primary" type="button" data-action="room-create-open">+ Создать комнату</button>
    </div>
    <div class="hosts-grid">
      ${S.rooms.map(roomCard).join("")}
    </div>`;
}

function roomCard(room: Room): string {
  const members = room.members?.length ?? 0;
  const mode = room.team?.mode === "auto" ? "Авто" : "Ручной";
  return `
    <div class="host-card">
      <div class="host-head">
        <div class="host-icon"><svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="5" width="16" height="14" rx="2"/><path d="M4 10h16"/></svg></div>
        <div class="grow">
          <div class="row" style="gap:7px"><div class="host-title">${esc(room.name)}</div><span class="pill">${esc(mode)}</span></div>
          <div class="host-meta">${members} участника · проект ${esc(room.projectPath)}</div>
          <div class="host-meta mono">${esc(room.id)}</div>
        </div>
      </div>
      <div class="host-actions">
        <button class="btn small primary" type="button" data-action="room-open" data-room="${esc(room.id)}">Открыть</button>
        <button class="btn small" type="button" data-action="room-rename-open" data-room="${esc(room.id)}" data-name="${esc(room.name)}">Имя</button>
        ${room.ownerId === S.auth?.user?.id
          ? `<button class="btn small danger" type="button" data-action="room-delete-open" data-room="${esc(room.id)}">Удалить</button>`
          : `<button class="btn small" type="button" data-action="room-leave" data-room="${esc(room.id)}">Покинуть</button>`}
      </div>
    </div>`;
}

export async function loadRooms(showSpinner = false): Promise<void> {
  if (showSpinner) { S.roomsLoading = true; hooks.render(); }
  try {
    S.rooms = await api.listRooms();
    S.roomsError = "";
  } catch (error) {
    S.roomsError = friendlyError(error);
  } finally {
    S.roomsLoading = false;
    hooks.render();
  }
}

export function openCreateRoomModal(): void {
  S.createRoomModal = { name: "", projectPath: "", hostIds: onlineHostIds(), busy: false, error: "" };
  hooks.renderModal();
}

function onlineHostIds(): string[] {
  return S.hosts.filter(h => h.online).map(h => h.id).slice(0, 1);
}

export function createRoomModalHtml(): string {
  const m = S.createRoomModal;
  if (!m) return "";
  const hosts = S.hosts.filter(h => h.online);
  const hostOptions = hosts.map(h => `<option value="${esc(h.id)}">${esc(h.name)}</option>`).join("") || '<option value="">Нет онлайн-компьютеров</option>';
  return `
    <div class="modal-backdrop">
      <div class="modal" data-modal="true">
        <h3>Создать комнату</h3>
        <div class="form-row"><label>Название</label><input data-field="room-name" value="${esc(m.name)}" placeholder="Например: Бэкенд метео"></div>
        <div class="form-row"><label>Проект (путь)</label><input data-field="room-project" value="${esc(m.projectPath)}" placeholder="/Users/%.%/Projects/meteo"></div>
        <div class="form-row"><label>Компьютер (ведущий)</label><select data-field="room-host">${hostOptions}</select></div>
        ${m.error ? `<div class="error-box">${esc(m.error)}</div>` : ""}
        <div class="row" style="justify-content:flex-end;gap:8px;margin-top:16px">
          <button class="btn small" type="button" data-action="close-modal">Отмена</button>
          <button class="btn small primary" type="button" data-action="room-create-save" ${m.busy ? "disabled" : ""}>Создать</button>
        </div>
      </div>
    </div>`;
}

export async function saveRoomModal(): Promise<void> {
  const m = S.createRoomModal;
  if (!m || m.busy) return;
  const hostSel = (document.querySelector("[data-field=room-host]") as HTMLSelectElement | null);
  const hostId = hostSel?.value ?? "";
  m.name = ((document.querySelector("[data-field=room-name]") as HTMLInputElement | null)?.value ?? "").trim();
  m.projectPath = ((document.querySelector("[data-field=room-project]") as HTMLInputElement | null)?.value ?? "").trim();
  if (!m.name) { m.error = "Укажите название"; hooks.renderModal(); return; }
  if (!m.projectPath) { m.error = "Укажите путь к проекту"; hooks.renderModal(); return; }
  m.busy = true;
  m.error = "";
  hooks.renderModal();
  try {
    const room = await api.createRoom({ name: m.name, projectPath: m.projectPath, hostIds: hostId ? [hostId] : undefined });
    S.createRoomModal = null;
    S.selectedRoomId = room.id;
    await loadRooms();
    hooks.renderModal();
    await openRoom(room.id);
  } catch (error) {
    if (S.createRoomModal === m) {
      m.busy = false;
      m.error = friendlyError(error);
      hooks.renderModal();
    }
  }
}

export async function openRoom(roomId: string): Promise<void> {
  const detail = { room: null, tasks: [], knowledge: [], team: null, loading: true, busy: false, error: "" };
  S.roomDetail = detail;
  hooks.render();
  try {
    const [room, team] = await Promise.all([
      api.getRoom(roomId),
      api.getRoomTeam(roomId).catch(() => null),
    ]);
    if (S.roomDetail !== detail) return;
    S.roomDetail = { room, tasks: [], knowledge: [], team, loading: false, busy: false, error: "" };
    await refreshRoomSpace(roomId);
  } catch (error) {
    if (S.roomDetail === detail) {
      detail.loading = false;
      detail.error = friendlyError(error);
      hooks.render();
    }
  }
}

export async function refreshRoomSpace(roomId: string): Promise<void> {
  const detail = S.roomDetail;
  if (!detail) return;
  detail.loading = true;
  hooks.render();
  try {
    const tasksRaw = await api.roomCommand(roomId, "rooms.tasks.list", {}) as { tasks?: unknown[] } | unknown[];
    const knowledgeRaw = await api.roomCommand(roomId, "rooms.knowledge.list", {}) as { entries?: unknown[] } | unknown[];
    if (S.roomDetail !== detail || detail.room?.id !== roomId) return;
    detail.tasks = Array.isArray(tasksRaw) ? tasksRaw : Array.isArray((tasksRaw as { tasks?: unknown[] })?.tasks) ? (tasksRaw as { tasks?: unknown[] }).tasks! : [];
    detail.knowledge = Array.isArray(knowledgeRaw) ? knowledgeRaw : Array.isArray((knowledgeRaw as { entries?: unknown[] })?.entries) ? (knowledgeRaw as { entries?: unknown[] }).entries! : [];
    detail.error = "";
  } catch (error) {
    if (S.roomDetail !== detail || detail.room?.id !== roomId) return;
    detail.error = friendlyError(error);
  } finally {
    if (S.roomDetail === detail && detail.room?.id === roomId) {
      detail.loading = false;
      hooks.render();
    }
  }
}

export function roomDetailHtml(): string {
  const d = S.roomDetail;
  if (!d) return "";
  const room = d.room;
  if (!room) return `<div class="empty">${d.loading ? "Загружаем комнату…" : esc(d.error)}</div>`;
  const members = room.members?.map(m => memberRow(m, room)).join("") ?? "";
  const tasks = d.tasks.map(t => taskRow(t as Record<string, unknown>, room.id)).join("");
  const knowledge = d.knowledge.map(k => knowledgeRow(k as Record<string, unknown>)).join("");
  return `
    <div class="row between" style="margin:14px 0">
      <button class="btn tiny" type="button" data-action="room-back">← Назад к комнатам</button>
      <div class="row">
        <button class="btn tiny" type="button" data-action="room-space-refresh" data-room="${esc(room.id)}">Обновить</button>
      </div>
    </div>
    <div class="host-card">
      <div class="host-head">
        <div class="agent-icon">🏠</div>
        <div class="grow">
          <div class="row" style="gap:7px"><div class="host-title">${esc(room.name)}</div><span class="pill">${esc(d.team?.mode === "auto" ? "Авто" : "Ручной")}</span></div>
          <div class="host-meta">Проект: ${esc(room.projectPath)} · Комнатные задачи scoped к roomId</div>
        </div>
      </div>
    </div>
    <div class="empty small" style="margin:0 0 10px">Команда: ${esc(teamSummary(d.team))}</div>
    <div class="row" style="gap:16px;align-items:flex-start">
      <div class="card grow">
        <h4>Участники (${room.members?.length ?? 0})</h4>
        ${members || '<div class="muted small">Нет участников</div>'}
        <button class="btn small" type="button" data-action="room-invite" data-room="${esc(room.id)}" style="margin-top:8px">+ Пригласить</button>
      </div>
      <div class="card grow">
        <h4>Задачи</h4>
        ${tasks || '<div class="muted small">Задач нет</div>'}
        <button class="btn small primary" type="button" data-action="room-task-create-open" data-room="${esc(room.id)}" style="margin-top:8px">+ Задача</button>
      </div>
      <div class="card grow">
        <h4>Знания</h4>
        ${knowledge || '<div class="muted small">Знаний нет</div>'}
      </div>
    </div>`;
}

export function openInviteModal(roomId: string): void {
  if (!roomId) return;
  S.roomInviteModal = { roomId, value: "", busy: false, error: "" };
  hooks.renderModal();
}

export function roomInviteModalHtml(): string {
  const m = S.roomInviteModal;
  if (!m) return "";
  return `
    <div class="modal-backdrop">
      <div class="modal" data-modal="true">
        <h3>Пригласить участника</h3>
        <div class="form-row"><label>Email или ID пользователя</label><input data-field="room-invite-user" value="${esc(m.value)}" placeholder="user@example.com" spellcheck="false"></div>
        ${m.error ? `<div class="error-box">${esc(m.error)}</div>` : ""}
        <div class="row" style="justify-content:flex-end;gap:8px;margin-top:16px">
          <button class="btn small" type="button" data-action="close-modal" ${m.busy ? "disabled" : ""}>Отмена</button>
          <button class="btn small primary" type="button" data-action="room-invite-save" ${m.busy ? "disabled" : ""}>Пригласить</button>
        </div>
      </div>
    </div>`;
}

export async function saveInviteModal(): Promise<void> {
  const m = S.roomInviteModal;
  if (!m || m.busy) return;
  const input = document.querySelector("[data-field=room-invite-user]") as HTMLInputElement | null;
  m.value = (input?.value ?? m.value).trim();
  if (!m.value) { m.error = "Укажите email или ID пользователя"; hooks.renderModal(); return; }
  m.busy = true;
  m.error = "";
  hooks.renderModal();
  try {
    await api.inviteRoomMember(m.roomId, m.value);
    const invited = m.value;
    if (S.roomInviteModal === m) S.roomInviteModal = null;
    hooks.renderModal();
    showToast(`Приглашение отправлено ${invited}`);
    if (S.roomDetail?.room?.id === m.roomId) await openRoom(m.roomId);
  } catch (error) {
    if (S.roomInviteModal === m) {
      m.busy = false;
      m.error = friendlyError(error);
      hooks.renderModal();
    }
  }
}

export async function removeMember(roomId: string, userId: string, name: string): Promise<void> {
  if (!window.confirm(`Исключить ${name} из комнаты?`)) return;
  try {
    await api.removeRoomMember(roomId, userId);
    await openRoom(roomId);
  } catch (error) {
    showToast(friendlyError(error), true);
  }
}

export function openRoomTaskModal(roomId: string): void {
  if (!roomId) return;
  S.roomTaskModal = { roomId, title: "", busy: false, error: "" };
  hooks.renderModal();
}

export function roomTaskModalHtml(): string {
  const m = S.roomTaskModal;
  if (!m) return "";
  return `
    <div class="modal-backdrop">
      <div class="modal" data-modal="true">
        <h3>Новая задача</h3>
        <div class="form-row"><label>Текст комнатной задачи</label><textarea rows="3" data-field="room-task-title" spellcheck="false">${esc(m.title)}</textarea></div>
        ${m.error ? `<div class="error-box">${esc(m.error)}</div>` : ""}
        <div class="row" style="justify-content:flex-end;gap:8px;margin-top:16px">
          <button class="btn small" type="button" data-action="close-modal" ${m.busy ? "disabled" : ""}>Отмена</button>
          <button class="btn small primary" type="button" data-action="room-task-create-save" ${m.busy ? "disabled" : ""}>Создать</button>
        </div>
      </div>
    </div>`;
}

export async function saveRoomTaskModal(): Promise<void> {
  const m = S.roomTaskModal;
  if (!m || m.busy) return;
  const input = document.querySelector("[data-field=room-task-title]") as HTMLTextAreaElement | null;
  m.title = (input?.value ?? m.title).trim();
  if (!m.title) { m.error = "Введите текст задачи"; hooks.renderModal(); return; }
  m.busy = true;
  m.error = "";
  hooks.renderModal();
  try {
    await api.roomCommand(m.roomId, "rooms.tasks.create", { title: m.title });
    if (S.roomTaskModal === m) S.roomTaskModal = null;
    hooks.renderModal();
    showToast("Задача создана");
    if (S.roomDetail?.room?.id === m.roomId) await refreshRoomSpace(m.roomId);
  } catch (error) {
    if (S.roomTaskModal === m) {
      m.busy = false;
      m.error = friendlyError(error);
      hooks.renderModal();
    }
  }
}

export async function claimRoomTask(roomId: string, taskId: string): Promise<void> {
  try {
    await api.roomCommand(roomId, "rooms.tasks.claim", { taskId, agentId: "me" });
    showToast("Задача взята");
    await refreshRoomSpace(roomId);
  } catch (error) {
    showToast(friendlyError(error), true);
  }
}

export async function finishRoomTask(roomId: string, taskId: string): Promise<void> {
  try {
    await api.roomCommand(roomId, "rooms.tasks.finish", { taskId, agentId: "me", outcome: "done" });
    showToast("Задача завершена");
    await refreshRoomSpace(roomId);
  } catch (error) {
    showToast(friendlyError(error), true);
  }
}

export async function leaveRoom(roomId: string, name: string): Promise<void> {
  if (!window.confirm(`Покинуть комнату «${name}»?`)) return;
  try {
    await api.leaveRoom(roomId);
    S.roomDetail = null;
    await loadRooms();
  } catch (error) {
    showToast(friendlyError(error), true);
  }
}

export async function deleteRoom(roomId: string, name: string): Promise<void> {
  if (!window.confirm(`Удалить комнату «${name}»? Это обратимо (убирается из списка).`)) return;
  try {
    await api.deleteRoom(roomId);
    S.roomDetail = null;
    await loadRooms();
  } catch (error) {
    showToast(friendlyError(error), true);
  }
}

export function openRoomRenameModal(roomId: string, current: string): void {
  if (!roomId) return;
  const known = S.rooms.find(item => item.id === roomId)?.name || current || "";
  S.roomRenameModal = { roomId, name: known, busy: false, error: "" };
  hooks.renderModal();
}

export function roomRenameModalHtml(): string {
  const m = S.roomRenameModal;
  if (!m) return "";
  return `
    <div class="modal-backdrop">
      <div class="modal" data-modal="true">
        <h3>Переименовать комнату</h3>
        <div class="form-row"><label>Название</label><input data-field="room-rename-name" value="${esc(m.name)}" placeholder="Новое название"></div>
        ${m.error ? `<div class="error-box">${esc(m.error)}</div>` : ""}
        <div class="row" style="justify-content:flex-end;gap:8px;margin-top:16px">
          <button class="btn small" type="button" data-action="close-modal" ${m.busy ? "disabled" : ""}>Отмена</button>
          <button class="btn small primary" type="button" data-action="room-rename-save" ${m.busy ? "disabled" : ""}>Сохранить</button>
        </div>
      </div>
    </div>`;
}

export async function saveRoomRenameModal(): Promise<void> {
  const m = S.roomRenameModal;
  if (!m || m.busy) return;
  const input = document.querySelector("[data-field=room-rename-name]") as HTMLInputElement | null;
  m.name = (input?.value ?? m.name).trim();
  if (!m.name) { m.error = "Укажите название"; hooks.renderModal(); return; }
  m.busy = true;
  m.error = "";
  hooks.renderModal();
  try {
    await api.renameRoom(m.roomId, m.name);
    if (S.roomRenameModal === m) S.roomRenameModal = null;
    hooks.renderModal();
    await loadRooms();
    if (S.roomDetail?.room?.id === m.roomId) await openRoom(m.roomId);
  } catch (error) {
    if (S.roomRenameModal === m) {
      m.busy = false;
      m.error = friendlyError(error);
      hooks.renderModal();
    }
  }
}

export function closeRoomDetail(): void {
  S.selectedRoomId = "";
  S.roomDetail = null;
  hooks.render();
}