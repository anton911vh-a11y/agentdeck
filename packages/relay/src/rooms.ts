import { nowIso, randomId, type Room, type RoomInvitation, type RoomMember, type RoomRole, type RoomTeam, type RoomTeamView } from "../../protocol/src/index.ts";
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

function assertMember(room: Room, userId: string): void {
  requireRole(room, userId, ["owner", "admin", "member"]);
}

export class Rooms {
  constructor(private store: Store) {}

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
    const name = field(body, "name", 256).trim();
    this.store.update(data => {
      const row = data.rooms.find(item => item.id === roomId);
      if (row) row.name = name;
    });
    return structuredClone({ ...room, name });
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
    const target = field(body, "userId", 256);
    if (target === adminId) throw badRequest("Нельзя пригласить самого себя");
    if (room.members.some(member => member.userId === target)) throw badRequest("Пользователь уже участник");
    this.store.update(data => {
      const row = data.rooms.find(item => item.id === roomId);
      if (!row) throw new ApiError(404, "not-found", "Комната не найдена");
      row.invitations = row.invitations.filter(inv => inv.userId !== target);
      row.invitations.push({ userId: target, issuedBy: adminId, createdAt: nowIso(), expiresAt: expires(INVITATION_TTL_MS), used: false });
    });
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
    this.store.update(data => {
      const row = data.rooms.find(item => item.id === roomId);
      if (row) row.members = row.members.filter(member => member.userId !== userId);
    });
  }

  removeMember(roomId: string, actorId: string, targetId: string): void {
    const room = this.store.snapshot.rooms.find(row => row.id === roomId);
    if (!room) throw new ApiError(404, "not-found", "Комната не найдена");
    requireRole(room, actorId, ["owner", "admin"]);
    if (room.ownerId === targetId) throw badRequest("Владельца исключить нельзя");
    this.store.update(data => {
      const row = data.rooms.find(item => item.id === roomId);
      if (row) row.members = row.members.filter(member => member.userId !== targetId);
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
    if (mode === "manual") {
      if (body.leader !== undefined && typeof body.leader !== "string") throw badRequest("Invalid leader");
      validateSubordinates(body.subordinates);
      if (body.leader !== undefined) team.leader = body.leader;
      if (body.subordinates !== undefined) team.subordinates = body.subordinates as RoomTeam["subordinates"];
    }
    if (body.autoFallback !== undefined && typeof body.autoFallback !== "boolean") throw badRequest("Invalid autoFallback");
    team.autoFallback = body.autoFallback === true;
    this.store.update(data => {
      const row = data.rooms.find(item => item.id === roomId);
      if (row) row.team = structuredClone(team);
    });
    return structuredClone(team);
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