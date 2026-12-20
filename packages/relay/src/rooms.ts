import {
  harnessModelCatalog, nowIso, randomId,
  type Room, type RoomInvitation, type RoomInvitationView, type RoomMember, type RoomRole, type RoomTeam, type RoomTeamActor,
  type RoomTeamCatalog, type RoomTeamCatalogAgent, type RoomTeamCatalogHost, type RoomTeamCatalogUser, type RoomTeamView,
} from "../../protocol/src/index.ts";
import { Store } from "./store.ts";
import { ApiError, badRequest, field } from "./http.ts";
import { expires, isLive } from "./store.ts";

export const INVITATION_TTL_MS = 7 * 24 * 3600 * 1000; // 7 days

function assertInvited(room: Room, userId: string): RoomInvitation {
  const invitation = room.invitations.find(inv => inv.userId === userId && !inv.used && isLive(inv.expiresAt));
  if (!invitation) throw new ApiError(403, "forbidden", "Нет действующего приглашения в комнату");
  return invitation;
}

function roleOf(room: Room, userId: string): RoomRole | undefined {
  return room.members.find(member => member.userId === userId)?.role;
}

function requireRole(room: Room, userId: string, allowed: RoomRole[]): void {
  const role = roleOf(room, userId);
  if (!role || !allowed.includes(role)) throw new ApiError(403, "forbidden", "Недостаточно прав в комнате");
}

export function pruneHostFromRoom(room: Room, hostId: string): void {
  if (room.hostConsents) delete room.hostConsents[hostId];
  const prefix = `agent:${hostId}:`;
  const hostActor = `host:${hostId}`;
  const isRemoved = (actorId: string | undefined) => actorId === hostActor || Boolean(actorId?.startsWith(prefix));
  if (room.team) {
    if (Array.isArray(room.team.members)) {
      room.team.members = room.team.members.filter(member => member.hostId !== hostId && !isRemoved(member.id));
    }
    if (isRemoved(room.team.leader)) delete room.team.leader;
    if (room.team.experts) {
      for (const [skill, actorId] of Object.entries(room.team.experts)) {
        if (isRemoved(actorId)) delete room.team.experts[skill];
      }
    }
    if (Array.isArray(room.team.subordinates)) {
      room.team.subordinates = room.team.subordinates.filter(sub => typeof sub !== "string" || !isRemoved(sub));
    }
  }
}

export function pruneUserFromRoom(room: Room, userId: string, ownedHostIds: Set<string>): void {
  room.members = room.members.filter(member => member.userId !== userId);
  room.invitations = room.invitations.filter(inv => inv.userId !== userId);
  const userActor = `user:${userId}`;
  if (room.team) {
    if (Array.isArray(room.team.members)) {
      room.team.members = room.team.members.filter(member =>
        member.userId !== userId && member.id !== userActor && (!member.hostId || !ownedHostIds.has(member.hostId)));
    }
    if (room.team.leader === userActor) delete room.team.leader;
  }
  for (const hostId of ownedHostIds) {
    if (hostId !== room.hostId) pruneHostFromRoom(room, hostId);
  }
}

function assertMember(room: Room, userId: string): void {
  requireRole(room, userId, ["owner", "admin", "member"]);
}

export class Rooms {
  constructor(
    private store: Store,
    /** Whether a computer tunnel is currently online (used only to decorate the team catalog). */
    private readonly hostOnline: (hostId: string) => boolean = () => false,
  ) {}

  list(userId: string): Room[] {
    return this.store.snapshot.rooms.filter(room =>
      room.ownerId === userId || room.members.some(member => member.userId === userId));
  }

  get(roomId: string, userId: string): Room {
    const room = this.store.snapshot.rooms.find(row => row.id === roomId);
    if (!room) throw new ApiError(404, "not-found", "Комната не найдена");
    assertMember(room, userId);
    return structuredClone(room);
  }

