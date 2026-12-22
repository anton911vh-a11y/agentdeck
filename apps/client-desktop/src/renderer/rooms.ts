import type {
  Room, RoomEvent, RoomInvitationView, RoomKnowledgeEntry, RoomMember, RoomMessage, RoomTeam, RoomTeamActor,
  RoomTeamCatalog, RoomTeamCatalogAgent, RoomTeamCatalogHost, RoomTeamCatalogUser, WorkspaceBrowseResult,
} from "../shared.ts";
import { api, esc, fmtDateTime, friendlyError, hooks, renderMarkdown, S, showToast, type RoomDetailState, type RoomDetailTab } from "./state.ts";

let roomRefreshTimer: number | undefined;

export function myRoomRole(room: Room | null | undefined): "owner" | "admin" | "member" | undefined {
  const uid = S.auth?.user?.id;
  if (!room || !uid) return undefined;
  if (room.ownerId === uid) return "owner";
  return room.members?.find(member => member.userId === uid)?.role;
}

export function canManageRoom(room: Room | null | undefined): boolean {
  const role = myRoomRole(room);
  return role === "owner" || role === "admin";
}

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

export function teamActorId(kind: RoomTeamActor["kind"], ref: { userId?: string; hostId?: string; agentId?: string }): string {
  if (kind === "user") return `user:${ref.userId ?? ""}`;
  if (kind === "host") return `host:${ref.hostId ?? ""}`;
  return `agent:${ref.hostId ?? ""}:${ref.agentId ?? ""}`;
}

function actorKindLabel(kind: RoomTeamActor["kind"]): string {
  return kind === "user" ? "Пользователь" : kind === "host" ? "Компьютер" : "Харнес";
}

function actorKindIcon(kind: RoomTeamActor["kind"]): string {
  return kind === "user" ? "👤" : kind === "host" ? "🖥" : "⚙";
}

function teamSummary(team: RoomTeam | null): string {
  const t = team;
  if (!t) return "Команда не собрана";
  const list = t.members || [];
  if (list.length) {
    const leader = list.find(member => member.id === t.leader || member.role === "leader");
    const users = list.filter(member => member.kind === "user").length;
    const hosts = list.filter(member => member.kind === "host").length;
    const agents = list.filter(member => member.kind === "agent").length;
    const parts: string[] = [];
    if (users) parts.push(plural(users, "пользователь", "пользователя", "пользователей"));
    if (hosts) parts.push(plural(hosts, "компьютер", "компьютера", "компьютеров"));
    if (agents) parts.push(plural(agents, "харнес", "харнеса", "харнесов"));
    return `${t.mode === "auto" ? "Авто" : "Ручной"}${leader ? ` · лидер: ${leader.label || leader.id}` : ""}${parts.length ? ` · ${parts.join(", ")}` : ""}`;
  }
  if (t.mode === "auto") {
    const experts = t.experts ? Object.entries(t.experts).map(([s, a]) => `${s} → ${a}`).join(", ") : "";
    return `Авто · старший: ${t.leader ?? "—"}${experts ? ` · эксперты: ${experts}` : ""}`;
  }
  const subs = Array.isArray(t.subordinates) ? t.subordinates.map(s => typeof s === "string" ? s : s.harness).join(", ") : "";
  return `Ручной · старший: ${t.leader ?? "—"}${subs ? ` · подчинённые: ${subs}` : ""}`;
}

function teamActorRow(actor: RoomTeamActor, leaderId: string | undefined): string {
  const isLeader = actor.id === leaderId || actor.role === "leader";
  return `
    <div class="agent-row">
      <div class="agent-icon">${actorKindIcon(actor.kind)}</div>
      <div class="agent-main">
        <div class="agent-name">${esc(actor.label || actor.id)}${isLeader ? ' <span class="pill blue">Лидер</span>' : ""}</div>
        <div class="agent-sub">${esc(actorKindLabel(actor.kind))}${actor.model ? ` · модель ${esc(actor.model)}` : ""}${actor.hostId && actor.kind === "agent" ? ` · компьютер ${esc(actor.hostId)}` : ""}</div>
      </div>
    </div>`;
}

function teamCardHtml(room: Room, team: RoomTeam | null, canManage: boolean): string {
  const members = team?.members || [];
  const list = members.length
    ? members.map(actor => teamActorRow(actor, team?.leader)).join("")
    : `<div class="muted small">Команда не собрана. Добавьте пользователей комнаты, их компьютеры или отдельные харнесы с моделями — и назначайте команде задачи.</div>`;
  return `
    <div class="card" style="margin-bottom:14px">
      <div class="card-head">
        <div>
          <h2 style="font-size:13px">Команда комнаты</h2>
          <p>${esc(teamSummary(team))}</p>
        </div>
        ${canManage ? `<button class="btn small primary" type="button" data-action="room-team-open" data-room="${esc(room.id)}">Настроить команду</button>` : ""}
      </div>
      <div class="stack">${list}</div>
    </div>`;
}

function memberRow(member: RoomMember, room: Room, isOwner: boolean, canManage: boolean): string {
  const nextRole = member.role === "admin" ? "member" : "admin";
  const toggleLabel = member.role === "admin" ? "Снять админа" : "Сделать админом";
  return `
    <div class="agent-row">
      <div class="agent-icon">${esc((member.displayName || member.email || "?").charAt(0).toUpperCase())}</div>
      <div class="agent-main">
        <div class="agent-name">${esc(member.displayName)} <span class="pill ${member.role === "owner" ? "blue" : member.role === "admin" ? "ok" : ""}">${esc(roleLabel(member.role))}</span></div>
        <div class="agent-sub">${esc(member.email)} · присоединился ${esc(fmtDateTime(member.joinedAt))}</div>
      </div>
      <div class="row" style="gap:6px">
        ${isOwner && member.userId !== room.ownerId
          ? `<button class="btn tiny" type="button" data-action="room-member-role" data-room="${esc(room.id)}" data-user="${esc(member.userId)}" data-role="${nextRole}">${toggleLabel}</button>`
          : ""}
        ${canManage && member.userId !== room.ownerId
          ? `<button class="btn tiny danger" type="button" data-action="room-remove-member" data-room="${esc(room.id)}" data-user="${esc(member.userId)}" data-name="${esc(member.displayName)}">Исключить</button>`
          : ""}
      </div>
    </div>`;
}

export function taskStatusLabel(status: string): string {
  return status === "done" ? "Готово"
    : status === "in_progress" ? "В работе"
    : status === "error" ? "Ошибка"
    : status === "cancelled" ? "Отменена"
    : "Открыта";
}

function taskStatusPill(status: string): string {
  return status === "done" ? "ok" : status === "in_progress" ? "warn" : status === "error" ? "err" : "";
}

