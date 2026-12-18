import { execFile } from "node:child_process";
import type { AgentQuotaInfo, UsageLimitWindow } from "@agentdeck/protocol";
import { createDecipheriv, pbkdf2Sync } from "node:crypto";
import { access, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join, win32 } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

let originalFsChecked = false;
let originalFsModule: { existsSync?: (path: string) => boolean } | undefined;
function getOriginalFs(): { existsSync?: (path: string) => boolean } | undefined {
  if (!originalFsChecked) {
    originalFsChecked = true;
    try {
      originalFsModule = createRequire(import.meta.url)("original-fs") as { existsSync?: (path: string) => boolean };
    } catch {
      originalFsModule = undefined;
    }
  }
  return originalFsModule;
}
function hasOriginalFs(): boolean {
  return Boolean(originalFsChecked ? originalFsModule : (() => getOriginalFs())());
}
async function fileExists(path: string): Promise<boolean> {
  // Electron patches require("node:fs") so paths ending in .asar are opened as
  // archives. That breaks access() for another app's app.asar (MultiTool's).
  // Electron exposes the unpatched filesystem as "original-fs"; use it when present.
  if (hasOriginalFs()) {
    try { return Boolean((getOriginalFs() as { existsSync?: (path: string) => boolean })?.existsSync?.(path)); } catch { /* fall back */ }
  }
  try { await access(path); return true; } catch { return false; }
}

