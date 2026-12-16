import { execFile } from "node:child_process";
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