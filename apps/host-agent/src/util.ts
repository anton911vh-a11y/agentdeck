import { spawn, type ChildProcess } from "node:child_process";
import { constants } from "node:fs";
import { access, realpath, stat } from "node:fs/promises";
import { delimiter, isAbsolute, relative, resolve, sep, win32 } from "node:path";
import { homedir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { killWinProcessTree, prepareSpawn } from "@agentdeck/acp-bridge";

export { killWinProcessTree, prepareSpawn };

export class HostError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

export function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new HostError("bad-request", "Expected an object");
  }
  return value as Record<string, unknown>;
}

export function string(value: unknown, field: string, allowEmpty = false): string {
  if (typeof value !== "string" || (!allowEmpty && !value.trim()) || value.includes("\0")) {
    throw new HostError("bad-request", `Invalid ${field}`);
  }
  return value;
}

export function optionalString(value: unknown, field: string): string | undefined {
  return value === undefined ? undefined : string(value, field);
}

export function windowsExtraBins(env = process.env, home = homedir()): string[] {
  const dirs = [
    env.APPDATA ? win32.join(env.APPDATA, "npm") : undefined,
    env.LOCALAPPDATA ? win32.join(env.LOCALAPPDATA, "pnpm") : undefined,
    win32.join(home, ".local", "bin"),
    win32.join(home, ".cargo", "bin"),
    win32.join(home, "scoop", "shims"),
    env.LOCALAPPDATA ? win32.join(env.LOCALAPPDATA, "Microsoft", "WindowsApps") : undefined,
  ];
  return dirs.filter((dir): dir is string => Boolean(dir));
}

export async function findExecutable(
  command: string,
  extraDirs: string[] = [],
  platform: NodeJS.Platform = process.platform,
): Promise<string | undefined> {
  const isWin = platform === "win32";
  const hasSlash = command.includes("/") || (isWin && command.includes("\\"));
  const joinFor = (dir: string, name: string) =>
    (isWin && (dir.includes("\\") || /^[a-z]:/i.test(dir))) ? win32.resolve(dir, name) : resolve(dir, name);
  const searchDirs = [
    ...(process.env.PATH ?? "").split(isWin ? ";" : delimiter).filter(Boolean),
    ...extraDirs,
    ...(isWin ? windowsExtraBins() : []),
  ];
  const paths = hasSlash
    ? [isWin && !command.includes("/") ? win32.resolve(command) : resolve(command)]
    : [...new Set(searchDirs)].map(dir => joinFor(dir, command));

  let extensions = [""];
  if (isWin) {
    if (/\.(?:exe|cmd|bat|com)$/i.test(command)) {
      extensions = [""];
    } else {
      const pathext = (process.env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM")
        .split(";")
        .map(ext => ext.trim().toLowerCase())
        .filter(Boolean);
      extensions = [...new Set([...pathext, ".exe", ".cmd", ".bat", ""])];
    }
  }

  const mode = isWin ? constants.F_OK : constants.X_OK;
  for (const path of paths) {
    for (const extension of extensions) {
      const file = path + extension;
      try {
        await access(file, mode);
        if ((await stat(file)).isFile()) return file;
      } catch {
        // Try the next PATH entry.
      }
    }
  }
}

export function isWithinRoot(canonical: string, canonicalRoot: string, platform: NodeJS.Platform = process.platform): boolean {
  if (platform === "win32") {
    const rel = win32.relative(canonicalRoot.toLowerCase(), canonical.toLowerCase());
    return rel !== ".." && !rel.startsWith(".." + win32.sep) && !win32.isAbsolute(rel);
  }
  const rel = relative(canonicalRoot, canonical);
  return rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
}

const SENSITIVE_PATH_SEGMENTS = new Set([
  ".ssh", ".gnupg", ".aws", ".agentdeck", ".dsh", ".kube", ".claude", ".codex", "keychains",
]);

export function isSensitivePath(targetPath: string): boolean {
  return targetPath.split(/[\\/]+/).filter(Boolean).some(seg => SENSITIVE_PATH_SEGMENTS.has(seg.toLowerCase()));
}

export async function validateCwd(cwd: string, roots: string[]): Promise<string> {
  if (!isAbsolute(cwd)) throw new HostError("bad-request", "Workspace must be an absolute path");
  let canonical: string;
  try {
    canonical = await realpath(cwd);
    if (!(await stat(canonical)).isDirectory()) throw new Error();
  } catch {
    throw new HostError("bad-request", "Workspace directory does not exist");
  }
  if (isSensitivePath(canonical)) throw new HostError("forbidden", "Workspace path is restricted");
  for (const root of roots) {
    const canonicalRoot = await realpath(root).catch(() => undefined);
    if (!canonicalRoot) continue;
    if (isWithinRoot(canonical, canonicalRoot)) return canonical;
  }
  throw new HostError("forbidden", "Workspace is outside the allowed directories");
}

export const detached = process.platform !== "win32";

export function signalChild(child: ChildProcess, signal: NodeJS.Signals | 0): boolean {
  if (!child.pid) return false;
  try {
    if (detached) process.kill(-child.pid, signal);
    else return child.kill(signal);
    return true;
  } catch {
    return false;
  }
}

export async function stopChild(child: ChildProcess): Promise<void> {
  if (process.platform === "win32") {
    killWinProcessTree(child.pid);
    try { child.kill(); } catch {}
    for (let attempt = 0; attempt < 20; attempt++) {
      await delay(100);
      if (!signalChild(child, 0)) return;
    }
    return;
  }
  if (!signalChild(child, "SIGTERM")) return;
  for (let attempt = 0; attempt < 20; attempt++) {
    await delay(100);
    if (!signalChild(child, 0)) return;
  }
  signalChild(child, "SIGKILL");
}

export async function probe(
  command: string, args: string[], env?: Record<string, string>, outputLimit = 8192, timeoutMs = 3_000,
): Promise<string | undefined> {
  return new Promise(resolve => {
    const prepared = prepareSpawn(command, args);
    const child = spawn(prepared.command, prepared.args, {
      env: { ...process.env, ...env }, detached, stdio: ["ignore", "pipe", "pipe"], shell: false,
      windowsHide: true, windowsVerbatimArguments: prepared.windowsVerbatimArguments,
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      if (process.platform === "win32") killWinProcessTree(child.pid);
      signalChild(child, "SIGKILL");
      resolve(undefined);
    }, timeoutMs);
    child.stdout.on("data", chunk => {
      if (stdout.length < outputLimit) stdout += String(chunk).slice(0, outputLimit - stdout.length);
    });
    child.stderr.on("data", chunk => {
      if (stderr.length < outputLimit) stderr += String(chunk).slice(0, outputLimit - stderr.length);
    });
    child.once("error", () => { clearTimeout(timer); resolve(undefined); });
    child.once("close", code => {
      clearTimeout(timer);
      resolve(code === 0 ? (stdout.trim() || stderr.trim()) : undefined);
    });
  });
}

export function versionFrom(output: string | undefined): string | undefined {
  return output?.match(/\bv?(\d+\.\d+(?:\.\d+)?(?:[-+][\w.-]+)?)\b/)?.[1];
}

export function relayOrigin(value: string): string {
  try {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password ||
        url.pathname !== "/" || url.search || url.hash) throw new Error();
    return url.origin;
  } catch {
    throw new HostError("bad-request", "Relay URL must be an HTTP(S) origin");
  }
}

