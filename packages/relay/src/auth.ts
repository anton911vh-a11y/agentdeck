import { createHmac, randomBytes, scrypt } from "node:crypto";
import { promisify } from "node:util";
import { nowIso, randomId, SESSION_COOKIE, type AdminUserSummary, type User, type UserRole } from "../../protocol/src/index.ts";
import { ApiError, asObject, badRequest, field, notFound, unauthorized } from "./http.ts";
import { pruneUserFromRoom } from "./rooms.ts";
import { digest, equal, expires, isLive, Store, type Session, type StoredUser } from "./store.ts";

const derive = promisify(scrypt);
const ACCESS_SECONDS = 3600;
const SESSION_SECONDS = 30 * 24 * 3600;
const PASSWORD_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789";

function generateReadablePassword(length = 12): string {
  const bytes = randomBytes(length);
  let out = "";
  for (let i = 0; i < length; i++) out += PASSWORD_CHARS[bytes[i] % PASSWORD_CHARS.length];
  return out;
}

function userDto({ id, email, displayName, role, createdAt }: StoredUser): User {
  return { id, email, displayName, role: role ?? "user", createdAt };
}

export class Auth {
  constructor(private store: Store, private secure: boolean, private allowRegistration: boolean | "first-user") {}

  async register(body: Record<string, unknown>) {
    if (this.allowRegistration === false) throw new ApiError(403, "forbidden", "Registration is disabled");
    if (this.allowRegistration === "first-user" && this.store.snapshot.users.length > 0) {
      throw new ApiError(403, "forbidden", "Registration is disabled");
    }
    const email = this.email(body);
    const password = this.password(body);
    if (password.length < 8) throw badRequest("Password must have at least 8 characters");
    const displayName = body.displayName === undefined ? email.split("@")[0] : field(body, "displayName", 128).trim();
    const salt = randomBytes(16).toString("hex");
    const passwordHash = (await derive(password, salt, 64) as Buffer).toString("hex");
    const user: StoredUser = { id: randomId("u"), email, displayName, role: "user", createdAt: nowIso(), passwordHash, salt };
    return this.createSession(user, true);
  }

  listUsers(): AdminUserSummary[] {
    const hosts = this.store.snapshot.hosts;
    const hostCounts = new Map<string, number>();
    for (const host of hosts) hostCounts.set(host.ownerId, (hostCounts.get(host.ownerId) ?? 0) + 1);
    return [...this.store.snapshot.users]
      .map((u): AdminUserSummary => ({
        id: u.id,
        email: u.email,
        displayName: u.displayName,
        role: (u.role ?? "user") as UserRole,
        createdAt: u.createdAt,
        hostCount: hostCounts.get(u.id) ?? 0,
      }))
      .sort((a, b) => {
        if (a.role === "admin" && b.role !== "admin") return -1;
        if (b.role === "admin" && a.role !== "admin") return 1;
        return b.createdAt.localeCompare(a.createdAt);
      });
  }

  async createUserByAdmin(body: Record<string, unknown>): Promise<{ user: AdminUserSummary; password: string }> {
    const email = this.email(body);
    const rawPassword = typeof body.password === "string" ? body.password.trim() : "";
    const password = rawPassword.length > 0 ? rawPassword : generateReadablePassword(12);
    if (password.length < 8) throw badRequest("Password must have at least 8 characters");
    if (password.length > 1024) throw badRequest("Invalid password");
    const rawName = typeof body.displayName === "string" ? body.displayName.trim() : "";
    const displayName = rawName.length > 0 ? rawName.slice(0, 128) : email.split("@")[0];
    const salt = randomBytes(16).toString("hex");
    const passwordHash = (await derive(password, salt, 64) as Buffer).toString("hex");
    const created: StoredUser = {
      id: randomId("u"),
      email,
      displayName,
      role: "user",
      createdAt: nowIso(),
      passwordHash,
      salt,
    };
    this.store.update(data => {
      if (data.users.some(row => row.email === created.email)) {
        throw new ApiError(409, "conflict", "Email is already registered");
      }
      data.users.push(created);
    });
    return {
      user: { ...userDto(created), role: "user", hostCount: 0 },
      password,
    };
  }

