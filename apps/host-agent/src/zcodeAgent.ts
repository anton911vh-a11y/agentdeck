import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { findExecutable, probe, versionFrom } from "./util.ts";

/**
 * Locate the ZCode CLI (`zcode`, Z.AI's coding agent harness for GLM).
 *
 * ZCode ships as a desktop app (Electron) with a bundled CLI entry point
 * (`Contents/Resources/glm/zcode.cjs`) that supports exec mode via `--prompt`.
 * CLI-only installs put a `zcode` binary on PATH.
 */
export interface ZcodeDiscovery {
  command: string;
  args: string[];
  /** Args that print the harness version (for node-run scripts the CLI path comes first). */
  versionArgs?: string[];
  env?: Record<string, string>;
}

export async function discoverZcode(
  platformName: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): Promise<ZcodeDiscovery | undefined> {
  const candidates: string[] = [];
  const push = (value?: string) => { if (value) candidates.push(value); };

  // CLI on PATH first.
  if (await findExecutable("zcode")) return { command: "zcode", args: ["--prompt", "{prompt}"], versionArgs: ["--version"] };

  // Bundled CLI inside the desktop app bundle.
  const appResourceRoots: string[] = [];
  if (platformName === "win32") {
    if (env.PROGRAMFILES) appResourceRoots.push(join(env.PROGRAMFILES, "ZCode", "resources"));
    if (env.LOCALAPPDATA) appResourceRoots.push(join(env.LOCALAPPDATA, "Programs", "ZCode", "resources"));
  } else if (platformName === "darwin") {
    appResourceRoots.push(join(home, "Applications", "ZCode.app", "Contents", "Resources"));
    appResourceRoots.push("/Applications/ZCode.app/Contents/Resources");
  } else {
    push("/usr/lib/zcode/resources");
    push("/opt/zcode/resources");
  }

  for (const root of appResourceRoots) {
    const cli = join(root, "glm", "zcode.cjs");
    if (existsSync(cli)) return thisBundle(cli, platformName, env, home);
    // Some layouts keep the CLI at <root>/bin or <root>/cli.
    let scripts: string[] = [];
    try { scripts = readdirSync(join(root, "cli")); } catch { /* no cli dir */ }
    const maybeScript = scripts.find(entry => entry === "zcode.cjs" || entry === "zcode".concat(platformName === "win32" ? ".exe" : ""));
    if (maybeScript) return thisBundle(join(root, "cli", maybeScript), platformName, env, home);
  }

  // ~/.zcode/bin installs
  push(join(home, ".zcode", "bin", "zcode" + (platformName === "win32" ? ".exe" : "")));
  for (const candidate of candidates) {
    const found = await findExecutable(candidate);
    if (found) return { command: found, args: ["--prompt", "{prompt}"], versionArgs: ["--version"] };
  }
  return undefined;
}

/**
 * The bundled CLI is a Node script (`zcode.cjs`), not a native binary: spawn
 * it through the current Node/Electron runtime instead of executing the file
 * directly, otherwise `spawn` fails with EACCES/ENOEXEC.
 */
function thisBundle(cli: string, platformName: NodeJS.Platform, env: NodeJS.ProcessEnv, home: string): ZcodeDiscovery {
  const isNodeScript = /\.(?:c?js|mjs)$/i.test(cli);
  if (!isNodeScript) return { command: cli, args: ["--prompt", "{prompt}"], versionArgs: ["--version"], env: zcodeEnv(cli, home, platformName, env) };
  const node = env.ZCODE_NODE_EXECUTABLE || process.execPath;
  return {
    command: node,
    args: [cli, "--prompt", "{prompt}"],
    versionArgs: [cli, "--version"],
    env: zcodeEnv(cli, home, platformName, env),
  };
}

/**
 * Configure env so the bundled ZCode CLI can resolve its built-in provider
 * config and runtime resources. Without these it fails with
 * "无法定位 CLI ZCode Built-in Provider Config".
 */
export function zcodeEnv(
  cli: string,
  home: string = homedir(),
  platformName: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const resources = resourceRoot(cli);
  const out: Record<string, string> = { ZCODE_RESOURCES: resources };
  const builtin = findZcodeRuntimeBuiltin(home, platformName, env?.ZCODE_APP_VERSION)
    ?? bundledProviderConfig(cli)
    ?? legacyProviderConfig(resources);
  if (builtin) out.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE = builtin;
  return out;
}

