import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { ProfileSummary, User } from "./shared.ts";

export interface SessionTokens {
  accessToken: string;
  refreshToken: string;
  cookie?: string;
}

export interface StoredProfile {
  origin: string;
  email: string;
  displayName: string;
  user?: User;
  lastUsedAt: string;
  sealed?: string;
}

export interface DiskState {
  activeOrigin?: string;
  profiles: StoredProfile[];
}

export interface StoreCrypto {
  seal(plain: string): string;
  unseal(sealed: string): string;
  /** Whether sealed values can be persisted securely (OS keychain/encryption available). */
  isSecure?(): boolean;
}

export interface ActiveSession {
  origin: string;
  profile: StoredProfile;
  tokens: SessionTokens;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export class ProfileStore {
  private state: DiskState = { profiles: [] };

  constructor(private readonly filePath: string, private readonly crypto: StoreCrypto) {
    this.load();
  }

  private load(): void {
    try {
      if (!existsSync(this.filePath)) return;
      const raw = asRecord(JSON.parse(readFileSync(this.filePath, "utf8")));
      const profiles: StoredProfile[] = [];
      if (Array.isArray(raw.profiles)) {
        for (const entry of raw.profiles) {
          const item = asRecord(entry);
          if (typeof item.origin !== "string" || typeof item.email !== "string") continue;
          const user = asRecord(item.user);
          profiles.push({
            origin: item.origin,
            email: item.email,
            displayName: typeof item.displayName === "string" ? item.displayName : item.email,
            ...(typeof user.id === "string" && typeof user.email === "string"
              ? { user: { id: user.id, email: user.email, displayName: typeof user.displayName === "string" ? user.displayName : item.email, role: user.role === "admin" ? "admin" : "user" } }
              : {}),
            lastUsedAt: typeof item.lastUsedAt === "string" ? item.lastUsedAt : new Date().toISOString(),
            ...(typeof item.sealed === "string" ? { sealed: item.sealed } : {}),
          });
        }
      }
      this.state = {
        profiles,
        ...(typeof raw.activeOrigin === "string" ? { activeOrigin: raw.activeOrigin } : {}),
      };
    } catch {
      this.state = { profiles: [] };
    }
  }

  private persist(): void {
    mkdirSync(dirname(this.filePath), { recursive: true, mode: 0o700 });
    const temp = `${this.filePath}.${randomUUID()}.tmp`;
    const secure = this.crypto.isSecure ? this.crypto.isSecure() : true;
    const diskState: DiskState = secure
      ? this.state
      : {
          ...(this.state.activeOrigin ? { activeOrigin: this.state.activeOrigin } : {}),
          profiles: this.state.profiles.map(({ sealed: _sealed, ...profile }) => profile),
        };
    try {
      writeFileSync(temp, JSON.stringify(diskState, null, 2) + "\n", { mode: 0o600, flag: "wx" });
      renameSync(temp, this.filePath);
    } finally {
      rmSync(temp, { force: true });
    }
  }

  private canDecrypt(profile: StoredProfile): boolean {
    if (!profile.sealed) return false;
    try {
      const value = asRecord(JSON.parse(this.crypto.unseal(profile.sealed)));
      return typeof value.accessToken === "string" && typeof value.refreshToken === "string";
    } catch {
      return false;
    }
  }

  list(): ProfileSummary[] {
    return this.state.profiles
      .slice()
      .sort((a, b) => (b.lastUsedAt || "").localeCompare(a.lastUsedAt || ""))
      .map(profile => ({
        origin: profile.origin,
        email: profile.email,
        displayName: profile.displayName,
        authenticated: this.canDecrypt(profile),
        ...(profile.user ? { user: profile.user } : {}),
        lastUsedAt: profile.lastUsedAt,
      }));
  }

  activeOrigin(): string | undefined {
    const active = this.state.activeOrigin;
    if (active && this.state.profiles.some(profile => profile.origin === active)) return active;
    return undefined;
  }

  setActive(origin: string): void {
    if (!this.state.profiles.some(profile => profile.origin === origin)) return;
    this.state.activeOrigin = origin;
    this.persist();
  }

  getSession(origin: string): ActiveSession | undefined {
    const profile = this.state.profiles.find(item => item.origin === origin);
    if (!profile?.sealed) return undefined;
    try {
      const value = asRecord(JSON.parse(this.crypto.unseal(profile.sealed)));
      if (typeof value.accessToken !== "string" || typeof value.refreshToken !== "string") return undefined;
      return {
        origin,
        profile,
        tokens: {
          accessToken: value.accessToken,
          refreshToken: value.refreshToken,
          ...(typeof value.cookie === "string" && value.cookie ? { cookie: value.cookie } : {}),
        },
      };
    } catch {
      return undefined;
    }
  }

  getActive(): ActiveSession | undefined {
    const origin = this.activeOrigin();
    return origin ? this.getSession(origin) : undefined;
  }

  saveSession(origin: string, email: string, displayName: string, user: User | undefined, tokens: SessionTokens): void {
    const now = new Date().toISOString();
    const sealed = this.crypto.seal(JSON.stringify(tokens));
    const existing = this.state.profiles.find(profile => profile.origin === origin);
    if (existing) {
      existing.email = email;
      existing.displayName = displayName;
      if (user) existing.user = user;
      existing.lastUsedAt = now;
      existing.sealed = sealed;
    } else {
      this.state.profiles.push({
        origin, email, displayName, ...(user ? { user } : {}), lastUsedAt: now, sealed,
      });
    }
    this.state.activeOrigin = origin;
    this.persist();
  }

  updateTokens(origin: string, tokens: SessionTokens): void {
    const profile = this.state.profiles.find(item => item.origin === origin);
    if (!profile) return;
    profile.sealed = this.crypto.seal(JSON.stringify(tokens));
    profile.lastUsedAt = new Date().toISOString();
    this.persist();
  }

  clearSession(origin: string): void {
    const profile = this.state.profiles.find(item => item.origin === origin);
    if (!profile) return;
    delete profile.sealed;
    this.persist();
  }

  removeProfile(origin: string): void {
    this.state.profiles = this.state.profiles.filter(profile => profile.origin !== origin);
    if (this.state.activeOrigin === origin) delete this.state.activeOrigin;
    this.persist();
  }
}
