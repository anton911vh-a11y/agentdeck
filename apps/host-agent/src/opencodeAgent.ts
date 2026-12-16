import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join, win32 } from "node:path";
import { findExecutable, probe } from "./util.ts";

/** True when an OpenCode CLI supports the Agent Client Protocol server. */
export async function supportsOpencodeAcp(command: string): Promise<boolean> {
  const help = await probe(command, ["acp", "--help"]).catch(() => undefined);
  return Boolean(help && /agent client protocol/i.test(help));
}

async function versionedCli(root: string, fileName: string): Promise<string[]> {
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  return entries
    .filter(entry => entry.isDirectory())
    .map(entry => entry.name)
    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
    .map(version => join(root, version, fileName));
}

/**
 * Locate the OpenCode CLI. The desktop app ships a standalone `opencode-cli`
 * inside its Application Support directory and does not put it on PATH;
 * CLI-only installs usually use ~/.opencode/bin or ~/.local/bin.
 */
export async function discoverOpencode(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): Promise<string | undefined> {
  const candidates: string[] = [];
  const push = (value?: string) => { if (value) candidates.push(value); };
  if (platform === "win32") {
    push(win32.join(home, ".opencode", "bin", "opencode.exe"));
    push(win32.join(home, ".local", "bin", "opencode.exe"));
    if (env.LOCALAPPDATA) {
      push(win32.join(env.LOCALAPPDATA, "Programs", "opencode", "opencode.exe"));
      push(win32.join(env.LOCALAPPDATA, "Programs", "OpenCode", "opencode.exe"));
    }
    const cliRoots = [
      env.APPDATA ? win32.join(env.APPDATA, "ai.opencode.desktop", "cli") : undefined,
      env.LOCALAPPDATA ? win32.join(env.LOCALAPPDATA, "ai.opencode.desktop", "cli") : undefined,
      win32.join(home, ".config", "opencode", "cli"),
    ].filter((item): item is string => Boolean(item));
    for (const root of cliRoots) {
      const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
      const versions = entries.filter(e => e.isDirectory()).map(e => e.name)
        .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
      for (const version of versions) push(win32.join(root, version, "opencode-cli.exe"));
    }
  } else {
    push(join(home, ".opencode", "bin", "opencode"));
    push(join(home, ".local", "bin", "opencode"));
    if (platform === "darwin") {
      const root = join(home, "Library", "Application Support", "ai.opencode.desktop", "cli");
      candidates.push(...await versionedCli(root, "opencode-cli"));
    } else {
      candidates.push(...await versionedCli(join(home, ".config", "opencode", "cli"), "opencode-cli"));
      candidates.push(...await versionedCli(join(home, ".local", "share", "opencode", "cli"), "opencode-cli"));
      push("/opt/opencode/bin/opencode");
      push("/usr/local/bin/opencode");
    }
  }
  const seen = new Set<string>();
  const tryCandidate = async (candidate?: string): Promise<string | undefined> => {
    if (!candidate || seen.has(candidate)) return undefined;
    seen.add(candidate);
    const found = await findExecutable(candidate, platform === "win32" ? [] : [join(home, ".local", "bin")], platform);
    if (!found) return undefined;
    return await supportsOpencodeAcp(found) ? found : undefined;
  };
  const pathFirst = await tryCandidate("opencode");
  if (pathFirst) return pathFirst;
  for (const candidate of candidates) {
    const found = await tryCandidate(candidate);
    if (found) return found;
  }
  return undefined;
}
