import { existsSync, readdirSync } from "node:fs";
import { homedir, platform } from "node:os";
import { basename, join } from "node:path";
import { findExecutable, probe, versionFrom } from "./util.ts";

/**
 * Locate the ZCode CLI (`zcode`, Z.AI's coding agent harness for GLM).
 *
 * ZCode ships as a desktop app (Electron) with a bundled CLI entry point
 * (`Contents/Resources/glm/zcode.cjs`) that supports exec mode via `--prompt`
 * and a stdio `app-server`. CLI-only installs put a `zcode` binary on PATH.
 */
export async function discoverZcode(
  platformName: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): Promise<{ command: string; args: string[]; env?: Record<string, string> } | undefined> {
  const candidates: string[] = [];
  const push = (value?: string) => { if (value) candidates.push(value); };

  // CLI on PATH first.
  if (await findExecutable("zcode")) return { command: "zcode", args: ["--prompt", "{prompt}"] };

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
    if (existsSync(cli)) return thisBundle(cli);
    // Some layouts keep the CLI at <root>/bin or <root>/cli.
    let scripts: string[] = [];
    try { scripts = readdirSync(join(root, "cli")); } catch { /* no cli dir */ }
    const maybeScript = scripts.find(entry => entry === "zcode.cjs" || entry === "zcode".concat(platformName === "win32" ? ".exe" : ""));
    if (maybeScript) return thisBundle(join(root, "cli", maybeScript));
  }

  // ~/.zcode/bin installs
  push(join(home, ".zcode", "bin", "zcode" + (platformName === "win32" ? ".exe" : "")));
  for (const candidate of candidates) {
    const found = await findExecutable(candidate);
    if (found) return { command: found, args: ["--prompt", "{prompt}"] };
  }
  return undefined;
}

function thisBundle(cli: string): { command: string; args: string[]; env: Record<string, string> } {
  return { command: cli, args: ["--prompt", "{prompt}"], env: zcodeEnv(cli) };
}

/**
 * Configure env so the bundled ZCode CLI can resolve its built-in provider
 * config and runtime resources. Without these it fails with
 * "无法定位 CLI ZCode Built-in Provider Config".
 */
export function zcodeEnv(cli: string, home: string = homedir()): Record<string, string> {
  const env: Record<string, string> = { ZCODE_RESOURCES: join(cli, "..", "..") };
  const runtimeBuiltin = findZcodeRuntimeBuiltin(home);
  // Point the CLI at a provider config file it can actually read. Prefer the
  // runtime copy the desktop app has already materialized, otherwise the one
  // bundled in the app resources path alongside the entrypoint.
  const bundled = join(cli, "..", "provider", "zcode-builtin.json");
  const fallback = join(cli, "..", "..", "..", "..", "..", "config", "provider", "zcode-builtin.json");
  const chosen = runtimeBuiltin ?? (existsSync(bundled) ? bundled : existsSync(fallback) ? fallback : undefined);
  if (chosen) env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE = chosen;
  return env;
}

function findZcodeRuntimeBuiltin(home: string): string | undefined {
  const root = join(home, ".zcode", "v2", "runtime", "provider");
  const walk = (dir: string): string | undefined => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return undefined; }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        const found = walk(full);
        if (found) return found;
      } else if (entry.isFile() && entry.name === "zcode-builtin.json") {
        return full;
      }
    }
    return undefined;
  };
  return walk(root);
}

export async function zcodeVersion(command: string): Promise<string | undefined> {
  const out = await probe(command, ["--version"]).catch(() => undefined);
  return versionFrom(out);
}