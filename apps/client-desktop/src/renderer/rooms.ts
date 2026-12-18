import type {
  Room, RoomInvitationView, RoomMember, RoomTeam, RoomTeamActor, RoomTeamCatalog, RoomTeamCatalogAgent, RoomTeamCatalogHost,
  RoomTeamCatalogUser, WorkspaceBrowseResult,
} from "../shared.ts";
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

function teamCardHtml(room: Room, team: RoomTeam | null): string {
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
        <button class="btn small primary" type="button" data-action="room-team-open" data-room="${esc(room.id)}">Настроить команду</button>
      </div>
      <div class="stack">${list}</div>
    </div>`;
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

function taskStatusLabel(status: string): string {
  return status === "done" ? "Готово"
    : status === "in_progress" ? "В работе"
    : status === "error" ? "Ошибка"
    : "Открыта";
}

function taskStatusPill(status: string): string {
  return status === "done" ? "ok" : status === "in_progress" ? "warn" : status === "error" ? "err" : "";
}

function taskRow(task: Record<string, unknown>, roomId: string, subtasks: Record<string, unknown>[]): string {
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
  const active = status === "done";
  const childRows = subtasks.map(sub => {
    const subStatus = String(sub.status ?? "open");
    const subAssignee = String(sub.assignee ?? "");
    const subModel = typeof sub.model === "string" && sub.model ? sub.model : "";
    const subSummary = typeof sub.summary === "string" && sub.summary ? sub.summary : "";
    const attempts = typeof sub.attempts === "number" ? sub.attempts : 0;
    const maxAttempts = typeof sub.maxAttempts === "number" ? sub.maxAttempts : 0;
    return `
      <div class="agent-sub" style="margin-left:14px">
        <span class="pill ${taskStatusPill(subStatus)}">${esc(taskStatusLabel(subStatus))}</span>
        ${esc(String(sub.title ?? "Подзадача"))}
        ${subAssignee ? ` · ${esc(subAssignee)}` : ""}${subModel ? ` · ${esc(subModel)}` : ""}
        ${attempts ? ` · попытка ${attempts}${maxAttempts ? `/${maxAttempts}` : ""}` : ""}
        ${subSummary && subStatus !== "open" ? `<div class="muted small">${esc(subSummary.slice(0, 200))}</div>` : ""}
      </div>`;
  }).join("");
  return `
    <div class="agent-row">
      <div class="grow">
        <div class="agent-name">${esc(title)}</div>
        <div class="agent-sub">
          <span class="pill ${pill}">${esc(label)}</span>
          ${assignee ? ` · исполнитель ${esc(assignee)}` : ""}${model ? ` · ${esc(model)}` : ""}
        </div>
        ${summary ? `<div class="muted small">${esc(summary.slice(0, 400))}</div>` : ""}
        ${artifact ? `<div class="muted small mono">${esc(artifact)}</div>` : ""}
        ${childRows}
      </div>
      ${active
        ? `<button class="btn tiny" type="button" data-action="room-task-finish" data-room="${esc(roomId)}" data-task="${esc(id)}" title="Завершить">Завершить</button>`
        : `<button class="btn tiny" type="button" data-action="room-task-claim" data-room="${esc(roomId)}" data-task="${esc(id)}">Взять</button>
           <button class="btn tiny primary" type="button" data-action="room-task-dispatch" data-room="${esc(roomId)}" data-task="${esc(id)}" title="Лидер разложит задачу на подзадачи и запустит их">Запустить лидером</button>`}
    </div>`;
}

function knowledgeRow(entry: Record<string, unknown>): string {
  const title = String(entry.title ?? entry.filename ?? entry.key ?? "Запись");
  const body = String(entry.text ?? entry.content ?? entry.value ?? "").slice(0, 400);
  const author = String(entry.authorName ?? entry.author ?? entry.source ?? "");
  return `
    <div class="agent-row">
      <div class="grow">
        <div class="agent-name">${esc(title)}</div>
        <div class="agent-sub">${esc(body)}${author ? ` · ${esc(author)}` : ""}</div>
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
  const pendingHosts = S.hosts.filter(host => !room.hostConsents?.[host.id] && host.id !== room.hostId);
  const hostConsent = pendingHosts.length
    ? `<div class="card" style="padding:12px 14px;margin-bottom:12px">
        <div class="card-head" style="margin-bottom:8px"><div><h2 style="font-size:13px">Ваши компьютеры в комнате</h2>
        <div class="muted small">Разрешите использование компьютера, чтобы его можно было добавить в команду комнаты.</div></div></div>
        ${pendingHosts.map(host => `<div class="row between" style="padding:4px 0">
          <span>${esc(host.name)}</span>
          <button class="btn tiny" type="button" data-action="room-enable-host" data-room="${esc(room.id)}" data-host="${esc(host.id)}">Разрешить компьютер</button>
        </div>`).join("")}
      </div>`
    : "";
  const allTasks = d.tasks.map(t => t as Record<string, unknown>);
  const childIds = new Set<string>();
  for (const task of allTasks) {
    if (typeof task.parentId === "string" && task.parentId) childIds.add(task.id as string);
  }
  const tasks = allTasks
    .filter(task => !childIds.has(task.id as string))
    .map(task => taskRow(task, room.id, allTasks.filter(child => child.parentId === task.id)))
    .join("");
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
    ${teamCardHtml(room, d.team ?? room.team)}
    ${hostConsent}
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
  S.roomTaskModal = { roomId, title: "", assignee: "", busy: false, error: "" };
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
  return `
    <div class="modal-backdrop">
      <div class="modal" data-modal="true">
        <div class="modal-head">
          <div><h2>Новая задача</h2><p>Опишите, что нужно сделать команде в рамках комнаты.</p></div>
          <button class="icon-btn" type="button" data-action="close-modal" title="Закрыть">×</button>
        </div>
        <label class="field"><span>Текст задачи</span><textarea id="room-task-title" data-field="room-task-title" rows="3" spellcheck="false">${esc(m.title)}</textarea></label>
        ${(() => {
          const members = roomTeamMembers(m.roomId);
          if (!members.length) return "";
          const options = members.map(actor => `<option value="${esc(actor.id)}" ${actor.id === m.assignee ? "selected" : ""}>${esc(actor.label || actor.id)}${actor.model ? ` · ${esc(actor.model)}` : ""}</option>`).join("");
          return `<label class="field"><span>Исполнитель из команды</span>
            <select id="room-task-assignee" data-field="room-task-assignee" data-change="room-task-assignee">
              <option value="">Не назначен</option>${options}
            </select></label>`;
        })()}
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
  const assigneeSelect = (document.querySelector("[data-field=room-task-assignee]") || document.querySelector("#room-task-assignee")) as HTMLSelectElement | null;
  if (assigneeSelect) m.assignee = assigneeSelect.value;
  if (!m.title) { m.error = "Введите текст задачи"; hooks.renderModal(); return; }
  m.busy = true;
  m.error = "";
  hooks.renderModal();
  try {
    await api.roomCommand(m.roomId, "rooms.tasks.create", { title: m.title, ...(m.assignee ? { assignee: m.assignee } : {}) });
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

export async function enableRoomHost(roomId: string, hostId: string): Promise<void> {
  try {
    const room = await api.enableRoomHost(roomId, hostId);
    if (S.roomDetail?.room?.id === roomId) S.roomDetail.room = room;
    showToast("Компьютер разрешён для комнаты");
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
                      ${teamToggleButton("Харнес", "room-team-toggle-agent", selectedIds.has(agentActorId),
                        `data-kind="agent" data-host="${esc(host.id)}" data-agent="${esc(agent.id)}"`)}
                    </div>
                  </div>`;
              }).join("")
            : '<div class="muted small" style="margin-left:14px">На этом компьютере харнесы не найдены</div>';
          return `
            <div class="card" style="padding:10px 12px;margin:6px 0 6px 12px">
              <div class="row between" style="gap:8px">
                <div class="row" style="gap:8px">
                  <span>🖥</span>
                  <b style="font-size:13px">${esc(host.name)}</b>
                  <span class="pill ${host.online ? "ok" : ""}">${host.online ? "В сети" : "Не в сети"}</span>
                  <span class="muted small">${esc(host.platform || "")}${host.version ? " · " + esc(host.version) : ""}</span>
                  ${actorBadge(hostId)}
                </div>
                ${teamToggleButton("Компьютер", "room-team-toggle-host", selectedIds.has(hostId), `data-kind="host" data-host="${esc(host.id)}"`)}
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