/** Root directory that holds `glm/zcode.cjs` and the desktop resources. */
function resourceRoot(cli: string): string {
  return join(cli, "..", "..");
}

function bundledProviderConfig(cli: string): string | undefined {
  const candidates = [
    join(cli, "..", "provider", "zcode-builtin.json"),
    join(cli, "..", "..", "config", "provider", "zcode-builtin.json"),
    join(cli, "..", "..", "..", "config", "provider", "zcode-builtin.json"),
    join(cli, "..", "..", "..", "..", "..", "config", "provider", "zcode-builtin.json"),
  ];
  return candidates.find(candidate => existsSync(candidate));
}

function legacyProviderConfig(resources: string): string | undefined {
  const candidate = join(resources, "config", "provider", "zcode-builtin.json");
  return existsSync(candidate) ? candidate : undefined;
}

/**
 * The ZCode desktop app materializes the built-in provider config into
 * `~/.zcode/v2/runtime/provider/<platform>/<version>/endpoint-<id>/zcode-builtin.json`.
 * Pick the newest version (by app version, then file mtime) the CLI can read.
 */
export function findZcodeRuntimeBuiltin(
  home: string = homedir(),
  platformName: NodeJS.Platform = process.platform,
  appVersion?: string,
): string | undefined {
  const root = join(home, ".zcode", "v2", "runtime", "provider");
  // The desktop app names platform folders like "darwin-aarch64", "win32-x64",
  // "linux-x64": collect every matching folder for this OS (or all as a fallback).
  const platformPrefix = platformName === "win32" ? "win" : platformName === "darwin" ? "darwin" : "linux";
  let platformDirs: string[] = [];
  try {
    platformDirs = readdirSync(root, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && entry.name.startsWith(platformPrefix))
      .map(entry => join(root, entry.name));
  } catch { /* no runtime provider dir */ }
  // Layout: provider/<platform>/<version>/endpoint-<id>/zcode-builtin.json
  const versions: Array<{ dir: string; version: string }> = [];
  const dirsOf = (dir: string): string[] => {
    try {
      return readdirSync(dir, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => join(dir, entry.name));
    } catch { return []; }
  };
  for (const platformDir of platformDirs) {
    for (const versionDir of dirsOf(platformDir)) {
      const version = versionDir.split(/[\\/]/).pop() ?? "";
      const endpoints = dirsOf(versionDir);
      for (const dir of endpoints.length ? endpoints : [versionDir]) versions.push({ dir, version });
    }
  }
  const matching = appVersion ? versions.filter(item => item.version === appVersion) : [];
  const pool = matching.length ? matching : versions;
  pool.sort((a, b) => compareAppVersions(b.version, a.version) || newestMtimeOfFile(b.dir) - newestMtimeOfFile(a.dir));
  for (const item of pool) {
    const file = newestBuiltinFile(item.dir);
    if (file) return file;
  }
  // Last resort: any builtin file under the runtime provider directory.
  return newestBuiltinFile(root, 0, 6);
}

function newestBuiltinFile(dir: string, depth = 0, maxDepth = 4): string | undefined {
  let companions: string[] = [];
  let dirs: string[] = [];
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name === "zcode-builtin.json") companions.push(join(dir, entry.name));
      else if (entry.isDirectory() && depth < maxDepth) dirs.push(join(dir, entry.name));
    }
  } catch { return undefined; }
  const nested = dirs.map(sub => newestBuiltinFile(sub, depth + 1, maxDepth)).filter((value): value is string => Boolean(value));
  const all = [...companions, ...nested];
  return all.sort((a, b) => newestMtimeOfFile(b) - newestMtimeOfFile(a))[0];
}

function newestMtimeOfFile(path: string): number {
  try { return statSync(path).mtimeMs; } catch { return 0; }
}

export function compareAppVersions(a: string, b: string): number {
  const va = a.split("/").pop() ?? a;
  const vb = b.split("/").pop() ?? b;
  const pa = va.split(/[.\-]/).map(part => Number.parseInt(part, 10) || 0);
  const pb = vb.split(/[.\-]/).map(part => Number.parseInt(part, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff) return diff;
  }
  return 0;
}

export async function zcodeVersion(command: string): Promise<string | undefined> {
  const out = await probe(command, ["--version"]).catch(() => undefined);
  return versionFrom(out);
}
