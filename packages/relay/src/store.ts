import { randomBytes, createHash, timingSafeEqual } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomId, type AgentInfo, type TaskInfo, type User } from "../../protocol/src/index.ts";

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
interface Data {
  version: 1;
  users: StoredUser[];
  sessions: Session[];
  hosts: Host[];
  pairingCodes: Pairing[];
  uiTickets: [];
  tasks: TaskInfo[];
}

export const digest = (value: string) => createHash("sha256").update(value).digest("hex");
export const equal = (a: string, b: string) => {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
};
export const expires = (ms: number) => new Date(Date.now() + ms).toISOString();
export const isLive = (date: string) => Date.parse(date) > Date.now();

export class Store {
  readonly secret: string;
  private readonly file: string;
  private data: Data;

  constructor(dir: string, secret?: string) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.file = join(dir, "agentdeck.json");
    const secretFile = join(dir, "secret");
    if (!secret && !existsSync(secretFile)) {
      writeFileSync(secretFile, randomBytes(32).toString("hex"), { mode: 0o600, flag: "wx" });
    }
    this.secret = secret || readFileSync(secretFile, "utf8").trim();
    if (!this.secret) throw new Error("Relay secret is empty");

    if (existsSync(this.file)) {
      this.data = JSON.parse(readFileSync(this.file, "utf8")) as Data;
      if (this.data.version !== 1) throw new Error("Unsupported relay store version");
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
      this.data = { version: 1, users: [], sessions: [], hosts: [], pairingCodes: [], uiTickets: [], tasks: [] };
      this.persist(this.data);
    }
  }

  get snapshot(): Readonly<Data> { return this.data; }

  update<T>(change: (data: Data) => T): T {
    const draft = structuredClone(this.data);
    const result = change(draft);
    this.persist(draft);
    this.data = draft;
    return result;
  }

  private persist(data: Data) {
    const temp = this.file + "." + randomId("tmp");
    try {
      const fd = openSync(temp, "wx", 0o600);
      try {
        writeFileSync(fd, JSON.stringify(data) + "\n");
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(temp, this.file);
    } finally {
      if (existsSync(temp)) unlinkSync(temp);
    }
  }
}