/** Locate the MultiTool (GigaTool desktop) app.asar from its executable. */
export async function findMultiToolAsar(executable: string): Promise<string | undefined> {
  const relativeCandidates = ["../Resources/app.asar", "../resources/app.asar", "resources/app.asar", "app.asar"];
  let dir = dirname(executable);
  for (let depth = 0; depth < 6; depth++) {
    for (const rel of relativeCandidates) {
      const candidate = join(dir, rel);
      if (await fileExists(candidate)) return candidate;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

/**
 * Find the MultiTool desktop executable. MultiTool is an Electron fork of
 * OpenCode by GigaTool; its bundled engine can be started headlessly via
 * ELECTRON_RUN_AS_NODE without opening a second GUI window.
 */
export async function discoverMultiTool(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): Promise<string | undefined> {
  const candidates: string[] = [];
  if (env.MULTITOOL_EXECUTABLE) candidates.push(env.MULTITOOL_EXECUTABLE);
  if (env.GIGATOOL_EXECUTABLE) candidates.push(env.GIGATOOL_EXECUTABLE);
  if (platform === "darwin") {
    candidates.push(
      join(home, "Applications", "MultiTool.app", "Contents", "MacOS", "MultiTool"),
      "/Applications/MultiTool.app/Contents/MacOS/MultiTool",
    );
  } else if (platform === "win32") {
    if (env.LOCALAPPDATA) {
      candidates.push(
        win32.join(env.LOCALAPPDATA, "Programs", "MultiTool", "MultiTool.exe"),
        win32.join(env.LOCALAPPDATA, "Programs", "multitool", "MultiTool.exe"),
        win32.join(env.LOCALAPPDATA, "MultiTool", "MultiTool.exe"),
      );
    }
    if (env.ProgramFiles) candidates.push(win32.join(env.ProgramFiles, "MultiTool", "MultiTool.exe"));
  } else {
    candidates.push("/opt/MultiTool/MultiTool", "/opt/multitool/multitool", "/usr/bin/multitool", "/usr/local/bin/multitool");
  }
  for (const candidate of candidates) {
    if (await fileExists(candidate) && await findMultiToolAsar(candidate)) return candidate;
  }
  return undefined;
}

/** Candidate Electron user-data directories where MultiTool keeps opencode.settings. */
export async function findMultiToolSettingsPath(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): Promise<string | undefined> {
  const candidates: string[] = [];
  if (env.MULTITOOL_SETTINGS_PATH) candidates.push(env.MULTITOOL_SETTINGS_PATH);
  if (platform === "darwin") {
    candidates.push(
      join(home, "Library", "Application Support", "ai.gigatool.desktop", "opencode.settings"),
      join(home, "Library", "Application Support", "MultiTool", "opencode.settings"),
    );
  } else if (platform === "win32") {
    if (env.APPDATA) {
      candidates.push(win32.join(env.APPDATA, "ai.gigatool.desktop", "opencode.settings"));
      candidates.push(win32.join(env.APPDATA, "MultiTool", "opencode.settings"));
    }
  } else {
    candidates.push(
      join(home, ".config", "ai.gigatool.desktop", "opencode.settings"),
      join(home, ".config", "MultiTool", "opencode.settings"),
      join(home, ".config", "multitool", "opencode.settings"),
    );
  }
  for (const candidate of candidates) {
    if (await fileExists(candidate)) return candidate;
  }
  return undefined;
}

/** Decrypt Electron safeStorage data on macOS (Chromium OSCrypt v10, AES-128-CBC). */
async function decryptMacSafeStorage(encoded: string): Promise<string | undefined> {
  const buffer = Buffer.from(encoded, "base64");
  if (buffer.length < 4 || buffer.subarray(0, 3).toString() !== "v10") return undefined;
  let key: string;
  try {
    const { stdout } = await execFileAsync(
      "security",
      ["find-generic-password", "-a", "MultiTool Key", "-s", "MultiTool Safe Storage", "-w"],
      { timeout: 4_000, encoding: "utf8" },
    );
    key = String(stdout).trim();
  } catch {
    return undefined;
  }
  if (!key) return undefined;
  try {
    const derived = pbkdf2Sync(key, "saltysalt", 1003, 16, "sha1");
    const decipher = createDecipheriv("aes-128-cbc", derived, Buffer.alloc(16, 0x20));
    return Buffer.concat([decipher.update(buffer.subarray(3)), decipher.final()]).toString("utf8");
  } catch {
    return undefined;
  }
}

/** Path to the MultiTool chat database (for fast offline session listing). */
export async function findMultiToolDatabasePath(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): Promise<string | undefined> {
  const candidates: string[] = [];
  if (env.MULTITOOL_DB_PATH) candidates.push(env.MULTITOOL_DB_PATH);
  if (platform === "win32") {
    if (env.LOCALAPPDATA) candidates.push(win32.join(env.LOCALAPPDATA, "gigatool", "opencode.db"));
    if (env.APPDATA) candidates.push(win32.join(env.APPDATA, "gigatool", "opencode.db"));
    candidates.push(win32.join(home, ".local", "share", "gigatool", "opencode.db"));
  } else {
    candidates.push(join(home, ".local", "share", "gigatool", "opencode.db"));
  }
  for (const candidate of candidates) {
    if (await fileExists(candidate)) return candidate;
  }
  return undefined;
}

export interface MultiToolGatewayToken {
  token: string;
  source: "env" | "plaintext" | "keychain";
}

/**
 * Read the GigaTool install token that gives the MultiTool engine access to
 * the configured DeepSeek gateway (and the model catalog). This token belongs
 * to the local user and is only passed to the child sidecar environment; it
 * is never logged or sent to Relay.
 */
export async function readMultiToolGatewayToken(): Promise<MultiToolGatewayToken | undefined> {
  const envToken = process.env.GIGATOOL_INSTALL_TOKEN || process.env.MULTITOOL_INSTALL_TOKEN
    || process.env.GIGATOOL_DEEPSEEK_GATEWAY_TOKEN;
  if (envToken) return { token: envToken, source: "env" };
  const settingsPath = await findMultiToolSettingsPath();
  if (!settingsPath) return undefined;
  let settings: Record<string, unknown>;
  try {
    settings = JSON.parse(await readFile(settingsPath, "utf8")) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  const plain = settings.gigatoolInstallTokenPlain;
  if (typeof plain === "string" && plain.trim()) return { token: plain.trim(), source: "plaintext" };
  const encrypted = settings.gigatoolInstallTokenEnc;
  if (typeof encrypted === "string" && encrypted && process.platform === "darwin") {
    const token = await decryptMacSafeStorage(encrypted);
    if (token) return { token, source: "keychain" };
  }
  return undefined;
}

const MULTITOOL_FLASH41_CATALOG_ENTRY = {
  name: "DeepSeek V4.1 Flash",
  family: "deepseek-flash",
  release_date: "",
  attachment: true,
  reasoning: true,
  temperature: true,
  tool_call: true,
  interleaved: { field: "reasoning_content" },
  cost: { input: 0.572, output: 1.716, cache_read: 0.0572 },
  limit: { context: 632000, input: 620000, output: 32000 },
  modalities: { input: ["text"], output: ["text"] },
  transport: "chat",
  efforts: ["low", "medium", "high", "max"],
  aliases: ["self-opt/deepseek-v4.1-flash"],
};

const MULTITOOL_GIGACHAT4_CATALOG_ENTRY = {
  name: "GigaChat 4",
  release_date: "2026-11-26",
  transport: "chat",
  attachment: false,
  reasoning: true,
  efforts: ["high", "low"],
  tool_call: true,
  limit: { context: 311296, output: 32000 },
  modalities: { input: ["text"], output: ["text"] },
};

export interface MultiToolModelCatalog {
  version: 1;
  providers: Record<string, { models: Record<string, unknown>; [key: string]: unknown }>;
}

/**
 * MultiTool's gateway supplies its provider/model catalog through `/me`.
 * The desktop main process normally injects it into the sidecar via
 * GIGATOOL_MODEL_CATALOG. When we start the sidecar ourselves, we have to
 * fetch the same catalog and additionally restore models that the app's
 * startup catalog ships locally (DeepSeek V4.1 Flash and GigaChat 4).
 */
export async function readMultiToolModelCatalog(token: string | undefined): Promise<MultiToolModelCatalog | undefined> {
  if (!token) return undefined;
  const bases = ["https://gw.gigatool.app", "https://gw2.gigatool.app", "https://gw3.multitool.works", "https://gw4.multitool.works"];
  for (const base of bases) {
    try {
      const response = await fetch(base + "/me", {
        headers: { Authorization: "Bearer " + token, Accept: "application/json" },
        signal: AbortSignal.timeout(8_000),
      });
      if (!response.ok) continue;
      const body = await response.json() as Record<string, unknown>;
      const rawCatalog = ((body.models as Record<string, unknown> | undefined)?.catalog) as Record<string, unknown> | undefined;
      const rawProviders = rawCatalog?.providers as Record<string, Record<string, unknown>> | undefined;
      if (!rawCatalog || rawCatalog.version !== 1 || !rawProviders || typeof rawProviders !== "object") continue;
      const providers: Record<string, { models: Record<string, unknown>; [key: string]: unknown }> = {};
      for (const [providerId, provider] of Object.entries(rawProviders)) {
        providers[providerId] = { ...provider, models: { ...((provider?.models as Record<string, unknown> | undefined) ?? {}) } };
      }
      const deepseek = providers.deepseek ?? { models: {} };
      if (!deepseek.models["deepseek-v4.1-flash"]) deepseek.models["deepseek-v4.1-flash"] = MULTITOOL_FLASH41_CATALOG_ENTRY;
      providers.deepseek = deepseek;
      const gigachat = providers.gigachat ?? { models: {} };
      if (!gigachat.models["GigaChat-4-Reasoning"]) gigachat.models["GigaChat-4-Reasoning"] = MULTITOOL_GIGACHAT4_CATALOG_ENTRY;
      providers.gigachat = gigachat;
      return { version: 1, providers };
    } catch {
      // Try the next gateway mirror.
    }
  }
  return undefined;
}

/** Daily gateway readout for a device: `GET /me` → `budgets`. */
export interface MultiToolQuotaFetch {
  budgets: Record<string, unknown>;
  probation?: { active?: boolean; until?: string };
}

/**
 * Read the daily budget counters from MultiTool's gateway. The same `/me`
 * endpoint returns the model catalog and the per-device daily allowances
 * (DeepSeek Flash 4 / Flash 4.1, GigaChat, uploads, search). The token is
 * only sent to the gateway and is never logged.
 */
export async function readMultiToolQuota(token: string | undefined): Promise<MultiToolQuotaFetch | undefined> {
  if (!token) return undefined;
  const bases = ["https://gw.gigatool.app", "https://gw2.gigatool.app", "https://gw3.multitool.works", "https://gw4.multitool.works"];
  for (const base of bases) {
    try {
      const response = await fetch(base + "/me", {
        headers: { Authorization: "Bearer " + token, Accept: "application/json" },
        signal: AbortSignal.timeout(8_000),
      });
      if (!response.ok) continue;
      const body = await response.json() as Record<string, unknown>;
      const budgets = body.budgets;
      if (!budgets || typeof budgets !== "object" || Array.isArray(budgets)) continue;
      const probation = body.probation && typeof body.probation === "object" && !Array.isArray(body.probation)
        ? body.probation as { active?: boolean; until?: string }
        : undefined;
      return { budgets: budgets as Record<string, unknown>, ...(probation ? { probation } : {}) };
    } catch {
      // Try the next gateway mirror.
    }
  }
  return undefined;
}

interface MultiToolCounter {
  limit: number | null;
  used: number | null;
  reserved: number;
  available: boolean;
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function counterOf(value: unknown): MultiToolCounter | undefined {
  const rec = recordOf(value);
  if (!rec) return undefined;
  const limit = typeof rec.limit === "number" && Number.isFinite(rec.limit)
    ? rec.limit
    : rec.limit === null ? null : undefined;
  const used = typeof rec.used === "number" && Number.isFinite(rec.used)
    ? rec.used
    : rec.used === null ? null : undefined;
  if (limit === undefined || used === undefined) return undefined;
  const reserved = typeof rec.reserved === "number" && Number.isFinite(rec.reserved) ? rec.reserved : 0;
  return { limit, used, reserved, available: rec.available !== false };
}

/** Used fraction in percent, matching MultiTool's budgetLeftPercent rounding. */
function counterUsedPercent(counter: MultiToolCounter): number | undefined {
  if (counter.limit === null || counter.limit <= 0 || counter.used === null) return undefined;
  const used = counter.used + counter.reserved;
  return Math.max(0, Math.min(100, Math.round((used / counter.limit) * 100)));
}

function compactNumber(value: number): string {
  if (Math.abs(value) < 1000) return String(Math.round(value));
  try {
    return new Intl.NumberFormat("ru-RU", { notation: "compact", maximumFractionDigits: 1 }).format(value);
  } catch {
    return String(Math.round(value));
  }
}

/**
 * Convert MultiTool's `/me` → `budgets` payload into the shared quota shape.
 *
 * Mirrors MultiTool's own "Дневные лимиты" dialog:
 *  - DeepSeek Flash 4.1 — `deepseekModelAllowances.flash41`,
 *  - DeepSeek Flash 4 — `deepseekModelAllowances.flash4`, falling back to the
 *    legacy `deepseekAllowance` counter,
 *  - GigaChat 4 MoA — unlimited whenever the catalog exposes it,
 *  - everything resets daily at `resetAt`.
 */
export function parseMultiToolQuota(input: MultiToolQuotaFetch | undefined): AgentQuotaInfo | undefined {
  const budgets = recordOf(input?.budgets);
  if (!budgets) return undefined;
  const resetAt = typeof budgets.resetAt === "string" && budgets.resetAt ? budgets.resetAt : undefined;
  const allowances = recordOf(budgets.deepseekModelAllowances);
  const flash41 = counterOf(allowances?.flash41);
  const flash4 = counterOf(allowances?.flash4) ?? counterOf(budgets.deepseekAllowance);

  const windows: UsageLimitWindow[] = [];
  const summaryParts: string[] = [];
  const addWindow = (id: string, title: string, counter: MultiToolCounter | undefined) => {
    if (!counter || !counter.available) return;
    const usedPercent = counterUsedPercent(counter);
    if (usedPercent === undefined) return;
    windows.push({
      id,
      group: "DeepSeek",
      label: `${title} · День`,
      usedPercent,
      windowMinutes: 1440,
      ...(resetAt ? { resetsAt: resetAt } : {}),
    });
    const left = 100 - usedPercent;
    summaryParts.push(`${title}: ${left}%${counter.used !== null && counter.limit ? ` (${compactNumber(counter.used)} из ${compactNumber(counter.limit)})` : ""}`);
  };
  addWindow("flash41", "DeepSeek Flash 4.1", flash41);
  addWindow("flash4", "DeepSeek Flash 4", flash4);

  const tokens = counterOf(budgets.deepseekTokens);
  if (tokens && tokens.used !== null) {
    summaryParts.push(tokens.limit === null
      ? `Токены DeepSeek: ${compactNumber(tokens.used)} сегодня`
      : `Токены DeepSeek: ${compactNumber(tokens.used)} из ${compactNumber(tokens.limit)}`);
  }

  const gigachat = counterOf(budgets.gigachatChat);
  if (gigachat && gigachat.limit === null) {
    summaryParts.push("GigaChat 4 MoA: безлимитно");
  } else if (gigachat && gigachat.used !== null && gigachat.limit) {
    summaryParts.push(`GigaChat: ${compactNumber(gigachat.used)} из ${compactNumber(gigachat.limit)}`);
  }

  if (windows.length === 0 && summaryParts.length === 0) return undefined;
  const exhausted = windows.length > 0 && windows.every(w => w.usedPercent >= 100);
  return {
    exhausted,
    planType: "MultiTool",
    summary: summaryParts.join(" · "),
    ...(resetAt ? { resetsAt: resetAt } : {}),
    windows,
  };
}

/** Environment expected by the MultiTool sidecar for the GigaTool DeepSeek gateway. */
export function multiToolGatewayEnv(token: string | undefined): Record<string, string> {
  const gateway = "https://gw.gigatool.app";
  const fallback = "https://gw2.gigatool.app";
  const env: Record<string, string> = {
    GIGATOOL_GATEWAY_URL: gateway,
    MULTITOOL_GATEWAY_URL: gateway,
    GIGATOOL_GATEWAY_URLS: `${gateway},${fallback}`,
    MULTITOOL_GATEWAY_URLS: `${gateway},${fallback}`,
    GIGATOOL_GATEWAY_WEIGHTED: "0",
  };
  if (!token) return env;
  return {
    ...env,
    GIGATOOL_INSTALL_TOKEN: token,
    MULTITOOL_INSTALL_TOKEN: token,
    GIGATOOL_DEEPSEEK_GATEWAY_TOKEN: token,
    GIGATOOL_DEEPSEEK_VIA_GATEWAY: "1",
    DEEPSEEK_API_KEY: token,
    GIGATOOL_SHARE_TOKEN: token,
    MULTITOOL_SHARE_TOKEN: token,
  };
}