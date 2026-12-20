import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { join, win32 } from "node:path";
import type { UiBootstrap } from "./dshAgent.ts";
import { findExecutable, HostError, probe, record } from "./util.ts";

export async function discoverAntigravity(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): Promise<string | undefined> {
  if (platform === "win32") {
    const candidates = [
      win32.join(home, ".gemini", "bin", "agy"),
      env.LOCALAPPDATA ? win32.join(env.LOCALAPPDATA, "Programs", "Antigravity", "bin", "agy") : undefined,
      env.LOCALAPPDATA ? win32.join(env.LOCALAPPDATA, "Programs", "Antigravity", "resources", "app", "bin", "agy") : undefined,
      env.ProgramFiles ? win32.join(env.ProgramFiles, "Antigravity", "bin", "agy") : undefined,
    ].filter((item): item is string => Boolean(item));
    for (const candidate of candidates) {
      const found = await findExecutable(candidate, [], "win32");
      if (found) return found;
    }
    return findExecutable("agy", [], "win32");
  }
  return (await findExecutable(join(home, ".gemini", "bin", "agy"))) ?? findExecutable("agy");
}

export function antigravityAcpArgs(home: string = homedir()): string[] {
  // Share the desktop Antigravity app's conversation store (~/.gemini/antigravity)
  // when present, so chats started from Android/Desktop appear in the desktop app.
  return existsSync(join(home, ".gemini", "antigravity"))
    ? ["acp", "--app-data-dir", "antigravity"]
    : ["acp"];
}

export async function supportsRemoteControl(command: string): Promise<boolean> {
  const help = await probe(command, ["remote-control", "--help"]);
  return Boolean(help && /remote[- ]control/i.test(help));
}

function listening(port: number): Promise<boolean> {
  return new Promise(resolve => {
    const socket = createConnection({ host: "127.0.0.1", port, timeout: 500 });
    const finish = (ready: boolean) => {
      socket.destroy();
      resolve(ready);
    };
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
  });
}

export async function bootstrapAntigravity(publicPath: string): Promise<UiBootstrap> {
  const dir = join(homedir(), ".gemini", "antigravity", "daemon");
  const files = await readdir(dir).catch(() => []);
  const ports = new Set<number>();
  for (const file of files.filter(name => /^hub_.*\.json$/.test(name))) {
    try {
      const data = record(JSON.parse(await readFile(join(dir, file), "utf8")));
      ports.add(Number(data.port ?? data.hubPort ?? /^hub_(\d+)\.json$/.exec(file)?.[1]));
    } catch {
      // The daemon can remove or replace a file while we read it.
    }
  }
  const processes = process.platform === "win32"
    ? await probe("powershell.exe", [
        "-NoProfile", "-NonInteractive", "-Command",
        "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match '--hub-port' } | Select-Object -ExpandProperty CommandLine",
      ], undefined, 1024 * 1024)
    : await probe("ps", ["-axww", "-o", "command="], undefined, 1024 * 1024);
  for (const match of processes?.matchAll(/^.*?\bagy(?:\.(?:exe|cmd|bat))?["']?\s+[^\r\n]*?--hub-port(?:=|\s+)(\d+)\b/gmi) ?? []) {
    ports.add(Number(match[1]));
  }
  for (const port of ports) {
    if (Number.isInteger(port) && port > 0 && port <= 65535 && await listening(port)) {
      return { tokenUrl: `http://127.0.0.1:${port}/`, port, publicPath };
    }
  }
  throw new HostError("agent-error", "No running Antigravity Web UI hub found. Open Antigravity or use ACP.");
}