  create(userId: string, body: Record<string, unknown>, displayName: string, email: string): Room {
    const name = field(body, "name", 256).trim();
    if (!name) throw badRequest("Укажите название комнаты");
    const projectPath = field(body, "projectPath", 2048).trim();
    if (!projectPath) throw badRequest("Укажите путь к папке проекта");
    const hostIdsInput = body.hostIds;
    const hostIds = Array.isArray(hostIdsInput)
      ? hostIdsInput.filter((value): value is string => typeof value === "string" && value.trim().length > 0)
      : [];
    const hostIdInput = typeof body.hostId === "string" && body.hostId.trim()
      ? body.hostId.trim()
      : hostIds[0] ?? "";
    const ownedHosts = this.store.snapshot.hosts.filter(row => row.ownerId === userId);
    let hostId = hostIdInput;
    if (!hostId) {
      if (!ownedHosts.length) throw new ApiError(400, "bad-request", "Укажите hostId или привяжите компьютер");
      hostId = ownedHosts[0].id;
    }
    if (!ownedHosts.some(row => row.id === hostId)) {
      throw new ApiError(400, "bad-request", "Некорректный hostId");
    }
    const member: RoomMember = { userId, displayName, email, role: "owner", joinedAt: nowIso() };
    const room: Room = {
      id: randomId("room"),
      name,
      projectPath,
      ownerId: userId,
      hostId,
      members: [member],
      invitations: [],
      // The room creator explicitly picked this host for the room, so its owner
      // (the creator) has consented to its use here. Other hosts require enableHost.
      hostConsents: { [hostId]: nowIso() },
      team: { mode: "manual" },
      createdAt: nowIso(),
    };
    this.store.update(data => data.rooms.push(room));
    return structuredClone(room);
  }

  rename(roomId: string, userId: string, body: Record<string, unknown>): Room {
    const room = this.store.snapshot.rooms.find(row => row.id === roomId);
    if (!room) throw new ApiError(404, "not-found", "Комната не найдена");
    requireRole(room, userId, ["owner", "admin"]);
    const name = body.name !== undefined ? field(body, "name", 256).trim() : room.name;
    const projectPath = body.projectPath !== undefined ? field(body, "projectPath", 2048).trim() : room.projectPath;
    if (!name) throw badRequest("Укажите название комнаты");
    if (!projectPath) throw badRequest("Укажите путь к папке проекта");
    this.store.update(data => {
      const row = data.rooms.find(item => item.id === roomId);
      if (row) {
        row.name = name;
        row.projectPath = projectPath;
      }
    });
    return structuredClone({ ...room, name, projectPath });
  }

  remove(roomId: string, userId: string): void {
    const room = this.store.snapshot.rooms.find(row => row.id === roomId);
    if (!room) throw new ApiError(404, "not-found", "Комната не найдена");
    requireRole(room, userId, ["owner"]);
    this.store.update(data => { data.rooms = data.rooms.filter(row => row.id !== roomId); });
  }

  invite(roomId: string, adminId: string, body: Record<string, unknown>): void {
    const room = this.store.snapshot.rooms.find(row => row.id === roomId);
    if (!room) throw new ApiError(404, "not-found", "Комната не найдена");
    requireRole(room, adminId, ["owner", "admin"]);
    const rawTarget = field(body, "userId", 256).trim();
    const normalized = rawTarget.toLowerCase();
    const targetUser = this.store.snapshot.users.find(user => user.id === rawTarget)
      ?? this.store.snapshot.users.find(user => user.email.toLowerCase() === normalized);
    if (!targetUser) throw new ApiError(404, "not-found", "Пользователь с таким email или ID не найден");
    const target = targetUser.id;
    if (target === adminId) throw badRequest("Нельзя пригласить самого себя");
    if (room.members.some(member => member.userId === target)) throw badRequest("Пользователь уже участник");
    this.store.update(data => {
      const row = data.rooms.find(item => item.id === roomId);
      if (!row) throw new ApiError(404, "not-found", "Комната не найдена");
      row.invitations = row.invitations.filter(inv => inv.userId !== target);
      row.invitations.push({ userId: target, issuedBy: adminId, createdAt: nowIso(), expiresAt: expires(INVITATION_TTL_MS), used: false });
    });
  }

  /** Incoming live invitations for a user across all rooms. */
  invitations(userId: string): RoomInvitationView[] {
    const users = new Map(this.store.snapshot.users.map(user => [user.id, user]));
    return this.store.snapshot.rooms.flatMap(room =>
      room.invitations
        .filter(invitation => invitation.userId === userId && !invitation.used && isLive(invitation.expiresAt))
        .map(invitation => {
          const inviter = users.get(invitation.issuedBy);
          return {
            roomId: room.id,
            roomName: room.name,
            projectPath: room.projectPath,
            ownerId: room.ownerId,
            invitedBy: invitation.issuedBy,
            ...(inviter ? { invitedByName: inviter.displayName || inviter.email } : {}),
            createdAt: invitation.createdAt,
            expiresAt: invitation.expiresAt,
          };
        }));
  }