function artifactFilename(artifact: string): string {
  return artifact.replace(/^knowledge\//, "");
}

export function taskRowHtml(
  task: Record<string, unknown>,
  roomId: string,
  subtasks: Record<string, unknown>[],
  canManage: boolean,
): string {
  const id = String(task.id ?? "");
  const title = String(task.title ?? task.text ?? "Задача");
  const status = String(task.status ?? "open");
  const assignee = String(task.assigneeName ?? task.assignee ?? task.claimedBy ?? "");
  const model = typeof task.model === "string" && task.model ? task.model : "";
  const summary = typeof task.summary === "string" && task.summary ? task.summary : "";
  const artifact = typeof task.artifact === "string" && task.artifact ? task.artifact : "";
  const outcome = String(task.outcome ?? status);
  const label = outcome === "error" && status === "done" ? "Есть ошибки" : taskStatusLabel(status);
  const pill = outcome === "error" && status === "done" ? "err" : taskStatusPill(status);
  const childRows = subtasks.map(sub => {
    const subStatus = String(sub.status ?? "open");
    const subAssignee = String(sub.assigneeName ?? sub.assignee ?? "");
    const subModel = typeof sub.model === "string" && sub.model ? sub.model : "";
    const subSummary = typeof sub.summary === "string" && sub.summary ? sub.summary : "";
    const subArtifact = typeof sub.artifact === "string" && sub.artifact ? sub.artifact : "";
    const attempts = typeof sub.attempts === "number" ? sub.attempts : 0;
    const maxAttempts = typeof sub.maxAttempts === "number" ? sub.maxAttempts : 0;
    return `
      <div class="agent-sub" style="margin-left:14px;margin-top:4px">
        <span class="pill ${taskStatusPill(subStatus)}">${esc(taskStatusLabel(subStatus))}</span>
        ${esc(String(sub.title ?? "Подзадача"))}
        ${subAssignee ? ` · ${esc(subAssignee)}` : ""}${subModel ? ` · ${esc(subModel)}` : ""}
        ${attempts ? ` · попытка ${attempts}${maxAttempts ? `/${maxAttempts}` : ""}` : ""}
        ${subArtifact ? ` · <button class="btn tiny" type="button" data-action="room-knowledge-open" data-room="${esc(roomId)}" data-file="${esc(artifactFilename(subArtifact))}">Отчёт</button>` : ""}
        ${subSummary && subStatus !== "open" ? `<div class="muted small">${esc(subSummary.slice(0, 200))}</div>` : ""}
      </div>`;
  }).join("");
  let actions = "";
  if (status === "in_progress") {
    actions = `
      <button class="btn tiny ok" type="button" data-action="room-task-finish" data-room="${esc(roomId)}" data-task="${esc(id)}">Завершить</button>
      <button class="btn tiny danger" type="button" data-action="room-task-cancel" data-room="${esc(roomId)}" data-task="${esc(id)}">Отменить</button>`;
  } else if (status === "done") {
    actions = artifact
      ? `<button class="btn tiny" type="button" data-action="room-knowledge-open" data-room="${esc(roomId)}" data-file="${esc(artifactFilename(artifact))}">Открыть отчёт</button>`
      : `<span class="pill ok">Готово</span>`;
  } else if (status === "error" || status === "cancelled") {
    actions = `
      ${canManage ? `<button class="btn tiny primary" type="button" data-action="room-task-retry" data-room="${esc(roomId)}" data-task="${esc(id)}">Повторить</button>` : ""}
      <button class="btn tiny" type="button" data-action="room-task-claim" data-room="${esc(roomId)}" data-task="${esc(id)}">Взять</button>`;
  } else {
    actions = `
      <button class="btn tiny" type="button" data-action="room-task-claim" data-room="${esc(roomId)}" data-task="${esc(id)}">Взять</button>
      ${canManage ? `<button class="btn tiny primary" type="button" data-action="room-task-dispatch" data-room="${esc(roomId)}" data-task="${esc(id)}" title="Лидер разложит задачу на подзадачи и запустит их">Запустить лидером</button>` : ""}`;
  }
  return `
    <div class="agent-row" style="align-items:flex-start">
      <div class="grow">
        <div class="agent-name">${esc(title)}</div>
        <div class="agent-sub">
          <span class="pill ${pill}">${esc(label)}</span>
          ${assignee ? ` · исполнитель ${esc(assignee)}` : ""}${model ? ` · ${esc(model)}` : ""}
        </div>
        ${summary ? `<div class="muted small" style="margin-top:3px">${esc(summary.slice(0, 400))}</div>` : ""}
        ${artifact ? `<div class="muted small mono" style="margin-top:2px">${esc(artifact)}</div>` : ""}
        ${childRows}
      </div>
      <div class="row" style="gap:6px;flex-wrap:wrap;justify-content:flex-end">${actions}</div>
    </div>`;
}

function knowledgeRow(entry: RoomKnowledgeEntry, roomId: string, canManage: boolean): string {
  const title = entry.title || entry.filename || "Запись";
  const body = entry.preview || "";
  const author = entry.source || "";
  const updated = entry.updatedAt ? fmtDateTime(new Date(entry.updatedAt).toISOString()) : "";
  return `
    <div class="agent-row" style="align-items:flex-start">
      <div class="grow">
        <div class="agent-name">${esc(title)}</div>
        ${body ? `<div class="muted small" style="margin-top:2px">${esc(body.slice(0, 260))}</div>` : ""}
        <div class="agent-sub">${[entry.filename, author, updated, entry.bytes ? `${entry.bytes} Б` : ""].filter(Boolean).map(esc).join(" · ")}</div>
      </div>
      <div class="row" style="gap:6px">
        <button class="btn tiny" type="button" data-action="room-knowledge-open" data-room="${esc(roomId)}" data-file="${esc(entry.filename)}">Открыть</button>
        ${canManage ? `<button class="btn tiny danger" type="button" data-action="room-knowledge-delete" data-room="${esc(roomId)}" data-file="${esc(entry.filename)}">Удалить</button>` : ""}
      </div>
    </div>`;
}

function eventLabel(type: string): string {
  const map: Record<string, string> = {
    "task.created": "Создана задача",
    "task.claimed": "Задача взята в работу",
    "task.done": "Задача завершена",
    "task.cancelled": "Задача отменена",
    "knowledge.published": "Опубликовано знание",
    "knowledge.deleted": "Удалено знание",
    "message.posted": "Сообщение в чате",
    "team.assigned": "Обновлена команда",
    "team.auto_elected": "Автовыбор лидера",
  };
  return map[type] || type;
}

function eventRow(event: RoomEvent): string {
  const when = fmtDateTime(new Date(event.ts).toISOString());
  const payload = event.payload || {};
  const detail = [
    typeof payload.title === "string" ? payload.title : "",
    typeof payload.filename === "string" ? payload.filename : "",
    typeof payload.preview === "string" ? payload.preview : "",
    typeof payload.summary === "string" ? payload.summary : "",
  ].filter(Boolean).join(" · ");
  return `
    <div class="agent-row">
      <div class="grow">
        <div class="agent-name">${esc(eventLabel(event.type))}${event.taskId ? ` <span class="pill">${esc(event.taskId)}</span>` : ""}</div>
        <div class="agent-sub">${esc(event.agent)} · ${esc(when)}${detail ? ` · ${esc(detail.slice(0, 180))}` : ""}</div>
      </div>
    </div>`;
}

function invitationCard(invitation: RoomInvitationView): string {
  return `
    <div class="host-card">
      <div class="host-head">
        <div class="host-icon"><svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M4 6h16v12H4z"/><path d="m4 7 8 6 8-6"/></svg></div>
        <div class="grow">
          <div class="host-title">${esc(invitation.roomName)}</div>
          <div class="host-meta">Пригласил: ${esc(invitation.invitedByName || invitation.invitedBy)}</div>
          <div class="host-meta mono" title="Путь к проекту">${esc(invitation.projectPath)}</div>
        </div>
      </div>
      <div class="host-actions">
        <button class="btn small primary" type="button" data-action="room-invitation-join" data-room="${esc(invitation.roomId)}">Присоединиться</button>
        <button class="btn small" type="button" data-action="room-invitation-decline" data-room="${esc(invitation.roomId)}">Отклонить</button>
      </div>
    </div>`;
}

export function renderRoomsView(): string {
  if (S.roomsLoading && !S.rooms.length && !S.roomInvitations.length) return '<div class="empty">Загружаем комнаты…</div>';
  const error = S.roomsError ? `<div class="error-box">${esc(S.roomsError)}</div>` : "";
  const invitations = S.roomInvitations.length
    ? `<h2 style="font-size:15px;margin:0 0 10px">Входящие приглашения</h2>
       <div class="hosts-grid" style="margin-bottom:18px">${S.roomInvitations.map(invitationCard).join("")}</div>`
    : "";
  if (!S.rooms.length && !S.roomsLoading) {
    return `${error}
      ${invitations}
      <div class="empty">
        <b>Комнат пока нет</b>
        Создайте комнату — это общее пространство, где участники и их агенты работают над одним проектом: вместе ведут задачи и знания.
        <div style="margin-top:14px"><button class="btn small primary" type="button" data-action="room-create-open">+ Создать комнату</button></div>
      </div>`;
  }
  return `${error}
    ${invitations}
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
        ${canManageRoom(room) ? `<button class="btn small" type="button" data-action="room-rename-open" data-room="${esc(room.id)}" data-name="${esc(room.name)}">Настройки</button>` : ""}
        ${room.ownerId === S.auth?.user?.id
          ? `<button class="btn small danger" type="button" data-action="room-delete-open" data-room="${esc(room.id)}" data-name="${esc(room.name)}">Удалить</button>`
          : `<button class="btn small" type="button" data-action="room-leave" data-room="${esc(room.id)}" data-name="${esc(room.name)}">Покинуть</button>`}
      </div>
    </div>`;
}

export async function loadRooms(showSpinner = false): Promise<void> {
  if (showSpinner) { S.roomsLoading = true; hooks.render(); }
  try {
    const [rooms, invitations] = await Promise.all([
      api.listRooms(),
      api.listRoomInvitations().catch(() => [] as RoomInvitationView[]),
    ]);
    S.rooms = rooms;
    S.roomInvitations = invitations;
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
        <label class="field"><span>Название</span><input id="room-name" data-field="room-name" type="text" value="${esc(m.name)}" placeholder="Например: Бэкенд проекта" spellcheck="false"></label>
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
  const prevTab = S.roomDetail?.room?.id === roomId ? S.roomDetail.tab : "chat";
  const prevFilter = S.roomDetail?.room?.id === roomId ? S.roomDetail.taskFilter : "all";
  const prevDraft = S.roomDetail?.room?.id === roomId ? S.roomDetail.messageDraft : "";
  const prevTrigger = S.roomDetail?.room?.id === roomId ? S.roomDetail.triggerLeader : false;
  const detail: RoomDetailState = {
    room: null, tab: prevTab, taskFilter: prevFilter, tasks: [], knowledge: [], messages: [], events: [],
    messageDraft: prevDraft, triggerLeader: prevTrigger, sending: false, team: null, loading: true, busy: false, error: "",
  };
  S.roomDetail = detail;
  S.selectedRoomId = roomId;
  hooks.render();
  try {
    const [room, team] = await Promise.all([
      api.getRoom(roomId),
      api.getRoomTeam(roomId).catch(() => null),
    ]);
    if (S.roomDetail !== detail) return;
    detail.room = room;
    detail.team = team;
    detail.loading = false;
    await api.connectRoomStream(roomId).catch(() => undefined);
    await refreshRoomSpace(roomId);
  } catch (error) {
    if (S.roomDetail === detail) {
      detail.loading = false;
      detail.error = friendlyError(error);
      hooks.render();
    }
  }
}

export function onRoomEvent(roomId: string): void {
  if (S.roomDetail?.room?.id !== roomId) return;
  if (roomRefreshTimer) window.clearTimeout(roomRefreshTimer);
  roomRefreshTimer = window.setTimeout(() => {
    roomRefreshTimer = undefined;
    void refreshRoomSpace(roomId, true);
  }, 250);
}

export function setRoomTab(tab: RoomDetailTab): void {
  if (!S.roomDetail) return;
  S.roomDetail.tab = tab;
  hooks.render();
}

export function setRoomTaskFilter(filter: "all" | "open" | "in_progress" | "done" | "error" | "cancelled"): void {
  if (!S.roomDetail) return;
  S.roomDetail.taskFilter = filter;
  hooks.render();
}

export async function refreshRoomSpace(roomId: string, includeMeta = false): Promise<void> {
  const detail = S.roomDetail;
  if (!detail || detail.room?.id !== roomId) return;
  try {
    const [tasksRaw, knowledgeRaw, messages, events, roomMeta] = await Promise.all([
      api.roomCommand(roomId, "rooms.tasks.list", {}) as Promise<{ tasks?: unknown[] } | unknown[]>,
      api.roomCommand(roomId, "rooms.knowledge.list", {}) as Promise<{ entries?: unknown[] } | unknown[]>,
      api.listRoomMessages(roomId, 100).catch(() => detail.messages),
      api.listRoomEvents(roomId, 100).catch(() => detail.events),
      includeMeta ? api.getRoom(roomId).catch(() => detail.room) : Promise.resolve(detail.room),
    ]);
    if (S.roomDetail !== detail || detail.room?.id !== roomId) return;
    if (roomMeta) {
      detail.room = roomMeta;
      detail.team = roomMeta.team ?? detail.team;
    }
    detail.tasks = Array.isArray(tasksRaw) ? tasksRaw : (tasksRaw?.tasks ?? []);
    detail.knowledge = Array.isArray(knowledgeRaw) ? knowledgeRaw : (knowledgeRaw?.entries ?? []);
    detail.messages = messages;
    detail.events = events;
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
  if (!room) {
    return `<div class="row" style="margin-bottom:12px"><button class="btn tiny" type="button" data-action="room-back">← Назад к комнатам</button></div>
      <div class="empty">${d.loading ? "Загружаем комнату…" : esc(d.error || "Комната не найдена")}</div>`;
  }
  const host = S.hosts.find(h => h.id === room.hostId);
  const isOwner = room.ownerId === S.auth?.user?.id;
  const canManage = canManageRoom(room);
  const tabs: Array<[RoomDetailTab, string]> = [
    ["chat", `Чат (${d.messages.length})`],
    ["team", `Команда (${room.members?.length ?? 0})`],
    ["knowledge", `Знания (${d.knowledge.length})`],
    ["tasks", `Выполнения (${d.tasks.length})`],
    ["events", `События (${d.events.length})`],
  ];
  const errBox = d.error ? `<div class="error-box" style="margin-bottom:10px">${esc(d.error)}</div>` : "";
  let body = "";
  if (d.tab === "chat") {
    const allTasks = d.tasks.map(t => t as Record<string, unknown>);
    const taskById = new Map<string, Record<string, unknown>>();
    for (const task of allTasks) {
      const id = String(task.id ?? "");
      if (id) taskById.set(id, task);
    }
    const renderInlineTask = (task: Record<string, unknown>): string => {
      const tid = String(task.id ?? "");
      const status = String(task.status ?? "open");
      const statusLabel = status === "done" ? "Готово" : status === "in_progress" ? "Выполняется" : status === "error" ? "Ошибка" : status === "cancelled" ? "Отменено" : "В очереди";
      const statusClass = status === "done" ? "ok" : status === "in_progress" ? "blue" : status === "error" ? "danger" : "";
      const title = String(task.title ?? tid);
      const summary = typeof task.summary === "string" && task.summary.trim() ? task.summary.trim() : "";
      const children = allTasks.filter(c => c.parentId === tid);
      const actions = canManage && status === "in_progress"
        ? `<button class="btn tiny danger" type="button" data-action="room-task-cancel" data-room="${esc(room.id)}" data-task="${esc(tid)}">Остановить</button>`
        : canManage && (status === "error" || status === "cancelled")
          ? `<button class="btn tiny" type="button" data-action="room-task-retry" data-room="${esc(room.id)}" data-task="${esc(tid)}">Повторить</button>`
          : "";
      return `
        <div class="card" style="padding:8px 10px;margin-top:6px;background:rgba(255,255,255,0.02)">
          <div class="row between" style="gap:8px;flex-wrap:wrap">
            <div class="row" style="gap:6px;min-width:0">
              <span class="pill ${statusClass}">${esc(statusLabel)}</span>
              <span class="small"><b>${esc(title)}</b></span>
              ${children.length ? `<span class="muted small">(${children.filter(c => c.status === "done").length}/${children.length} шаг.)</span>` : ""}
            </div>
            ${actions}
          </div>
          ${summary ? `<div class="muted small" style="margin-top:4px;white-space:pre-wrap">${esc(summary)}</div>` : ""}
        </div>`;
    };
    const shownTaskIds = new Set<string>();
    const msgs = d.messages.length
      ? d.messages.map((msg: RoomMessage) => {
          const badge = msg.kind === "agent" ? '<span class="pill blue">Агент</span>' : msg.kind === "system" ? '<span class="pill">Система</span>' : "";
          const task = msg.taskId ? taskById.get(msg.taskId) : undefined;
          if (task && msg.taskId) shownTaskIds.add(msg.taskId);
          const taskBadge = msg.taskId ? ` <span class="pill">${esc(msg.taskId)}</span>` : "";
          return `
            <div class="card" style="padding:10px 12px">
              <div class="row between" style="margin-bottom:4px">
                <div class="row" style="gap:6px"><b>${esc(msg.authorName)}</b>${badge}${taskBadge}</div>
                <span class="muted small">${esc(fmtDateTime(new Date(msg.createdAt).toISOString()))}</span>
              </div>
              <div style="white-space:pre-wrap;word-break:break-word">${renderMarkdown(msg.text)}</div>
              ${task ? renderInlineTask(task) : ""}
            </div>`;
        }).join("")
      : '<div class="muted small">Напишите команду в поле ниже: используйте <code>@лидер</code> или имя агента (например <code>@codex</code>), чтобы запустить работу прямо из чата.</div>';
    const activeTasks = allTasks.filter(t => !t.parentId && t.status === "in_progress" && !shownTaskIds.has(String(t.id ?? "")));
    const activeHtml = activeTasks.length
      ? `<div style="margin-top:8px"><div class="muted small" style="margin-bottom:4px">Выполняется сейчас</div>${activeTasks.map(renderInlineTask).join("")}</div>`
      : "";
    const agentChips = [...new Set(
      (room.team?.members ?? [])
        .filter(m => m.kind === "agent" && m.agentId)
        .map(m => String(m.agentId)),
    )];
    const mentionChips = canManage
      ? [`<button class="btn tiny" type="button" data-action="room-msg-chip" data-mention="@лидер">@лидер</button>`,
         ...agentChips.map(id => `<button class="btn tiny" type="button" data-action="room-msg-chip" data-mention="@${esc(id)}">@${esc(id)}</button>`)].join("")
      : "";
    body = `
      <div style="display:flex;flex-direction:column;height:calc(100vh - 270px);min-height:360px;gap:10px">
        <div class="stack" style="flex:1;overflow:auto;padding-right:4px">${msgs}${activeHtml}</div>
        <div class="card" style="padding:10px 12px;flex-shrink:0">
          ${canManage ? `
            <div class="row between" style="gap:8px;margin-bottom:8px;flex-wrap:wrap">
              <div class="row" style="gap:6px;flex-wrap:wrap">${mentionChips}</div>
              <button class="btn tiny ${d.triggerLeader ? "primary" : ""}" type="button" data-action="room-msg-toggle-command">${d.triggerLeader ? "Режим: команда агентам" : "Режим: сообщение"}</button>
            </div>` : ""}
          <textarea id="room-msg-input" rows="2" placeholder="${d.triggerLeader ? "Опишите команду для агентов… (Enter — отправить, Shift+Enter — перенос)" : "Сообщение или команда (@лидер, @агент)… (Enter — отправить)"}" spellcheck="false">${esc(d.messageDraft)}</textarea>
          <div class="row between" style="margin-top:8px">
            <span class="muted small">${canManage ? "Команды выполняются прямо из чата — без создания задач вручную" : "Участник: сообщения видны всей комнате"}</span>
            <button class="btn small primary" type="button" data-action="room-msg-send" data-room="${esc(room.id)}" ${d.sending ? "disabled" : ""}>${d.sending ? "Отправка…" : d.triggerLeader ? "Выполнить" : "Отправить"}</button>
          </div>
        </div>
      </div>`;
  } else if (d.tab === "tasks") {
    const allTasks = d.tasks.map(t => t as Record<string, unknown>);
    const topTasks = allTasks.filter(task => !task.parentId);
    const filtered = d.taskFilter === "all" ? topTasks : topTasks.filter(task => String(task.status ?? "open") === d.taskFilter);
    const filters: Array<[typeof d.taskFilter, string]> = [
      ["all", "Все"], ["open", "Открытые"], ["in_progress", "В работе"], ["done", "Готово"], ["error", "Ошибки"], ["cancelled", "Отменены"],
    ];
    const tasksHtml = filtered
      .map(task => taskRowHtml(task, room.id, allTasks.filter(child => child.parentId === task.id), canManage))
      .join("");
    body = `
      <div class="card">
        <div class="card-head">
          <div class="row" style="gap:6px;flex-wrap:wrap">
            ${filters.map(([key, label]) => `<button class="btn tiny ${d.taskFilter === key ? "primary" : ""}" type="button" data-action="room-task-filter" data-filter="${key}">${label}</button>`).join("")}
          </div>
          <button class="btn small primary" type="button" data-action="room-task-create-open" data-room="${esc(room.id)}">+ Задача</button>
        </div>
        <div class="stack">${tasksHtml || '<div class="muted small">Нет задач по выбранному фильтру</div>'}</div>
      </div>`;
  } else if (d.tab === "team") {
    const members = room.members?.map(m => memberRow(m, room, isOwner, canManage)).join("") ?? "";
    const ownHostsHtml = S.hosts.length
      ? `<div class="card" style="margin-bottom:14px">
          <div class="card-head"><div><h2 style="font-size:13px">Ваши компьютеры в комнате</h2>
          <p>Управляйте разрешением на использование ваших компьютеров в этой комнате.</p></div></div>
          <div class="stack">
            ${S.hosts.map(item => {
              const isPrimary = item.id === room.hostId;
              const consented = Boolean(room.hostConsents?.[item.id]) || isPrimary;
              return `<div class="row between" style="padding:4px 0">
                <div><b>${esc(item.name)}</b> <span class="pill ${consented ? "ok" : ""}">${isPrimary ? "Основной" : consented ? "Разрешён" : "Не разрешён"}</span></div>
                ${isPrimary
                  ? '<span class="muted small">Ведущий хост</span>'
                  : consented
                    ? `<button class="btn tiny danger" type="button" data-action="room-disable-host" data-room="${esc(room.id)}" data-host="${esc(item.id)}">Отозвать</button>`
                    : `<button class="btn tiny" type="button" data-action="room-enable-host" data-room="${esc(room.id)}" data-host="${esc(item.id)}">Разрешить компьютер</button>`}
              </div>`;
            }).join("")}
          </div>
        </div>`
      : "";
    body = `
      ${teamCardHtml(room, d.team ?? room.team, canManage)}
      ${ownHostsHtml}
      <div class="card">
        <div class="card-head">
          <div><h2 style="font-size:13px">Участники</h2><p>${plural(room.members?.length ?? 0, "участник", "участника", "участников")}</p></div>
          ${canManage ? `<button class="btn small" type="button" data-action="room-invite" data-room="${esc(room.id)}">+ Пригласить</button>` : ""}
        </div>
        <div class="stack">${members || '<div class="muted small">Нет участников</div>'}</div>
      </div>`;
  } else if (d.tab === "knowledge") {
    const knowledgeHtml = d.knowledge.map(item => knowledgeRow(item as RoomKnowledgeEntry, room.id, canManage)).join("");
    body = `
      <div class="card">
        <div class="card-head">
          <div><h2 style="font-size:13px">База знаний</h2><p>${plural(d.knowledge.length, "запись", "записи", "записей")}</p></div>
          <button class="btn small primary" type="button" data-action="room-knowledge-create-open" data-room="${esc(room.id)}">+ Новая заметка</button>
        </div>
        <div class="stack">${knowledgeHtml || '<div class="muted small">Пока нет общих заметок команды</div>'}</div>
      </div>`;
  } else {
    const eventsHtml = d.events.map(eventRow).join("");
    body = `
      <div class="card">
        <div class="card-head"><div><h2 style="font-size:13px">Журнал событий</h2><p>${plural(d.events.length, "событие", "события", "событий")}</p></div></div>
        <div class="stack">${eventsHtml || '<div class="muted small">Событий пока нет</div>'}</div>
      </div>`;
  }
  return `
    <div class="row between" style="margin:14px 0">
      <button class="btn tiny" type="button" data-action="room-back">← Назад к комнатам</button>
      <div class="row">
        <button class="btn tiny" type="button" data-action="room-space-refresh" data-room="${esc(room.id)}">Обновить</button>
        ${canManage ? `<button class="btn tiny" type="button" data-action="room-rename-open" data-room="${esc(room.id)}" data-name="${esc(room.name)}">Настройки</button>` : ""}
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
    <div class="tabs" style="margin-bottom:14px;flex-wrap:wrap">
      ${tabs.map(([id, label]) => `<button type="button" class="${d.tab === id ? "active" : ""}" data-action="room-tab" data-tab="${id}">${esc(label)}</button>`).join("")}
    </div>
    ${errBox}
    ${body}`;
}

export function openInviteModal(roomId: string): void {
  if (!roomId) return;
  const isAdmin = S.auth?.user?.role === "admin";
  const modal: import("./state.ts").RoomInviteModalState = {
    roomId,
    value: "",
    query: "",
    users: [],
    loadingUsers: isAdmin,
    usersError: "",
    busy: false,
    error: "",
  };
  S.roomInviteModal = modal;
  hooks.renderModal();
  if (isAdmin) {
    void api.listAdminUsers()
      .then(users => {
        if (S.roomInviteModal !== modal) return;
        modal.users = users;
        modal.loadingUsers = false;
        hooks.renderModal();
      })
      .catch(error => {
        if (S.roomInviteModal !== modal) return;
        modal.loadingUsers = false;
        modal.usersError = friendlyError(error);
        hooks.renderModal();
      });
  }
}

export function setInviteQuery(query: string): void {
  if (!S.roomInviteModal) return;
  S.roomInviteModal.query = query;
  hooks.renderModal();
  const input = document.getElementById("room-invite-search") as HTMLInputElement | null;
  if (input) {
    input.focus();
    const len = input.value.length;
    input.setSelectionRange(len, len);
  }
}

export function roomInviteModalHtml(): string {
  const m = S.roomInviteModal;
  if (!m) return "";
  const isAdmin = S.auth?.user?.role === "admin";
  const room = S.roomDetail?.room?.id === m.roomId ? S.roomDetail.room : S.rooms.find(r => r.id === m.roomId);
  const memberIds = new Set((room?.members ?? []).map(member => member.userId));
  const selfId = S.auth?.user?.id;
  const q = m.query.trim().toLowerCase();
  const candidates = m.users.filter(u => {
    if (u.id === selfId || memberIds.has(u.id)) return false;
    if (!q) return true;
    return (u.displayName || "").toLowerCase().includes(q) || (u.email || "").toLowerCase().includes(q);
  });
  const listHtml = isAdmin
    ? `<div style="margin-bottom:12px">
        <div class="row between" style="margin-bottom:6px"><span class="small"><b>Пользователи сервера</b></span><span class="muted small">${candidates.length}</span></div>
        <input id="room-invite-search" data-field="room-invite-search" type="text" value="${esc(m.query)}" placeholder="Поиск по имени или email…" spellcheck="false" autocomplete="off" style="margin-bottom:8px">
        ${m.loadingUsers
          ? '<div class="muted small">Загружаем список пользователей…</div>'
          : m.usersError
            ? `<div class="error-box" style="margin-bottom:8px">${esc(m.usersError)}</div>`
            : candidates.length
              ? `<div class="stack" style="max-height:220px;overflow:auto;gap:6px">
                  ${candidates.map(u => `
                    <div class="row between" style="padding:8px 10px;border:1px solid var(--border);border-radius:10px;gap:8px">
                      <div style="min-width:0">
                        <div class="row" style="gap:6px"><b>${esc(u.displayName || u.email)}</b>${u.role === "admin" ? '<span class="pill blue">Админ</span>' : ""}</div>
                        <div class="muted small" style="overflow:hidden;text-overflow:ellipsis">${esc(u.email)} · ${plural(u.hostCount ?? 0, "компьютер", "компьютера", "компьютеров")}</div>
                      </div>
                      <button class="btn tiny primary" type="button" data-action="room-invite-pick" data-user="${esc(u.id)}" data-label="${esc(u.displayName || u.email)}" ${m.busy ? "disabled" : ""}>Пригласить</button>
                    </div>`).join("")}
                </div>`
              : `<div class="muted small">${q ? "Никто не найден по запросу." : "Все зарегистрированные пользователи уже в комнате."}</div>`}
      </div>`
    : "";
  return `
    <div class="modal-backdrop">
      <div class="modal" data-modal="true">
        <div class="modal-head">
          <div><h2>Пригласить участника</h2><p>${isAdmin ? "Выберите пользователя из списка сервера или введите email вручную." : "Введите email или ID пользователя, который зарегистрирован в AgentDeck."}</p></div>
          <button class="icon-btn" type="button" data-action="close-modal" title="Закрыть">×</button>
        </div>
        ${listHtml}
        <label class="field"><span>${isAdmin ? "Или по email / ID" : "Email или ID пользователя"}</span><input id="room-invite-user" data-field="room-invite-user" type="text" value="${esc(m.value)}" placeholder="user@example.com" spellcheck="false" autocomplete="off"></label>
        ${m.error ? `<div class="error-box">${esc(m.error)}</div>` : ""}
        <div class="modal-actions">
          <button class="btn small" type="button" data-action="close-modal" ${m.busy ? "disabled" : ""}>Отмена</button>
          <button class="btn small primary" type="button" data-action="room-invite-save" ${m.busy ? "disabled" : ""}>${m.busy ? "Приглашаем…" : "Пригласить"}</button>
        </div>
      </div>
    </div>`;
}

export async function inviteUserById(userId: string, label?: string): Promise<void> {
  const m = S.roomInviteModal;
  if (!m || m.busy || !userId) return;
  m.busy = true;
  m.error = "";
  hooks.renderModal();
  try {
    await api.inviteRoomMember(m.roomId, userId);
    if (S.roomInviteModal === m) S.roomInviteModal = null;
    hooks.renderModal();
    showToast(`Приглашение отправлено ${label || userId}`);
    if (S.roomDetail?.room?.id === m.roomId) await openRoom(m.roomId);
  } catch (error) {
    if (S.roomInviteModal === m) {
      m.busy = false;
      m.error = friendlyError(error);
      hooks.renderModal();
    }
  }
}

export async function saveInviteModal(): Promise<void> {
  const m = S.roomInviteModal;
  if (!m || m.busy) return;
  const input = (document.querySelector("[data-field=room-invite-user]") || document.querySelector("#room-invite-user")) as HTMLInputElement | null;
  m.value = (input?.value ?? m.value).trim();
  if (!m.value) { m.error = "Укажите email или ID пользователя"; hooks.renderModal(); return; }
  await inviteUserById(m.value, m.value);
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
  const room = S.roomDetail?.room?.id === roomId ? S.roomDetail.room : S.rooms.find(item => item.id === roomId);
  S.roomTaskModal = { roomId, title: "", prompt: "", assignee: "", dispatch: canManageRoom(room), busy: false, error: "" };
  hooks.renderModal();
}

function roomTeamMembers(roomId: string): RoomTeamActor[] {
  const detail = S.roomDetail?.room?.id === roomId ? S.roomDetail : null;
  const room = detail?.room || S.rooms.find(item => item.id === roomId);
  const team = detail?.team || room?.team || null;
  return team?.members || [];
}

export function roomTaskModalHtml(): string {
  const m = S.roomTaskModal;
  if (!m) return "";
  const room = S.roomDetail?.room?.id === m.roomId ? S.roomDetail.room : S.rooms.find(item => item.id === m.roomId);
  const canManage = canManageRoom(room);
  return `
    <div class="modal-backdrop">
      <div class="modal" data-modal="true">
        <div class="modal-head">
          <div><h2>Новая задача</h2><p>Опишите, что нужно сделать команде в рамках комнаты.</p></div>
          <button class="icon-btn" type="button" data-action="close-modal" title="Закрыть">×</button>
        </div>
        <label class="field"><span>Название задачи</span><input id="room-task-title" data-field="room-task-title" type="text" value="${esc(m.title)}" placeholder="Например: Обновить документацию API" spellcheck="false"></label>
        <label class="field"><span>Подробности / промпт (необязательно)</span><textarea id="room-task-prompt" data-field="room-task-prompt" rows="4" spellcheck="false">${esc(m.prompt)}</textarea></label>
        ${(() => {
          const members = roomTeamMembers(m.roomId);
          if (!members.length) return "";
          const options = members.map(actor => `<option value="${esc(actor.id)}" ${actor.id === m.assignee ? "selected" : ""}>${esc(actor.label || actor.id)}${actor.model ? ` · ${esc(actor.model)}` : ""}</option>`).join("");
          return `<label class="field"><span>Исполнитель из команды</span>
            <select id="room-task-assignee" data-field="room-task-assignee" data-change="room-task-assignee">
              <option value="">Автоматически</option>${options}
            </select></label>`;
        })()}
        ${canManage ? `<label class="row" style="gap:6px;margin-bottom:10px;cursor:pointer"><input id="room-task-dispatch" type="checkbox" ${m.dispatch ? "checked" : ""} data-change="room-task-dispatch"><span class="small">Сразу запустить через лидера команды</span></label>` : ""}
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
  const titleEl = (document.querySelector("[data-field=room-task-title]") || document.querySelector("#room-task-title")) as HTMLInputElement | null;
  const promptEl = (document.querySelector("[data-field=room-task-prompt]") || document.querySelector("#room-task-prompt")) as HTMLTextAreaElement | null;
  const assigneeSelect = (document.querySelector("[data-field=room-task-assignee]") || document.querySelector("#room-task-assignee")) as HTMLSelectElement | null;
  const dispatchEl = document.querySelector("#room-task-dispatch") as HTMLInputElement | null;
  m.title = (titleEl?.value ?? m.title).trim();
  m.prompt = (promptEl?.value ?? m.prompt).trim();
  if (assigneeSelect) m.assignee = assigneeSelect.value;
  if (dispatchEl) m.dispatch = dispatchEl.checked;
  if (!m.title) { m.error = "Введите название задачи"; hooks.renderModal(); return; }
  m.busy = true;
  m.error = "";
  hooks.renderModal();
  try {
    await api.roomCommand(m.roomId, "rooms.tasks.create", {
      title: m.title,
      ...(m.prompt ? { prompt: m.prompt } : {}),
      ...(m.assignee ? { assignee: m.assignee } : {}),
      dispatch: dispatchEl ? m.dispatch : false,
    });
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
    await api.roomCommand(roomId, "rooms.tasks.claim", { taskId });
    showToast("Задача взята");
    await refreshRoomSpace(roomId);
  } catch (error) {
    showToast(friendlyError(error), true);
  }
}

export async function finishRoomTask(roomId: string, taskId: string): Promise<void> {
  try {
    await api.roomCommand(roomId, "rooms.tasks.finish", { taskId, outcome: "done" });
    showToast("Задача завершена");
    await refreshRoomSpace(roomId);
  } catch (error) {
    showToast(friendlyError(error), true);
  }
}

export async function cancelRoomTask(roomId: string, taskId: string): Promise<void> {
  try {
    await api.roomCommand(roomId, "rooms.tasks.cancel", { taskId });
    showToast("Задача отменена");
    await refreshRoomSpace(roomId);
  } catch (error) {
    showToast(friendlyError(error), true);
  }
}

export async function retryRoomTask(roomId: string, taskId: string): Promise<void> {
  try {
    await api.roomCommand(roomId, "rooms.tasks.retry", { taskId });
    showToast("Задача перезапущена лидером");
    await refreshRoomSpace(roomId);
  } catch (error) {
    showToast(friendlyError(error), true);
  }
}

export function insertRoomMention(mention: string): void {
  const d = S.roomDetail;
  if (!d || !mention) return;
  const prefix = `${mention} `;
  const current = d.messageDraft ?? "";
  if (!current.startsWith(prefix)) {
    d.messageDraft = current ? `${prefix}${current}` : prefix;
  }
  hooks.render();
  const input = document.getElementById("room-msg-input") as HTMLTextAreaElement | null;
  if (input) {
    input.focus();
    const len = input.value.length;
    input.setSelectionRange(len, len);
  }
}

export function toggleRoomCommandMode(): void {
  const d = S.roomDetail;
  if (!d) return;
  d.triggerLeader = !d.triggerLeader;
  hooks.render();
  const input = document.getElementById("room-msg-input") as HTMLTextAreaElement | null;
  if (input) input.focus();
}

export async function sendRoomMessage(roomId: string): Promise<void> {
  const d = S.roomDetail;
  if (!d || d.room?.id !== roomId || d.sending) return;
  const input = document.getElementById("room-msg-input") as HTMLTextAreaElement | null;
  const text = (input?.value ?? d.messageDraft).trim();
  if (!text) return;
  const triggerLeader = canManageRoom(d.room) && d.triggerLeader;
  d.sending = true;
  hooks.render();
  try {
    await api.postRoomMessage(roomId, { text, ...(triggerLeader ? { triggerLeader: true } : {}) });
    d.messageDraft = "";
    d.triggerLeader = false;
    await refreshRoomSpace(roomId);
  } catch (error) {
    showToast(friendlyError(error), true);
  } finally {
    if (S.roomDetail === d) {
      d.sending = false;
      hooks.render();
    }
  }
}

export async function openRoomKnowledgeModal(roomId: string, filename: string): Promise<void> {
  const modal = {
    mode: "view" as const, roomId, filename, title: filename, content: "", source: "", updatedAt: 0,
    loading: true, busy: false, error: "",
  };
  S.roomKnowledgeModal = modal;
  hooks.renderModal();
  try {
    const doc = await api.readRoomKnowledge(roomId, filename);
    if (S.roomKnowledgeModal !== modal) return;
    modal.loading = false;
    modal.title = doc.title || doc.filename;
    modal.content = doc.content;
    modal.source = doc.source;
    modal.updatedAt = doc.updatedAt;
    hooks.renderModal();
  } catch (error) {
    if (S.roomKnowledgeModal !== modal) return;
    modal.loading = false;
    modal.error = friendlyError(error);
    hooks.renderModal();
  }
}

export function openCreateKnowledgeModal(roomId: string): void {
  S.roomKnowledgeModal = {
    mode: "create", roomId, filename: "", title: "", content: "", source: "", updatedAt: 0,
    loading: false, busy: false, error: "",
  };
  hooks.renderModal();
}

export function roomKnowledgeModalHtml(): string {
  const m = S.roomKnowledgeModal;
  if (!m) return "";
  if (m.mode === "create") {
    return `
      <div class="modal-backdrop">
        <div class="modal wide" data-modal="true">
          <div class="modal-head">
            <div><h2>Новая заметка</h2><p>Сохранится в базе знаний комнаты и будет доступна агентам.</p></div>
            <button class="icon-btn" type="button" data-action="close-modal" title="Закрыть">×</button>
          </div>
          <label class="field"><span>Заголовок</span><input id="room-kb-title" type="text" value="${esc(m.title)}" placeholder="Например: Архитектурное решение" spellcheck="false"></label>
          <label class="field"><span>Текст (Markdown)</span><textarea id="room-kb-content" rows="10" spellcheck="false">${esc(m.content)}</textarea></label>
          ${m.error ? `<div class="error-box">${esc(m.error)}</div>` : ""}
          <div class="modal-actions">
            <button class="btn small" type="button" data-action="close-modal" ${m.busy ? "disabled" : ""}>Отмена</button>
            <button class="btn small primary" type="button" data-action="room-knowledge-save" ${m.busy ? "disabled" : ""}>${m.busy ? "Сохраняем…" : "Сохранить"}</button>
          </div>
        </div>
      </div>`;
  }
  const canDelete = canManageRoom(S.roomDetail?.room);
  return `
    <div class="modal-backdrop">
      <div class="modal wide" data-modal="true">
        <div class="modal-head">
          <div>
            <h2>${esc(m.title)}</h2>
            <p>${[m.filename, m.source, m.updatedAt ? fmtDateTime(new Date(m.updatedAt).toISOString()) : ""].filter(Boolean).map(esc).join(" · ")}</p>
          </div>
          <button class="icon-btn" type="button" data-action="close-modal" title="Закрыть">×</button>
        </div>
        ${m.loading ? '<div class="muted small">Загружаем документ…</div>' : m.error ? `<div class="error-box">${esc(m.error)}</div>` : `<pre class="code-block" style="max-height:440px;overflow:auto;white-space:pre-wrap" id="room-kb-body">${esc(m.content)}</pre>`}
        <div class="modal-actions">
          ${canDelete && !m.loading && !m.error ? `<button class="btn small danger" type="button" data-action="room-knowledge-delete" data-room="${esc(m.roomId)}" data-file="${esc(m.filename)}">Удалить</button>` : ""}
          ${!m.loading && !m.error ? `<button class="btn small" type="button" data-action="copy-text" data-copy-id="room-kb-body">Копировать</button>` : ""}
          <button class="btn small primary" type="button" data-action="close-modal">Закрыть</button>
        </div>
      </div>
    </div>`;
}

export async function saveRoomKnowledgeModal(): Promise<void> {
  const m = S.roomKnowledgeModal;
  if (!m || m.busy || m.mode !== "create") return;
  const titleEl = document.getElementById("room-kb-title") as HTMLInputElement | null;
  const contentEl = document.getElementById("room-kb-content") as HTMLTextAreaElement | null;
  m.title = (titleEl?.value ?? m.title).trim();
  m.content = (contentEl?.value ?? m.content);
  if (!m.title && !m.content.trim()) { m.error = "Укажите заголовок или текст"; hooks.renderModal(); return; }
  m.busy = true;
  m.error = "";
  hooks.renderModal();
  try {
    await api.publishRoomKnowledge(m.roomId, { title: m.title || undefined, content: m.content });
    if (S.roomKnowledgeModal === m) S.roomKnowledgeModal = null;
    hooks.renderModal();
    showToast("Заметка сохранена");
    await refreshRoomSpace(m.roomId);
  } catch (error) {
    if (S.roomKnowledgeModal === m) {
      m.busy = false;
      m.error = friendlyError(error);
      hooks.renderModal();
    }
  }
}

export async function deleteRoomKnowledge(roomId: string, filename: string): Promise<void> {
  if (!window.confirm(`Удалить заметку «${filename}»?`)) return;
  try {
    await api.deleteRoomKnowledge(roomId, filename);
    if (S.roomKnowledgeModal?.filename === filename) {
      S.roomKnowledgeModal = null;
      hooks.renderModal();
    }
    showToast("Заметка удалена");
    await refreshRoomSpace(roomId);
  } catch (error) {
    showToast(friendlyError(error), true);
  }
}

/** Hand an open room task to the leader engine: it splits it into subtasks, runs and merges them. */
export async function dispatchRoomTask(roomId: string, taskId: string): Promise<void> {
  try {
    const result = await api.roomCommand(roomId, "rooms.tasks.dispatch", { taskId }) as {
      started?: boolean; reason?: string; subtasks?: unknown[];
    } | undefined;
    if (result && result.started === false) {
      showToast(result.reason === "no-executors"
        ? "В команде нет исполнителей, которые могут запускать задачи"
        : "Лидер не смог запустить задачу", true);
    } else {
      const count = Array.isArray(result?.subtasks) ? result!.subtasks.length : 0;
      showToast(count ? `Лидер запустил подзадач: ${count}` : "Задача передана лидеру");
    }
    await refreshRoomSpace(roomId);
  } catch (error) {
    showToast(friendlyError(error), true);
  }
}

export async function joinInvitation(roomId: string): Promise<void> {
  try {
    const room = await api.joinRoom(roomId);
    showToast(`Вы присоединились к комнате «${room.name}»`);
    await loadRooms();
    await openRoom(room.id);
  } catch (error) {
    showToast(friendlyError(error), true);
  }
}

export async function declineInvitation(roomId: string): Promise<void> {
  try {
    await api.declineRoomInvitation(roomId);
    showToast("Приглашение отклонено");
    await loadRooms();
  } catch (error) {
    showToast(friendlyError(error), true);
  }
}

export async function enableRoomHost(roomId: string, hostId: string): Promise<void> {
  try {
    const room = await api.enableRoomHost(roomId, hostId);
    if (S.roomDetail?.room?.id === roomId) S.roomDetail.room = room;
    showToast("Компьютер разрешён для комнаты");
    if (S.roomTeamModal?.roomId === roomId) await loadRoomTeamCatalog();
    hooks.render();
  } catch (error) {
    showToast(friendlyError(error), true);
  }
}

export async function disableRoomHost(roomId: string, hostId: string): Promise<void> {
  if (!window.confirm("Отозвать разрешение? Компьютер и его агенты будут убраны из команды комнаты.")) return;
  try {
    const room = await api.disableRoomHost(roomId, hostId);
    if (S.roomDetail?.room?.id === roomId) {
      S.roomDetail.room = room;
      S.roomDetail.team = room.team;
    }
    showToast("Разрешение отозвано");
    if (S.roomTeamModal?.roomId === roomId) await loadRoomTeamCatalog();
    hooks.render();
  } catch (error) {
    showToast(friendlyError(error), true);
  }
}

export async function setMemberRole(roomId: string, userId: string, role: "admin" | "member"): Promise<void> {
  try {
    const room = await api.setRoomMemberRole(roomId, userId, role);
    if (S.roomDetail?.room?.id === roomId) S.roomDetail.room = room;
    showToast(role === "admin" ? "Участник назначен администратором" : "Права администратора сняты");
    hooks.render();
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
  const known = S.roomDetail?.room?.id === roomId ? S.roomDetail.room : S.rooms.find(item => item.id === roomId);
  S.roomRenameModal = {
    roomId,
    name: known?.name || current || "",
    projectPath: known?.projectPath || "",
    busy: false,
    error: "",
  };
  hooks.renderModal();
}

export function roomRenameModalHtml(): string {
  const m = S.roomRenameModal;
  if (!m) return "";
  return `
    <div class="modal-backdrop">
      <div class="modal" data-modal="true">
        <div class="modal-head">
          <div><h2>Настройки комнаты</h2></div>
          <button class="icon-btn" type="button" data-action="close-modal" title="Закрыть">×</button>
        </div>
        <label class="field"><span>Название</span><input id="room-rename-name" data-field="room-rename-name" type="text" value="${esc(m.name)}" placeholder="Новое название" spellcheck="false"></label>
        <label class="field"><span>Папка проекта</span><input id="room-rename-path" data-field="room-rename-path" type="text" value="${esc(m.projectPath)}" placeholder="/path/to/project" spellcheck="false"></label>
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
  const nameInput = (document.querySelector("[data-field=room-rename-name]") || document.querySelector("#room-rename-name")) as HTMLInputElement | null;
  const pathInput = (document.querySelector("[data-field=room-rename-path]") || document.querySelector("#room-rename-path")) as HTMLInputElement | null;
  m.name = (nameInput?.value ?? m.name).trim();
  m.projectPath = (pathInput?.value ?? m.projectPath).trim();
  if (!m.name) { m.error = "Укажите название"; hooks.renderModal(); return; }
  if (!m.projectPath) { m.error = "Укажите путь к папке проекта"; hooks.renderModal(); return; }
  m.busy = true;
  m.error = "";
  hooks.renderModal();
  try {
    await api.updateRoom(m.roomId, { name: m.name, projectPath: m.projectPath });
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
  if (roomRefreshTimer) {
    window.clearTimeout(roomRefreshTimer);
    roomRefreshTimer = undefined;
  }
  void api.disconnectRoomStream().catch(() => undefined);
  S.selectedRoomId = "";
  S.roomDetail = null;
  hooks.render();
}

/* ------------------------------------------------------------------ */
/* Room team editor: users, their computers and harnesses with models  */
/* ------------------------------------------------------------------ */

function catalogAgent(catalog: RoomTeamCatalog | null, hostId: string, agentId: string):
  { user: RoomTeamCatalogUser; host: RoomTeamCatalogHost; agent: RoomTeamCatalogAgent } | null {
  if (!catalog) return null;
  for (const user of catalog.users) {
    for (const host of user.hosts) {
      if (host.id !== hostId) continue;
      const agent = host.agents.find(item => item.id === agentId);
      if (agent) return { user, host, agent };
    }
  }
  return null;
}

function catalogHost(catalog: RoomTeamCatalog | null, hostId: string):
  { user: RoomTeamCatalogUser; host: RoomTeamCatalogHost } | null {
  if (!catalog) return null;
  for (const user of catalog.users) {
    const host = user.hosts.find(item => item.id === hostId);
    if (host) return { user, host };
  }
  return null;
}

function catalogUser(catalog: RoomTeamCatalog | null, userId: string): RoomTeamCatalogUser | null {
  return catalog?.users.find(item => item.id === userId) || null;
}

function enrichTeamActor(actor: RoomTeamActor, catalog: RoomTeamCatalog | null): RoomTeamActor {
  if (actor.kind === "user") {
    const user = catalogUser(catalog, actor.userId || actor.id.replace(/^user:/, ""));
    return user ? { ...actor, label: user.displayName, userId: user.id } : actor;
  }
  if (actor.kind === "host") {
    const found = catalogHost(catalog, actor.hostId || actor.id.replace(/^host:/, ""));
    return found ? { ...actor, label: found.host.name, userId: found.user.id } : actor;
  }
  const found = catalogAgent(catalog, actor.hostId || "", actor.agentId || "");
  if (!found) return actor;
  const defaultModel = found.agent.defaultModel || found.agent.models[0];
  return {
    ...actor,
    label: `${found.agent.name} · ${found.host.name}`,
    userId: found.user.id,
    ...(actor.model ? {} : defaultModel ? { model: defaultModel } : {}),
  };
}

export function openRoomTeamModal(roomId: string): void {
  if (!roomId) return;
  const detail = S.roomDetail?.room?.id === roomId ? S.roomDetail : null;
  const room = detail?.room || S.rooms.find(item => item.id === roomId);
  const team = detail?.team || room?.team || null;
  S.roomTeamModal = {
    roomId,
    roomName: room?.name || "Комната",
    catalog: null,
    loading: true,
    busy: false,
    error: "",
    mode: team?.mode === "auto" ? "auto" : "manual",
    leader: team?.leader || "",
    members: (team?.members || []).map(actor => ({ ...actor })),
  };
  hooks.renderModal();
  void loadRoomTeamCatalog();
}

async function loadRoomTeamCatalog(): Promise<void> {
  const m = S.roomTeamModal;
  if (!m) return;
  try {
    const catalog = await api.getRoomCatalog(m.roomId);
    if (S.roomTeamModal !== m) return;
    m.catalog = catalog;
    m.loading = false;
    m.members = m.members.map(actor => enrichTeamActor(actor, catalog));
    // Drop stale refs that are no longer part of the room catalog.
    m.members = m.members.filter(actor => teamActorExists(catalog, actor));
    if (m.leader && !m.members.some(actor => actor.id === m.leader)) m.leader = "";
  } catch (error) {
    if (S.roomTeamModal !== m) return;
    m.loading = false;
    m.error = friendlyError(error);
  }
  hooks.renderModal();
}

function teamActorExists(catalog: RoomTeamCatalog | null, actor: RoomTeamActor): boolean {
  if (!catalog) return true;
  if (actor.kind === "user") return Boolean(catalogUser(catalog, actor.userId || actor.id.replace(/^user:/, "")));
  if (actor.kind === "host") return Boolean(catalogHost(catalog, actor.hostId || actor.id.replace(/^host:/, "")));
  return Boolean(catalogAgent(catalog, actor.hostId || "", actor.agentId || ""));
}

export function toggleTeamActor(kind: RoomTeamActor["kind"], ref: { userId?: string; hostId?: string; agentId?: string }): void {
  const m = S.roomTeamModal;
  if (!m || !m.catalog) return;
  const id = teamActorId(kind, ref);
  const existing = m.members.findIndex(actor => actor.id === id);
  if (existing >= 0) {
    m.members.splice(existing, 1);
    if (m.leader === id) m.leader = "";
    hooks.renderModal();
    return;
  }
  let actor: RoomTeamActor | null = null;
  if (kind === "user") {
    const user = catalogUser(m.catalog, ref.userId || "");
    if (user) actor = { id, kind: "user", userId: user.id, label: user.displayName, role: "member" };
  } else if (kind === "host") {
    const found = catalogHost(m.catalog, ref.hostId || "");
    if (found) actor = { id, kind: "host", hostId: found.host.id, userId: found.user.id, label: found.host.name, role: "member" };
  } else {
    const found = catalogAgent(m.catalog, ref.hostId || "", ref.agentId || "");
    if (found) {
      const model = found.agent.defaultModel || found.agent.models[0] || found.agent.id;
      actor = {
        id, kind: "agent", hostId: found.host.id, agentId: found.agent.id, userId: found.user.id,
        label: `${found.agent.name} · ${found.host.name}`, model, role: "member",
      };
    }
  }
  if (!actor) return;
  m.members.push(actor);
  if (!m.leader) m.leader = actor.id;
  hooks.renderModal();
}

export function setRoomTeamMode(mode: "manual" | "auto"): void {
  const m = S.roomTeamModal;
  if (!m) return;
  m.mode = mode === "auto" ? "auto" : "manual";
  hooks.renderModal();
}

export function setRoomTeamLeader(actorId: string): void {
  const m = S.roomTeamModal;
  if (!m) return;
  m.leader = m.members.some(actor => actor.id === actorId) ? actorId : "";
  hooks.renderModal();
}

export function setRoomTeamActorModel(actorId: string, model: string): void {
  const m = S.roomTeamModal;
  if (!m) return;
  const actor = m.members.find(item => item.id === actorId);
  if (actor) actor.model = model.trim();
  hooks.renderModal();
}

function teamToggleButton(label: string, action: string, selected: boolean, data: string): string {
  return `<button class="btn tiny ${selected ? "ok" : ""}" type="button" data-action="${action}" ${data} ${selected ? "title=\"Убрать из команды\"" : "title=\"Добавить в команду\""}>${selected ? "В команде" : label}</button>`;
}

export function roomTeamModalHtml(): string {
  const m = S.roomTeamModal;
  if (!m) return "";
  const selectedIds = new Set(m.members.map(actor => actor.id));
  const actorBadge = (id: string): string => selectedIds.has(id) ? '<span class="pill blue">в команде</span>' : "";
  const usersHtml = (m.catalog?.users || []).map(user => {
    const userId = teamActorId("user", { userId: user.id });
    const hostsHtml = user.hosts.length
      ? user.hosts.map(host => {
          const hostId = teamActorId("host", { hostId: host.id });
          const isOwnHost = host.ownerId === S.auth?.user?.id;
          const isConsented = host.consented !== false;
          const agentsHtml = host.agents.length
            ? host.agents.map((agent: RoomTeamCatalogAgent) => {
                const agentActorId = teamActorId("agent", { hostId: host.id, agentId: agent.id });
                const selectedMember = m.members.find(actor => actor.id === agentActorId);
                const models = agent.models.length ? agent.models : (selectedMember?.model ? [selectedMember.model] : []);
                const currentModel = selectedMember?.model || agent.defaultModel || models[0] || "";
                const modelOptions = [...new Set([...(currentModel ? [currentModel] : []), ...models])]
                  .map(model => `<option value="${esc(model)}" ${model === currentModel ? "selected" : ""}>${esc(model)}</option>`).join("");
                return `
                  <div class="agent-row" style="margin-left:14px">
                    <div class="agent-icon">⚙</div>
                    <div class="agent-main">
                      <div class="agent-name">${esc(agent.name)} <span class="pill">${esc(agent.kind)}</span>${agent.version ? ` <span class="muted small">${esc(agent.version)}</span>` : ""} ${actorBadge(agentActorId)}</div>
                      <div class="agent-sub">${models.length ? "Модели: " + esc(models.join(", ")) : "Модели не заданы"}</div>
                    </div>
                    <div class="row" style="gap:6px;flex-wrap:nowrap">
                      ${selectedMember && models.length ? `<select data-change="room-team-model" data-actor="${esc(agentActorId)}" title="Модель" style="max-width:190px">${modelOptions}</select>` : ""}
                      ${isConsented ? teamToggleButton("Харнес", "room-team-toggle-agent", selectedIds.has(agentActorId),
                        `data-kind="agent" data-host="${esc(host.id)}" data-agent="${esc(agent.id)}"`) : '<span class="muted small">Нужно согласие владельца</span>'}
                    </div>
                  </div>`;
              }).join("")
            : '<div class="muted small" style="margin-left:14px">На этом компьютере харнесы не найдены</div>';
          const consentControl = isConsented
            ? (isOwnHost && host.id !== S.roomDetail?.room?.hostId
                ? `<button class="btn tiny danger" type="button" data-action="room-disable-host" data-room="${esc(m.roomId)}" data-host="${esc(host.id)}">Отозвать</button>`
                : '<span class="pill ok">Разрешён</span>')
            : (isOwnHost
                ? `<button class="btn tiny" type="button" data-action="room-enable-host" data-room="${esc(m.roomId)}" data-host="${esc(host.id)}">Разрешить</button>`
                : '<span class="pill warn">Нет согласия владельца</span>');
          return `
            <div class="card" style="padding:10px 12px;margin:6px 0 6px 12px">
              <div class="row between" style="gap:8px;flex-wrap:wrap">
                <div class="row" style="gap:8px">
                  <span>🖥</span>
                  <b style="font-size:13px">${esc(host.name)}</b>
                  <span class="pill ${host.online ? "ok" : ""}">${host.online ? "В сети" : "Не в сети"}</span>
                  <span class="muted small">${esc(host.platform || "")}${host.version ? " · " + esc(host.version) : ""}</span>
                  ${actorBadge(hostId)}
                </div>
                <div class="row" style="gap:6px">
                  ${consentControl}
                  ${isConsented ? teamToggleButton("Компьютер", "room-team-toggle-host", selectedIds.has(hostId), `data-kind="host" data-host="${esc(host.id)}"`) : ""}
                </div>
              </div>
              <div class="stack" style="margin-top:8px">${agentsHtml}</div>
            </div>`;
        }).join("")
      : '<div class="muted small" style="margin-left:12px">У пользователя нет подключённых компьютеров</div>';
    return `
      <div class="card" style="padding:12px 14px;margin-bottom:10px">
        <div class="row between" style="gap:8px">
          <div class="row" style="gap:8px">
            <div class="agent-icon">👤</div>
            <div>
              <div class="agent-name">${esc(user.displayName)} <span class="pill ${user.role === "owner" ? "blue" : ""}">${esc(roleLabel(user.role))}</span> ${actorBadge(userId)}</div>
              <div class="agent-sub">${esc(user.email)}</div>
            </div>
          </div>
          ${teamToggleButton("Пользователь", "room-team-toggle-user", selectedIds.has(userId), `data-kind="user" data-user="${esc(user.id)}"`)}
        </div>
        ${hostsHtml}
      </div>`;
  }).join("");
  const leaderOptions = m.members.map(actor => (
    `<option value="${esc(actor.id)}" ${actor.id === m.leader ? "selected" : ""}>${esc(actor.label || actor.id)}${actor.kind === "agent" && actor.model ? ` · ${esc(actor.model)}` : ""}</option>`
  )).join("");
  return `
    <div class="modal-backdrop">
      <div class="modal wide" data-modal="true">
        <div class="modal-head">
          <div>
            <h2>Команда комнаты · ${esc(m.roomName)}</h2>
            <p>Добавьте пользователей комнаты, их компьютеры или отдельные харнесы с моделями и выберите лидера команды.</p>
          </div>
          <button class="icon-btn" type="button" data-action="close-modal" title="Закрыть">×</button>
        </div>
        <div class="row" style="margin-bottom:10px">
          <button class="btn small ${m.mode === "manual" ? "primary" : ""}" type="button" data-action="room-team-mode" data-mode="manual" ${m.busy ? "disabled" : ""}>Ручной состав</button>
          <button class="btn small ${m.mode === "auto" ? "primary" : ""}" type="button" data-action="room-team-mode" data-mode="auto" ${m.busy ? "disabled" : ""}>Авто</button>
          <span class="muted small">${m.mode === "auto" ? "Авто: компьютер комнаты сам назначит лидера и экспертов из установленных харнесов." : "Ручной: состав и лидера выбираете вы."}</span>
        </div>
        ${m.error ? `<div class="error-box">${esc(m.error)}</div>` : ""}
        ${m.loading ? '<div class="muted small" style="padding:8px 0">Загружаем пользователей, компьютеры и харнесы…</div>' : usersHtml || '<div class="empty">В комнате пока нет пользователей с компьютерами</div>'}
        <div class="card" style="padding:12px 14px;margin-top:10px">
          <div class="row between" style="gap:10px">
            <div>
              <b style="font-size:13px">Лидер команды</b>
              <div class="muted small">${plural(m.members.length, "участник", "участника", "участников")} в команде</div>
            </div>
            <select id="room-team-leader" data-change="room-team-leader" style="max-width:320px" ${m.members.length ? "" : "disabled"}>
              <option value="" ${m.leader ? "" : "selected"}>Не выбран</option>
              ${leaderOptions}
            </select>
          </div>
          ${m.members.length ? `<div class="stack" style="margin-top:10px">${m.members.map(actor => teamActorRow(actor, m.leader)).join("")}</div>` : ""}
        </div>
        <div class="modal-actions">
          <button class="btn small" type="button" data-action="close-modal" ${m.busy ? "disabled" : ""}>Отмена</button>
          <button class="btn small primary" type="button" data-action="room-team-save" ${m.busy || m.loading ? "disabled" : ""}>${m.busy ? "Сохраняем…" : "Сохранить команду"}</button>
        </div>
      </div>
    </div>`;
}

export async function saveRoomTeamModal(): Promise<void> {
  const m = S.roomTeamModal;
  if (!m || m.busy) return;
  m.busy = true;
  m.error = "";
  hooks.renderModal();
  try {
    const members = m.members.map(actor => ({
      ...actor,
      role: actor.id === m.leader ? "leader" as const : "member" as const,
    }));
    const team: RoomTeam = {
      mode: m.mode,
      ...(m.leader ? { leader: m.leader } : {}),
      members,
      autoFallback: false,
    };
    const saved = await api.setRoomTeam(m.roomId, team);
    if (S.roomTeamModal === m) S.roomTeamModal = null;
    hooks.renderModal();
    showToast("Команда комнаты сохранена");
    if (S.roomDetail?.room?.id === m.roomId) {
      S.roomDetail.team = saved;
      hooks.render();
      await openRoom(m.roomId);
    }
  } catch (error) {
    if (S.roomTeamModal === m) {
      m.busy = false;
      m.error = friendlyError(error);
      hooks.renderModal();
    }
  }
}
