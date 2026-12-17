import type { Room, RoomMember, RoomTeam, WorkspaceBrowseResult } from "../shared.ts";
import { api, esc, friendlyError, hooks, S, showToast, fmtDateTime } from "./state.ts";

function roleLabel(role: string): string {
  return role === "owner" ? "Владелец" : role === "admin" ? "Админ" : "Участник";
}

function plural(count: number, one: string, few: string, many: string): string {
  const mod10 = count % 10;
  const mod100 = count % 100;
  if (mod10 === 1 && mod100 !== 11) return `${count} ${one}`;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return `${count} ${few}`;
  return `${count} ${many}`;
}

function basename(path: string): string {
  const clean = path.replace(/[\\/]+$/, "");
  const parts = clean.split(/[\\/]/);
  return parts[parts.length - 1] || path;
}

function teamSummary(team: RoomTeam | null): string {
  const t = team;
  if (!t) return "Команда не настроена";
  if (t.mode === "auto") {
    const experts = t.experts ? Object.entries(t.experts).map(([s, a]) => `${s} → ${a}`).join(", ") : "";
    return `Авто · старший: ${t.leader ?? "—"}${experts ? ` · эксперты: ${experts}` : ""}`;
  }
  const subs = Array.isArray(t.subordinates) ? t.subordinates.map(s => typeof s === "string" ? s : s.harness).join(", ") : "";
  return `Ручной · старший: ${t.leader ?? "—"}${subs ? ` · подчинённые: ${subs}` : ""}`;
}

function memberRow(member: RoomMember, room: Room): string {
  return `
    <div class="agent-row">
      <div class="agent-icon">${esc((member.displayName || member.email || "?").charAt(0).toUpperCase())}</div>
      <div class="agent-main">
        <div class="agent-name">${esc(member.displayName)} <span class="pill ${member.role === "owner" ? "blue" : ""}">${esc(roleLabel(member.role))}</span></div>
        <div class="agent-sub">${esc(member.email)} · присоединился ${esc(fmtDateTime(member.joinedAt))}</div>
      </div>
      ${member.userId !== room.ownerId ? `<button class="btn tiny danger" type="button" data-action="room-remove-member" data-room="${esc(room.id)}" data-user="${esc(member.userId)}" data-name="${esc(member.displayName)}">Исключить</button>` : ""}
    </div>`;
}

function taskRow(task: Record<string, unknown>, roomId: string): string {
  const id = String(task.id ?? "");
  const title = String(task.title ?? task.text ?? "Задача");
  const status = String(task.status ?? "open");
  const assignee = String(task.assigneeName ?? task.assignee ?? task.claimedBy ?? "");
  const statusLabel = status === "done" ? "Готово" : status === "in_progress" ? "В работе" : "Открыта";
  const statusPill = status === "done" ? "ok" : status === "in_progress" ? "warn" : "";
  const active = status === "done";
  return `
    <div class="agent-row">
      <div class="grow">
        <div class="agent-name">${esc(title)}</div>
        <div class="agent-sub">
          <span class="pill ${statusPill}">${esc(statusLabel)}</span>
          ${assignee ? ` · исполнитель ${esc(assignee)}` : ""}
        </div>
      </div>
      ${active
        ? `<button class="btn tiny" type="button" data-action="room-task-finish" data-room="${esc(roomId)}" data-task="${esc(id)}" title="Завершить">Завершить</button>`
        : `<button class="btn tiny primary" type="button" data-action="room-task-claim" data-room="${esc(roomId)}" data-task="${esc(id)}">Взять</button>`}
    </div>`;
}

function knowledgeRow(entry: Record<string, unknown>): string {
  const title = String(entry.title ?? entry.key ?? "Запись");
  const body = String(entry.text ?? entry.content ?? entry.value ?? "").slice(0, 400);
  const author = String(entry.authorName ?? entry.author ?? "");
  return `
    <div class="agent-row">
      <div class="grow">
        <div class="agent-name">${esc(title)}</div>
        <div class="agent-sub">${esc(body)}${author ? ` · ${esc(author)}` : ""}</div>
      </div>
    </div>`;
}