  /** Decline an incoming room invitation. */
  declineInvitation(roomId: string, userId: string): void {
    const room = this.store.snapshot.rooms.find(row => row.id === roomId);
    if (!room) throw new ApiError(404, "not-found", "Комната не найдена");
    const hasInvite = room.invitations.some(inv => inv.userId === userId && !inv.used && isLive(inv.expiresAt));
    if (!hasInvite) throw new ApiError(404, "not-found", "Действующее приглашение не найдено");
    this.store.update(data => {
      const row = data.rooms.find(item => item.id === roomId);
      if (row) row.invitations = row.invitations.filter(inv => inv.userId !== userId);
    });
  }

  /** Host owner explicitly consents to using their computer in a room team. */
  enableHost(roomId: string, userId: string, hostId: string): Room {
    const room = this.get(roomId, userId);
    const host = this.store.snapshot.hosts.find(row => row.id === hostId);
    if (!host) throw new ApiError(404, "not-found", "Компьютер не найден");
    if (host.ownerId !== userId) throw new ApiError(403, "forbidden", "Только владелец компьютера может разрешить его использование");
    this.store.update(data => {
      const row = data.rooms.find(item => item.id === roomId);
      if (!row) throw new ApiError(404, "not-found", "Комната не найдена");
      row.hostConsents = { ...(row.hostConsents ?? {}), [hostId]: nowIso() };
    });
    return this.get(roomId, userId);
  }

  /** Host owner revokes consent to use their computer in a room (and removes it from the team). */
  disableHost(roomId: string, userId: string, hostId: string): Room {
    const room = this.get(roomId, userId);
    const host = this.store.snapshot.hosts.find(row => row.id === hostId);
    if (!host) throw new ApiError(404, "not-found", "Компьютер не найден");
    if (host.ownerId !== userId) throw new ApiError(403, "forbidden", "Только владелец компьютера может отозвать разрешение");
    if (hostId === room.hostId) {
      throw badRequest("Нельзя отключить основной компьютер комнаты");
    }
    this.store.update(data => {
      const row = data.rooms.find(item => item.id === roomId);
      if (row) pruneHostFromRoom(row, hostId);
    });
    return this.get(roomId, userId);
  }

  /** Owner can promote/demote room members between admin and member. */
  setMemberRole(roomId: string, actorId: string, targetId: string, role: unknown): Room {
    const room = this.store.snapshot.rooms.find(row => row.id === roomId);
    if (!room) throw new ApiError(404, "not-found", "Комната не найдена");
    requireRole(room, actorId, ["owner"]);
    if (role !== "admin" && role !== "member") throw badRequest("Роль должна быть admin или member");
    if (room.ownerId === targetId) throw badRequest("Нельзя изменить роль владельца комнаты");
    const member = room.members.find(row => row.userId === targetId);
    if (!member) throw new ApiError(404, "not-found", "Участник не найден");
    this.store.update(data => {
      const row = data.rooms.find(item => item.id === roomId);
      const target = row?.members.find(item => item.userId === targetId);
      if (target) target.role = role;
    });
    return this.get(roomId, actorId);
  }

  /** Whether the user holds owner/admin dispatch privileges in this room. */
  canDispatch(roomId: string, userId: string): boolean {
    const room = this.store.snapshot.rooms.find(row => row.id === roomId);
    if (!room) return false;
    const role = roleOf(room, userId);
    return role === "owner" || role === "admin";
  }

  /** Owner/admin only: task auto-start and leader dispatch. */
  assertCanDispatch(roomId: string, userId: string): void {
    const room = this.store.snapshot.rooms.find(row => row.id === roomId);
    if (!room) throw new ApiError(404, "not-found", "Комната не найдена");
    requireRole(room, userId, ["owner", "admin"]);
  }

  join(roomId: string, userId: string, displayName: string, email: string): Room {
    const room = this.store.snapshot.rooms.find(row => row.id === roomId);
    if (!room) throw new ApiError(404, "not-found", "Комната не найдена");
    assertInvited(room, userId);
    if (room.members.some(member => member.userId === userId)) return structuredClone(room);
    this.store.update(data => {
      const row = data.rooms.find(item => item.id === roomId);
      if (!row) throw new ApiError(404, "not-found", "Комната не найдена");
      row.invitations = row.invitations.filter(inv => inv.userId !== userId);
      row.members.push({ userId, displayName, email, role: "member", joinedAt: nowIso() });
    });
    return this.get(roomId, userId);
  }