  async resetUserPassword(
    targetUserId: string,
    body: Record<string, unknown>,
  ): Promise<{ user: AdminUserSummary; password: string; revokedSessionIds: string[] }> {
    const rawPassword = typeof body.password === "string" ? body.password.trim() : "";
    const password = rawPassword.length > 0 ? rawPassword : generateReadablePassword(12);
    if (password.length < 8) throw badRequest("Password must have at least 8 characters");
    if (password.length > 1024) throw badRequest("Invalid password");
    const salt = randomBytes(16).toString("hex");
    const passwordHash = (await derive(password, salt, 64) as Buffer).toString("hex");
    const { updated, revokedSessionIds, hostCount } = this.store.update(data => {
      const target = data.users.find(row => row.id === targetUserId);
      if (!target) throw notFound();
      target.salt = salt;
      target.passwordHash = passwordHash;
      const revoked: string[] = [];
      for (const sess of data.sessions) {
        if (sess.userId === targetUserId && !sess.revoked) {
          sess.revoked = true;
          revoked.push(sess.id);
        }
      }
      const count = data.hosts.filter(h => h.ownerId === targetUserId).length;
      return { updated: target, revokedSessionIds: revoked, hostCount: count };
    });
    return {
      user: { ...userDto(updated), role: (updated.role ?? "user") as UserRole, hostCount },
      password,
      revokedSessionIds,
    };
  }

  deleteUser(targetUserId: string, actingAdminId: string): { removedSessionIds: string[]; removedHostIds: string[] } {
    if (targetUserId === actingAdminId) {
      throw badRequest("Cannot delete the administrator account");
    }
    return this.store.update(data => {
      const target = data.users.find(row => row.id === targetUserId);
      if (!target) throw notFound();
      if (target.role === "admin") throw badRequest("Cannot delete the administrator account");
      const removedSessionIds = data.sessions.filter(s => s.userId === targetUserId).map(s => s.id);
      const removedHostIds = data.hosts.filter(h => h.ownerId === targetUserId).map(h => h.id);
      const hostSet = new Set(removedHostIds);
      data.users = data.users.filter(row => row.id !== targetUserId);
      data.sessions = data.sessions.filter(s => s.userId !== targetUserId);
      data.hosts = data.hosts.filter(h => h.ownerId !== targetUserId);
      data.pairingCodes = data.pairingCodes.filter(p => p.ownerId !== targetUserId);
      data.tasks = data.tasks.filter(t => !hostSet.has(t.hostId));
      const ownedHostSet = new Set(removedHostIds);
      data.rooms = data.rooms
        .filter(room => room.ownerId !== targetUserId)
        .map(room => {
          const copy = structuredClone(room);
          pruneUserFromRoom(copy, targetUserId, ownedHostSet);
          return copy;
        });
      return { removedSessionIds, removedHostIds };
    });
  }

  async login(body: Record<string, unknown>) {
    const email = this.email(body);
    const password = this.password(body);
    const user = this.store.snapshot.users.find(entry => entry.email === email);
    const candidate = (await derive(password, user?.salt ?? "agentdeck-missing-user", 64) as Buffer).toString("hex");
    if (!user || !equal(user.passwordHash, candidate)) throw unauthorized();
    return this.createSession(user, false);
  }

  authenticate(token: string | undefined, type: "access" | "cookie") {
    const claims = this.verify(token, type);
    const session = this.activeSession(claims.sid);
    const user = this.store.snapshot.users.find(entry => entry.id === session.userId);
    if (!user) throw unauthorized();
    return { user: userDto(user), sessionId: session.id };
  }

