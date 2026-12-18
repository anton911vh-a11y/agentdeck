import { randomBytes, createHash, timingSafeEqual } from "node:crypto";
import {
  closeSync, copyFileSync, existsSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { randomId, type AgentInfo, type Room, type TaskInfo, type User } from "../../protocol/src/index.ts";

export interface StoredUser extends User { passwordHash: string; salt: string }
export interface Session {
  id: string;
  userId: string;
  refreshTokenHash: string;
  createdAt: string;
  lastUsedAt: string;
  expiresAt: string;
  revoked: boolean;
}
export interface Host {
  id: string;
  ownerId: string;
  name: string;
  platform: string;
  version: string;
  hostTokenHash: string;
  pairedAt: string;
  lastSeen: string | null;
  agents: AgentInfo[];
}
interface Pairing {
  code: string;
  ownerId: string;
  createdAt: string;
  expiresAt: string;
  used: boolean;
}
export interface StoredLeaderRun {
  roomId: string;
  parentTaskId: string;
  parentTitle: string;
  leaderId: string;
  projectPath?: string;
  finalized: boolean;
  requestedBy?: string;
  subtasks: Array<{
    plan: {
      title: string; prompt: string; assignee: string; hostId: string; agentId: string;
      model?: string; maxAttempts: number;
    };
    roomTaskId?: string;
    attempts: number;
    status: "pending" | "running" | "done" | "error";
    relayTaskId?: string;
    artifact?: string;
    summary?: string;
  }>;
}

interface Data {
  version: 1;
  users: StoredUser[];
  sessions: Session[];
  hosts: Host[];
  pairingCodes: Pairing[];
  uiTickets: [];
  tasks: TaskInfo[];
  rooms: Room[];
  leaderRuns: StoredLeaderRun[];
}

export interface StoreOptions {
  /** Delay used to coalesce deferred (non-critical) writes such as last-seen timestamps. */
  persistDelayMs?: number;
}

export const digest = (value: string) => createHash("sha256").update(value).digest("hex");
export const equal = (a: string, b: string) => {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
};
export const expires = (ms: number) => new Date(Date.now() + ms).toISOString();
export const isLive = (date: string) => Date.parse(date) > Date.now();

function freshData(): Data {
  return { version: 1, users: [], sessions: [], hosts: [], pairingCodes: [], uiTickets: [], tasks: [], rooms: [], leaderRuns: [] };
}

function containsRooms(parsed: Partial<Data> | null): boolean {
  return Boolean(parsed && Array.isArray(parsed.rooms));
}

function parseData(raw: string): Data {
  const parsed = JSON.parse(raw) as Partial<Data> | null;
  if (!parsed || typeof parsed !== "object" || parsed.version !== 1 ||
      !Array.isArray(parsed.users) || !Array.isArray(parsed.sessions) || !Array.isArray(parsed.hosts) ||
      !Array.isArray(parsed.pairingCodes) || !Array.isArray(parsed.tasks)) {
    throw new Error("Unsupported relay store version or shape");
  }
  return {
    version: 1,
    users: parsed.users,
    sessions: parsed.sessions,
    hosts: parsed.hosts,
    pairingCodes: parsed.pairingCodes,
    uiTickets: [],
    tasks: parsed.tasks,
    rooms: containsRooms(parsed) ? parsed.rooms! : [],
    leaderRuns: parsed && Array.isArray((parsed as Partial<Data>).leaderRuns) ? (parsed as Partial<Data>).leaderRuns! : [],
  };
}

export class Store {
  readonly secret: string;
  private readonly file: string;
  private readonly backupFile: string;
  private readonly persistDelayMs: number;
  private data: Data;
  private pendingPersist?: NodeJS.Timeout;
  private dirty = false;

  constructor(dir: string, secret?: string, options: StoreOptions = {}) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.file = join(dir, "agentdeck.json");
    this.backupFile = this.file + ".bak";
    this.persistDelayMs = options.persistDelayMs ?? 1000;
    const secretFile = join(dir, "secret");
    if (!secret && !existsSync(secretFile)) {
      writeFileSync(secretFile, randomBytes(32).toString("hex"), { mode: 0o600, flag: "wx" });
    }
    this.secret = secret || readFileSync(secretFile, "utf8").trim();
    if (!this.secret) throw new Error("Relay secret is empty");

    if (existsSync(this.file)) {
      this.data = this.loadExisting();
      // Bootstrap URLs are ephemeral and must never be written to disk.
      let needsPersist = false;
      if (this.data.uiTickets.length) {
        this.data.uiTickets = [];
        needsPersist = true;
      }
      if (this.data.users.length > 0 && !this.data.users.some(u => u.role === "admin")) {
        const earliest = [...this.data.users].sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0];
        for (const u of this.data.users) {
          u.role = u.id === earliest.id ? "admin" : (u.role ?? "user");
        }
        needsPersist = true;
      } else if (this.data.users.some(u => !u.role)) {
        for (const u of this.data.users) {
          if (!u.role) u.role = "user";
        }
        needsPersist = true;
      }
      if (needsPersist) this.persist(this.data);
    } else {
      this.data = freshData();
      this.persist(this.data);
    }
  }

  get snapshot(): Readonly<Data> { return this.data; }

  update<T>(change: (data: Data) => T, options: { deferred?: boolean } = {}): T {
    const draft = structuredClone(this.data);
    const result = change(draft);
    if (options.deferred) {
      this.data = draft;
      this.dirty = true;
      this.schedulePersist();
    } else {
      this.persist(draft);
      this.data = draft;
      this.clearPending();
    }
    return result;
  }

  /** Write any deferred mutations to disk immediately. */
  flush(): void {
    if (this.pendingPersist) {
      clearTimeout(this.pendingPersist);
      this.pendingPersist = undefined;
    }
    if (!this.dirty) return;
    this.dirty = false;
    try {
      this.persist(this.data);
    } catch (error) {
      this.dirty = true;
      throw error;
    }
  }

  private clearPending(): void {
    if (this.pendingPersist) {
      clearTimeout(this.pendingPersist);
      this.pendingPersist = undefined;
    }
    this.dirty = false;
  }

  private schedulePersist(): void {
    if (this.pendingPersist) return;
    this.pendingPersist = setTimeout(() => {
      this.pendingPersist = undefined;
      if (!this.dirty) return;
      this.dirty = false;
      try {
        this.persist(this.data);
      } catch {
        this.dirty = true;
        this.schedulePersist();
      }
    }, this.persistDelayMs);
    this.pendingPersist.unref?.();
  }

  private loadExisting(): Data {
    try {
      return parseData(readFileSync(this.file, "utf8"));
    } catch (error) {
      const corrupt = `${this.file}.corrupt-${Date.now()}`;
      try { renameSync(this.file, corrupt); } catch { /* best-effort quarantine */ }
      if (existsSync(this.backupFile)) {
        try {
          const recovered = parseData(readFileSync(this.backupFile, "utf8"));
          this.persist(recovered);
          return recovered;
        } catch { /* fall through to the original error */ }
      }
      throw new Error(`Relay store ${this.file} is corrupt and no valid backup is available`, { cause: error });
    }
  }

  private persist(data: Data): void {
    const temp = this.file + "." + randomId("tmp");
    try {
      const fd = openSync(temp, "wx", 0o600);
      try {
        writeFileSync(fd, JSON.stringify(data) + "\n");
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      this.backupCurrent();
      renameSync(temp, this.file);
    } finally {
      if (existsSync(temp)) unlinkSync(temp);
    }
  }

  private backupCurrent(): void {
    if (!existsSync(this.file)) return;
    try {
      if (existsSync(this.backupFile)) unlinkSync(this.backupFile);
    } catch { /* an old backup that cannot be removed will be overwritten below */ }
    try {
      linkSync(this.file, this.backupFile);
    } catch {
      try { copyFileSync(this.file, this.backupFile); } catch { /* backup is best-effort */ }
    }
  }
}