  leave(roomId: string, userId: string): void {
    const room = this.store.snapshot.rooms.find(row => row.id === roomId);
    if (!room) throw new ApiError(404, "not-found", "Комната не найдена");
    assertMember(room, userId);
    if (room.ownerId === userId) throw badRequest("Владелец не может покинуть комнату; передайте владение или удалите её");
    const ownedHostIds = new Set(this.store.snapshot.hosts.filter(host => host.ownerId === userId).map(host => host.id));
    this.store.update(data => {
      const row = data.rooms.find(item => item.id === roomId);
      if (row) pruneUserFromRoom(row, userId, ownedHostIds);
    });
  }

  removeMember(roomId: string, actorId: string, targetId: string): void {
    const room = this.store.snapshot.rooms.find(row => row.id === roomId);
    if (!room) throw new ApiError(404, "not-found", "Комната не найдена");
    requireRole(room, actorId, ["owner", "admin"]);
    if (room.ownerId === targetId) throw badRequest("Владельца исключить нельзя");
    const ownedHostIds = new Set(this.store.snapshot.hosts.filter(host => host.ownerId === targetId).map(host => host.id));
    this.store.update(data => {
      const row = data.rooms.find(item => item.id === roomId);
      if (row) pruneUserFromRoom(row, targetId, ownedHostIds);
    });
  }

  getTeam(roomId: string, userId: string): RoomTeamView {
    const room = this.get(roomId, userId);
    return structuredClone(room.team);
  }

  updateTeam(roomId: string, userId: string, body: Record<string, unknown>): RoomTeamView {
    const room = this.get(roomId, userId);
    requireRole(room, userId, ["owner", "admin"]);
    const mode = body.mode === "auto" ? "auto" as const : "manual" as const;
    const team: RoomTeam = { mode };
    const members = this.normalizeTeamMembers(room, body.members);
    if (members !== undefined) team.members = members;
    if (body.leader !== undefined) {
      if (typeof body.leader !== "string" || !body.leader.trim()) throw badRequest("Invalid leader");
      const leader = body.leader.trim();
      if (members && members.length && !members.some(member => member.id === leader)) {
        throw badRequest("Лидер команды должен быть в составе команды");
      }
      team.leader = leader.slice(0, 200);
    }
    if (body.subordinates !== undefined) {
      validateSubordinates(body.subordinates);
      team.subordinates = body.subordinates as RoomTeam["subordinates"];
    }
    if (body.experts !== undefined) {
      if (body.experts === null || typeof body.experts !== "object" || Array.isArray(body.experts)) {
        throw badRequest("Invalid experts");
      }
      const experts: Record<string, string> = {};
      for (const [skill, actorId] of Object.entries(body.experts as Record<string, unknown>)) {
        if (typeof actorId !== "string" || !actorId.trim()) throw badRequest("Invalid experts");
        experts[skill.slice(0, 80)] = actorId.trim().slice(0, 200);
      }
      team.experts = experts;
    }
    if (body.autoFallback !== undefined && typeof body.autoFallback !== "boolean") throw badRequest("Invalid autoFallback");
    team.autoFallback = body.autoFallback === true;
    // Normalize leader role before persisting so stale leader flags never remain in store.
    if (team.members) {
      team.members = team.members.map(member => {
        if (team.leader && member.id === team.leader) return { ...member, role: "leader" };
        if (member.role === "leader") return { ...member, role: "member" };
        return member;
      });
    }
    this.store.update(data => {
      const row = data.rooms.find(item => item.id === roomId);
      if (row) row.team = structuredClone(team);
    });
    return structuredClone(team);
  }

  /** Everything a room member may add to the room team: members, their computers and harnesses. */
  catalog(roomId: string, userId: string): RoomTeamCatalog {
    const room = this.get(roomId, userId);
    const members: RoomMember[] = [...room.members];
    if (!members.some(member => member.userId === room.ownerId)) {
      const owner = this.store.snapshot.users.find(row => row.id === room.ownerId);
      if (owner) members.unshift({ userId: owner.id, displayName: owner.displayName, email: owner.email, role: "owner", joinedAt: room.createdAt });
    }
    const users: RoomTeamCatalogUser[] = members.map(member => {
      const hosts: RoomTeamCatalogHost[] = this.store.snapshot.hosts
        .filter(host => host.ownerId === member.userId)
        .map(host => {
          const agents: RoomTeamCatalogAgent[] = host.agents.map(agent => {
            const models = harnessModelCatalog(agent.id);
            return {
              id: agent.id, name: agent.name, kind: agent.kind,
              ...(agent.version ? { version: agent.version } : {}),
              models: models.models,
              ...(models.defaultModel ? { defaultModel: models.defaultModel } : {}),
              canExecute: Boolean(agent.capabilities?.exec || agent.capabilities?.chat),
            };
          });
          const consented = Boolean(room.hostConsents?.[host.id]) || (host.id === room.hostId && host.ownerId === room.ownerId);
          return {
            id: host.id, name: host.name, platform: host.platform, version: host.version,
            online: this.hostOnline(host.id), consented, ownerId: host.ownerId, ownerName: member.displayName, agents,
          };
        });
      return { id: member.userId, displayName: member.displayName, email: member.email, role: member.role, hosts };
    });
    return { roomId: room.id, users };
  }