  refresh(token: string) {
    const claims = this.verify(token, "refresh");
    const session = this.activeSession(claims.sid);
    if (!equal(session.refreshTokenHash, digest(token))) throw unauthorized();
    const update = this.tokens(session.id);
    this.store.update(data => {
      const row = data.sessions.find(candidate => candidate.id === session.id);
      if (!row) throw unauthorized();
      Object.assign(row, {
        refreshTokenHash: digest(update.credentials.refreshToken), expiresAt: update.expiresAt, lastUsedAt: nowIso(),
      });
    });
    return update;
  }

  logout(id: string) {
    this.store.update(data => {
      const row = data.sessions.find(candidate => candidate.id === id);
      if (row) row.revoked = true;
    });
  }

  clearCookie() { return this.cookie("", 0); }

  private email(body: Record<string, unknown>) {
    const value = field(body, "email", 254).trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+$/.test(value)) throw badRequest("Invalid email");
    return value;
  }

  private password(body: Record<string, unknown>) {
    const value = body.password;
    if (typeof value !== "string" || value.length > 1024) throw badRequest("Invalid password");
    return value;
  }

  private activeSession(id: string): Session {
    const session = this.store.snapshot.sessions.find(row => row.id === id);
    if (!session || session.revoked || !isLive(session.expiresAt)) throw unauthorized();
    return session;
  }

  private createSession(user: StoredUser, register: boolean) {
    const id = randomId("s");
    const tokens = this.tokens(id);
    this.store.update(data => {
      if (register) {
        if (this.allowRegistration === "first-user" && data.users.length > 0) {
          throw new ApiError(403, "forbidden", "Registration is disabled");
        }
        if (data.users.some(row => row.email === user.email)) {
          throw new ApiError(409, "conflict", "Email is already registered");
        }
        user.role = data.users.length === 0 ? "admin" : "user";
        data.users.push(user);
      }
      data.sessions = data.sessions.filter(row => !row.revoked && isLive(row.expiresAt));
      data.sessions.push({
        id, userId: user.id, refreshTokenHash: digest(tokens.credentials.refreshToken),
        createdAt: nowIso(), lastUsedAt: nowIso(), expiresAt: tokens.expiresAt, revoked: false,
      });
    });
    return { body: { user: userDto(user), ...tokens.credentials }, cookie: tokens.cookie };
  }

  private tokens(id: string) {
    const sessionExpiry = Date.now() + SESSION_SECONDS * 1000;
    return {
      expiresAt: expires(SESSION_SECONDS * 1000),
      credentials: {
        accessToken: this.sign("access", id, Date.now() + ACCESS_SECONDS * 1000),
        refreshToken: this.sign("refresh", id, sessionExpiry),
        expiresIn: ACCESS_SECONDS,
      },
      cookie: this.cookie(this.sign("cookie", id, sessionExpiry), SESSION_SECONDS),
    };
  }

  private cookie(value: string, age: number) {
    return `${SESSION_COOKIE}=${value}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${age}` +
      (this.secure ? "; Secure" : "");
  }

  private sign(type: string, sid: string, exp: number) {
    const value = Buffer.from(JSON.stringify({ type, sid, exp, nonce: randomId("n") })).toString("base64url");
    return value + "." + this.mac(value);
  }

  private mac(value: string) {
    return createHmac("sha256", this.store.secret).update(value).digest("base64url");
  }

  private verify(token: string | undefined, type: string) {
    const [value, mac, extra] = token?.split(".") ?? [];
    if (!value || !mac || extra !== undefined || !equal(mac, this.mac(value))) throw unauthorized();
    let claims: Record<string, unknown>;
    try {
      claims = asObject(JSON.parse(Buffer.from(value, "base64url").toString()));
    } catch {
      throw unauthorized();
    }
    const { sid, exp } = claims;
    if (claims.type !== type || typeof sid !== "string" || typeof exp !== "number" || exp <= Date.now()) {
      throw unauthorized();
    }
    return { sid };
  }
}