export function renderRoomsView(): string {
  if (S.roomsLoading && !S.rooms.length) return '<div class="empty">Загружаем комнаты…</div>';
  const error = S.roomsError ? `<div class="error-box">${esc(S.roomsError)}</div>` : "";
  if (!S.rooms.length && !S.roomsLoading) {
    return `${error}
      <div class="empty">
        <b>Комнат пока нет</b>
        Создайте комнату — это общее пространство, где участники и их агенты работают над одним проектом: вместе ведут задачи и знания.
        <div style="margin-top:14px"><button class="btn small primary" type="button" data-action="room-create-open">+ Создать комнату</button></div>
      </div>`;
  }
  return `${error}
    <div class="row between" style="margin-bottom:12px">
      <div class="muted small">${plural(S.rooms.length, "комната", "комнаты", "комнат")} · общее пространство с командой агентов</div>
      <div class="row">
        <button class="btn tiny" type="button" data-action="rooms-refresh" title="Обновить">Обновить</button>
        <button class="btn small primary" type="button" data-action="room-create-open">+ Создать комнату</button>
      </div>
    </div>
    <div class="hosts-grid">
      ${S.rooms.map(roomCard).join("")}
    </div>`;
}

function roomCard(room: Room): string {
  const members = room.members?.length ?? 0;
  const mode = room.team?.mode === "auto" ? "Авто" : "Ручной";
  const host = S.hosts.find(h => h.id === room.hostId);
  return `
    <div class="host-card">
      <div class="host-head">
        <div class="host-icon"><svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="5" width="16" height="14" rx="2"/><path d="M4 10h16"/></svg></div>
        <div class="grow">
          <div class="row" style="gap:7px"><div class="host-title">${esc(room.name)}</div><span class="pill">${esc(mode)}</span></div>
          <div class="host-meta">${plural(members, "участник", "участника", "участников")}${host ? ` · компьютер ${esc(host.name)}` : ""}</div>
          <div class="host-meta mono" title="Путь к проекту">${esc(room.projectPath)}</div>
        </div>
      </div>
      <div class="host-actions">
        <button class="btn small primary" type="button" data-action="room-open" data-room="${esc(room.id)}">Открыть</button>
        <button class="btn small" type="button" data-action="room-rename-open" data-room="${esc(room.id)}" data-name="${esc(room.name)}">Переименовать</button>
        ${room.ownerId === S.auth?.user?.id
          ? `<button class="btn small danger" type="button" data-action="room-delete-open" data-room="${esc(room.id)}" data-name="${esc(room.name)}">Удалить</button>`
          : `<button class="btn small" type="button" data-action="room-leave" data-room="${esc(room.id)}" data-name="${esc(room.name)}">Покинуть</button>`}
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
  const hosts = S.hosts.filter(h => h.online);
  const defaultHostId = hosts[0]?.id ?? "";
  S.createRoomModal = {
    name: "",
    projectPath: "",
    hostIds: defaultHostId ? [defaultHostId] : [],
    hostId: defaultHostId,
    browse: null,
    browsing: false,
    browseError: "",
    busy: false,
    error: "",
  };
  hooks.renderModal();
  if (defaultHostId) void refreshCreateRoomBrowse(defaultHostId);
}

async function refreshCreateRoomBrowse(hostId: string, path?: string): Promise<void> {
  const modal = S.createRoomModal;
  if (!modal || !hostId) return;
  modal.browsing = true;
  modal.browseError = "";
  hooks.renderModal();
  try {
    const browse = await api.browseWorkspaces(hostId, path);
    if (S.createRoomModal !== modal) return;
    modal.hostId = hostId;
    modal.browse = browse;
    modal.browsing = false;
  } catch (error) {
    if (S.createRoomModal !== modal) return;
    modal.browsing = false;
    modal.browseError = friendlyError(error);
  }
  hooks.renderModal();
}

export function createRoomBrowse(path: string): void {
  const modal = S.createRoomModal;
  if (!modal) return;
  const hostId = modal.hostId || S.hosts[0]?.id || "";
  if (!hostId) return;
  void refreshCreateRoomBrowse(hostId, path || undefined);
}

export function selectCreateRoomHost(hostId: string): void {
  const modal = S.createRoomModal;
  if (!modal) return;
  modal.hostId = hostId;
  modal.hostIds = hostId ? [hostId] : [];
  modal.browse = null;
  modal.browseError = "";
  hooks.renderModal();
  if (hostId) void refreshCreateRoomBrowse(hostId);
}

export function setCreateRoomPath(path: string): void {
  const modal = S.createRoomModal;
  if (!modal) return;
  modal.projectPath = path;
  hooks.renderModal();
}

export function setCreateRoomName(value: string): void {
  const modal = S.createRoomModal;
  if (!modal) return;
  modal.name = value;
}

function browsePanel(browse: WorkspaceBrowseResult | null, modal: NonNullable<typeof S.createRoomModal>): string {
  if (!browse) {
    return modal.browsing
      ? '<div class="muted small" style="padding:10px 0">Загружаем список папок на компьютере…</div>'
      : '<div class="muted small" style="padding:10px 0">Выберите компьютер, чтобы увидеть папки.</div>';
  }
  const entries = browse.entries.length
    ? browse.entries.map(entry => `
        <div class="browse-item">
          <span style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${esc(entry.path)}">${esc(entry.name)}</span>
          <div class="row" style="gap:4px">
            <button class="btn tiny" type="button" data-action="room-create-browse" data-path="${esc(entry.path)}" ${modal.busy ? "disabled" : ""}>Открыть</button>
            <button class="btn tiny primary" type="button" data-action="room-create-pick" data-path="${esc(entry.path)}" ${modal.busy ? "disabled" : ""}>Выбрать</button>
          </div>
        </div>`).join("")
    : '<div class="muted small">В этой папке нет вложенных каталогов.</div>';
  return `
    <div class="row between" style="margin-bottom:8px">
      <div class="info-box mono grow" style="word-break:break-all;padding:7px 10px">${esc(browse.path)}</div>
      <div class="row" style="gap:4px">
        ${browse.parent ? `<button class="btn tiny" type="button" data-action="room-create-browse" data-path="${esc(browse.parent)}" ${modal.busy ? "disabled" : ""}>↑ Наверх</button>` : ""}
        <button class="btn tiny" type="button" data-action="room-create-browse" data-path="${esc(browse.path)}" ${modal.busy ? "disabled" : ""}>↻</button>
      </div>
    </div>
    <div class="browse-list">${entries}</div>
    <div class="row" style="margin-top:8px">
      <button class="btn small primary" type="button" data-action="room-create-pick" data-path="${esc(browse.path)}" ${modal.busy ? "disabled" : ""}>Выбрать эту папку</button>
    </div>`;
}

export function createRoomModalHtml(): string {
  const m = S.createRoomModal;
  if (!m) return "";
  const hosts = S.hosts.filter(h => h.online);
  const currentHostId = m.hostId || hosts[0]?.id || "";
  const hostOptions = hosts.length
    ? hosts.map(h => `<option value="${esc(h.id)}" ${h.id === currentHostId ? "selected" : ""}>${esc(h.name)}</option>`).join("")
    : '<option value="">Нет компьютеров в сети</option>';
  const noHosts = hosts.length === 0;
  return `
    <div class="modal-backdrop">
      <div class="modal wide" data-modal="true">
        <div class="modal-head">
          <div>
            <h2>Создать комнату</h2>
            <p>Комната — общее пространство проекта: участники, задачи и знания команды.</p>
          </div>
          <button class="icon-btn" type="button" data-action="close-modal" title="Закрыть">×</button>
        </div>
        <label class="field"><span>Название</span><input id="room-name" data-field="room-name" type="text" value="${esc(m.name)}" placeholder="Например: Бэкенд метео" spellcheck="false"></label>
        <label class="field"><span>Компьютер (ведущий)</span>
          <select id="room-host" data-field="room-host">${hostOptions}</select>
        </label>
        <label class="field"><span>Папка проекта</span>
          <input id="room-project" data-field="room-project" type="text" value="${esc(m.projectPath)}" placeholder="/путь/к/проекту" spellcheck="false" autocomplete="off">
        </label>
        <div class="card" style="padding:12px 14px;margin-bottom:10px">
          <div class="card-head" style="margin-bottom:8px">
            <div><h2 style="font-size:13px">Выбор папки на компьютере</h2></div>
          </div>
          ${noHosts
            ? '<div class="muted small">Нет компьютеров в сети. Подключите компьютер на вкладке «Компьютеры» — тогда можно будет выбрать папку из списка.</div>'
            : (m.browseError
              ? `<div class="error-box" style="margin-bottom:8px">${esc(m.browseError)}</div>${browsePanel(m.browse, m)}`
              : browsePanel(m.browse, m))}
        </div>
        ${noHosts ? '<div class="info-box" style="margin-bottom:10px">Комнату можно создать и без подключённого компьютера — просто укажите путь к папке вручную.</div>' : ""}
        ${m.error ? `<div class="error-box">${esc(m.error)}</div>` : ""}
        <div class="modal-actions">
          <button class="btn small" type="button" data-action="close-modal" ${m.busy ? "disabled" : ""}>Отмена</button>
          <button class="btn small primary" type="button" data-action="room-create-save" ${m.busy ? "disabled" : ""}>${m.busy ? "Создаём…" : "Создать комнату"}</button>
        </div>
      </div>
    </div>`;
}

export async function saveRoomModal(): Promise<void> {
  const m = S.createRoomModal;
  if (!m || m.busy) return;
  const hostSel = ((document.querySelector("[data-field=room-host]") || document.querySelector("#room-host")) as HTMLSelectElement | null);
  const hostId = hostSel?.value ?? m.hostId ?? "";
  m.name = (((document.querySelector("[data-field=room-name]") || document.querySelector("#room-name")) as HTMLInputElement | null)?.value ?? m.name).trim();
  m.projectPath = (((document.querySelector("[data-field=room-project]") || document.querySelector("#room-project")) as HTMLInputElement | null)?.value ?? m.projectPath).trim();
  if (!m.name) { m.error = "Укажите название комнаты"; hooks.renderModal(); return; }
  if (!m.projectPath) { m.error = "Укажите путь к папке проекта — её можно выбрать из списка выше"; hooks.renderModal(); return; }
  m.busy = true;
  m.error = "";
  hooks.renderModal();
  try {
    const room = await api.createRoom({ name: m.name, projectPath: m.projectPath, hostIds: hostId ? [hostId] : undefined });
    S.createRoomModal = null;
    S.selectedRoomId = room.id;
    await loadRooms();
    hooks.renderModal();
    showToast(`Комната «${room.name}» создана`);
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
  if (!detail || detail.room?.id !== roomId) return;
  try {
    const tasksRaw = await api.roomCommand(roomId, "rooms.tasks.list", {}) as { tasks?: unknown[] } | unknown[];
    const knowledgeRaw = await api.roomCommand(roomId, "rooms.knowledge.list", {}) as { entries?: unknown[] } | unknown[];
    if (S.roomDetail !== detail || detail.room?.id !== roomId) return;
    detail.tasks = Array.isArray(tasksRaw) ? tasksRaw : (tasksRaw?.tasks ?? []);
    detail.knowledge = Array.isArray(knowledgeRaw) ? knowledgeRaw : (knowledgeRaw?.entries ?? []);
  } catch {
    if (S.roomDetail !== detail || detail.room?.id !== roomId) return;
    detail.tasks = [];
    detail.knowledge = [];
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
  if (!room) {
    return `<div class="row" style="margin-bottom:12px"><button class="btn tiny" type="button" data-action="room-back">← Назад к комнатам</button></div>
      <div class="empty">${d.loading ? "Загружаем комнату…" : esc(d.error || "Комната не найдена")}</div>`;
  }
  const host = S.hosts.find(h => h.id === room.hostId);
  const members = room.members?.map(m => memberRow(m, room)).join("") ?? "";
  const tasks = d.tasks.map(t => taskRow(t as Record<string, unknown>, room.id)).join("");
  const knowledge = d.knowledge.map(k => knowledgeRow(k as Record<string, unknown>)).join("");
  const isOwner = room.ownerId === S.auth?.user?.id;
  return `
    <div class="row between" style="margin:14px 0">
      <button class="btn tiny" type="button" data-action="room-back">← Назад к комнатам</button>
      <div class="row">
        <button class="btn tiny" type="button" data-action="room-space-refresh" data-room="${esc(room.id)}">Обновить</button>
        ${isOwner ? `<button class="btn tiny" type="button" data-action="room-rename-open" data-room="${esc(room.id)}" data-name="${esc(room.name)}">Переименовать</button>` : ""}
      </div>
    </div>
    <div class="host-card" style="margin-bottom:14px">
      <div class="host-head">
        <div class="host-icon"><svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="5" width="16" height="14" rx="2"/><path d="M4 10h16"/></svg></div>
        <div class="grow">
          <div class="row" style="gap:7px">
            <div class="host-title">${esc(room.name)}</div>
            <span class="pill ${room.team?.mode === "auto" ? "blue" : ""}">${esc(room.team?.mode === "auto" ? "Авто" : "Ручной")}</span>
          </div>
          <div class="host-meta">${plural(room.members?.length ?? 0, "участник", "участника", "участников")}${host ? ` · компьютер ${esc(host.name)}` : ""}</div>
          <div class="host-meta mono">${esc(room.projectPath)}</div>
        </div>
      </div>
    </div>
    <div class="info-box" style="margin-bottom:12px">Команда: ${esc(teamSummary(d.team))}</div>
    <div class="row" style="gap:14px;align-items:flex-start">
      <div class="card grow" style="min-width:260px">
        <div class="card-head"><div><h2 style="font-size:13px">Участники</h2><p>${plural(room.members?.length ?? 0, "участник", "участника", "участников")}</p></div></div>
        <div class="stack">${members || '<div class="muted small">Нет участников</div>'}</div>
        <button class="btn small" type="button" data-action="room-invite" data-room="${esc(room.id)}" style="margin-top:10px">+ Пригласить</button>
      </div>
      <div class="card grow" style="min-width:260px">
        <div class="card-head"><div><h2 style="font-size:13px">Задачи</h2><p>${plural(d.tasks.length, "задача", "задачи", "задач")}</p></div></div>
        <div class="stack">${tasks || '<div class="muted small">Задач нет — создайте первую</div>'}</div>
        <button class="btn small primary" type="button" data-action="room-task-create-open" data-room="${esc(room.id)}" style="margin-top:10px">+ Задача</button>
      </div>
      <div class="card grow" style="min-width:260px">
        <div class="card-head"><div><h2 style="font-size:13px">Знания</h2><p>${plural(d.knowledge.length, "запись", "записи", "записей")}</p></div></div>
        <div class="stack">${knowledge || '<div class="muted small">Пока нет общих заметок команды</div>'}</div>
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
        <div class="modal-head">
          <div><h2>Пригласить участника</h2><p>Введите email или ID пользователя, который зарегистрирован в MultiTool.</p></div>
          <button class="icon-btn" type="button" data-action="close-modal" title="Закрыть">×</button>
        </div>
        <label class="field"><span>Email или ID пользователя</span><input id="room-invite-user" data-field="room-invite-user" type="text" value="${esc(m.value)}" placeholder="user@example.com" spellcheck="false" autocomplete="off"></label>
        ${m.error ? `<div class="error-box">${esc(m.error)}</div>` : ""}
        <div class="modal-actions">
          <button class="btn small" type="button" data-action="close-modal" ${m.busy ? "disabled" : ""}>Отмена</button>
          <button class="btn small primary" type="button" data-action="room-invite-save" ${m.busy ? "disabled" : ""}>${m.busy ? "Приглашаем…" : "Пригласить"}</button>
        </div>
      </div>
    </div>`;
}

export async function saveInviteModal(): Promise<void> {
  const m = S.roomInviteModal;
  if (!m || m.busy) return;
  const input = (document.querySelector("[data-field=room-invite-user]") || document.querySelector("#room-invite-user")) as HTMLInputElement | null;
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
        <div class="modal-head">
          <div><h2>Новая задача</h2><p>Опишите, что нужно сделать команде в рамках комнаты.</p></div>
          <button class="icon-btn" type="button" data-action="close-modal" title="Закрыть">×</button>
        </div>
        <label class="field"><span>Текст задачи</span><textarea id="room-task-title" data-field="room-task-title" rows="3" spellcheck="false">${esc(m.title)}</textarea></label>
        ${m.error ? `<div class="error-box">${esc(m.error)}</div>` : ""}
        <div class="modal-actions">
          <button class="btn small" type="button" data-action="close-modal" ${m.busy ? "disabled" : ""}>Отмена</button>
          <button class="btn small primary" type="button" data-action="room-task-create-save" ${m.busy ? "disabled" : ""}>${m.busy ? "Создаём…" : "Создать задачу"}</button>
        </div>
      </div>
    </div>`;
}