  private normalizeTeamMembers(room: Room, raw: unknown): RoomTeamActor[] | undefined {
    if (raw === undefined) return undefined;
    if (!Array.isArray(raw)) throw badRequest("Invalid team members");
    if (raw.length > 64) throw badRequest("Слишком много участников команды");
    const memberIds = new Set<string>([room.ownerId, ...room.members.map(member => member.userId)]);
    const out: RoomTeamActor[] = [];
    const seen = new Set<string>();
    const push = (actor: RoomTeamActor) => {
      if (seen.has(actor.id)) return;
      seen.add(actor.id);
      out.push(actor);
    };
    for (const entry of raw) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw badRequest("Invalid team member");
      const item = entry as Record<string, unknown>;
      const kind = item.kind;
      const role = item.role === "leader" || item.role === "expert" || item.role === "member" ? item.role : undefined;
      if (kind === "user") {
        const targetId = typeof item.userId === "string" && item.userId.trim() ? item.userId.trim() : String(item.id ?? "").replace(/^user:/, "");
        if (!targetId || !memberIds.has(targetId)) throw new ApiError(403, "forbidden", "Пользователь не является участником комнаты");
        const user = this.store.snapshot.users.find(row => row.id === targetId);
        const member = room.members.find(row => row.userId === targetId);
        push({
          id: `user:${targetId}`, kind: "user", userId: targetId,
          label: user?.displayName || member?.displayName || targetId,
          ...(role ? { role } : {}),
        });
        continue;
      }
      if (kind === "host" || kind === "agent") {
        const hostId = typeof item.hostId === "string" ? item.hostId.trim() : "";
        const host = this.store.snapshot.hosts.find(row => row.id === hostId);
        if (!host) throw badRequest("Компьютер не найден");
        if (!memberIds.has(host.ownerId)) throw new ApiError(403, "forbidden", "Компьютер принадлежит пользователю вне комнаты");
        const consented = Boolean(room.hostConsents?.[host.id]) || (host.id === room.hostId && host.ownerId === room.ownerId);
        if (!consented) throw new ApiError(403, "forbidden", "Владелец компьютера не разрешил использовать его в этой комнате");
        if (kind === "host") {
          push({
            id: `host:${host.id}`, kind: "host", hostId: host.id, userId: host.ownerId,
            label: host.name, ...(role ? { role } : {}),
          });
          continue;
        }
        const agentId = typeof item.agentId === "string" ? item.agentId.trim() : "";
        const agent = host.agents.find(row => row.id === agentId);
        if (!agent) throw badRequest("Харнес не найден на компьютере");
        const catalog = harnessModelCatalog(agent.id);
        const rawModel = typeof item.model === "string" ? item.model.trim() : "";
        const model = rawModel || catalog.defaultModel || agent.id;
        if (model.length > 120) throw badRequest("Слишком длинное имя модели");
        if (item.skills !== undefined && !Array.isArray(item.skills)) throw badRequest("Invalid skills");
        const skills = Array.isArray(item.skills)
          ? [...new Set(item.skills
              .filter((value): value is string => typeof value === "string" && value.trim().length > 0)
              .map(value => value.trim().slice(0, 40)))].slice(0, 20)
          : [];
        push({
          id: `agent:${host.id}:${agent.id}`, kind: "agent", hostId: host.id, agentId: agent.id,
          userId: host.ownerId, label: `${agent.name} · ${host.name}`, model,
          ...(role ? { role } : {}),
          ...(skills.length ? { skills } : {}),
        });
        continue;
      }
      throw badRequest("Unknown team member kind");
    }
    return out;
  }
}

function validateSubordinates(value: unknown): void {
  if (value === undefined) return;
  if (!Array.isArray(value)) throw badRequest("Invalid subordinates");
  for (const entry of value) {
    if (typeof entry === "string") continue;
    if (entry && typeof entry === "object" && !Array.isArray(entry) &&
        typeof (entry as { harness?: unknown }).harness === "string") continue;
    throw badRequest("Invalid subordinates entry");
  }
}