export async function saveRoomTaskModal(): Promise<void> {
  const m = S.roomTaskModal;
  if (!m || m.busy) return;
  const input = (document.querySelector("[data-field=room-task-title]") || document.querySelector("#room-task-title")) as HTMLTextAreaElement | null;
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
  if (!window.confirm(`Удалить комнату «${name}»? Это действие уберёт её из списка.`)) return;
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
  const known = S.rooms.find(item => item.id === roomId)?.name || S.roomDetail?.room?.name || current || "";
  S.roomRenameModal = { roomId, name: known, busy: false, error: "" };
  hooks.renderModal();
}

export function roomRenameModalHtml(): string {
  const m = S.roomRenameModal;
  if (!m) return "";
  return `
    <div class="modal-backdrop">
      <div class="modal" data-modal="true">
        <div class="modal-head">
          <div><h2>Переименовать комнату</h2></div>
          <button class="icon-btn" type="button" data-action="close-modal" title="Закрыть">×</button>
        </div>
        <label class="field"><span>Название</span><input id="room-rename-name" data-field="room-rename-name" type="text" value="${esc(m.name)}" placeholder="Новое название" spellcheck="false"></label>
        ${m.error ? `<div class="error-box">${esc(m.error)}</div>` : ""}
        <div class="modal-actions">
          <button class="btn small" type="button" data-action="close-modal" ${m.busy ? "disabled" : ""}>Отмена</button>
          <button class="btn small primary" type="button" data-action="room-rename-save" ${m.busy ? "disabled" : ""}>${m.busy ? "Сохраняем…" : "Сохранить"}</button>
        </div>
      </div>
    </div>`;
}

export async function saveRoomRenameModal(): Promise<void> {
  const m = S.roomRenameModal;
  if (!m || m.busy) return;
  const input = (document.querySelector("[data-field=room-rename-name]") || document.querySelector("#room-rename-name")) as HTMLInputElement | null;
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
