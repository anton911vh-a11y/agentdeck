import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { hostname, release } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { nowIso, type PairingClaimRequest } from "@agentdeck/protocol";
import { discoverAgents, AgentRegistry } from "./agentRegistry.ts";
import { agentDeckHome, defaultWorkspaces, loadConfig, readJson, removeConfig, saveConfig, type HostConfig } from "./config.ts";
import { installService, uninstallService } from "./service.ts";
import { HostError, record, relayOrigin, string } from "./util.ts";

export function detectPlatform(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
  osRelease: string = release(),
  macProductVersion?: string,
  linuxPrettyName?: string,
): string {
  const base = `${platform}-${arch}`;
  let label = "";
  if (platform === "darwin") {
    let ver = macProductVersion?.trim();
    if (ver === undefined) {
      const res = spawnSync("sw_vers", ["-productVersion"], { encoding: "utf8", timeout: 2_000 });
      ver = res.status === 0 ? res.stdout.trim() : "";
    }
    label = ver ? `macOS ${ver}` : "macOS";
  } else if (platform === "win32") {
    const match = /^10\.0\.(\d+)/.exec(osRelease.trim());
    if (match) {
      const build = Number(match[1]);
      label = build >= 22000 ? "Windows 11" : "Windows 10";
    } else if (/^\d+/.test(osRelease.trim())) {
      label = `Windows ${osRelease.trim()}`;
    } else {
      label = "Windows";
    }
  } else if (platform === "linux") {
    let pretty = linuxPrettyName?.trim();
    if (pretty === undefined) {
      try {
        const raw = readFileSync("/etc/os-release", "utf8");
        const m = /^PRETTY_NAME=(?:"([^"]+)"|'([^']+)'|(\S+))/m.exec(raw);
        pretty = (m?.[1] ?? m?.[2] ?? m?.[3] ?? "").trim();
      } catch {
        pretty = "";
      }
    }
    label = pretty || (osRelease ? `Linux ${osRelease}` : "Linux");
  }
  const full = label ? `${base} · ${label}` : base;
  return full.length > 80 ? full.slice(0, 80).trimEnd() : full;
}

export const PLATFORM = detectPlatform();
const VERSION = "0.0.23";

const usage = `agentdeck-host pair <CODE> --relay <URL> [--name <NAME>]
agentdeck-host run
agentdeck-host status
agentdeck-host unpair
agentdeck-host install-service [--start]
agentdeck-host uninstall-service`;

export function daemonStatusPath(home: string): string {
  return join(home, "status.json");
}

export function isAlive(pid: unknown): boolean {
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function pair(code: string, relay: string, name: string, home: string): Promise<HostConfig> {
  const relayUrl = relayOrigin(relay);
  const agents = (await discoverAgents()).map(({ info: { id, name, kind, version, capabilities } }) =>
    ({ id, name, kind, version, capabilities }));
  const body: PairingClaimRequest = { code, host: { name, version: VERSION, platform: PLATFORM, agents } };
  let response: Response;
  try {
    response = await fetch(new URL("/v1/pairing/claim", relayUrl), {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
      redirect: "error", signal: AbortSignal.timeout(30_000),
    });
  } catch {
    throw new HostError("host-offline", "Could not reach the relay to claim the pairing code");
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new HostError("bad-request", `Pairing failed (HTTP ${response.status})`);
  }
  const claim = record(await response.json());
  const config: HostConfig = {
    relayUrl, hostId: string(claim.hostId, "hostId"), hostToken: string(claim.hostToken, "hostToken"),
    hostName: name, version: VERSION, allowedWorkspaces: defaultWorkspaces(), agents: [], pairedAt: nowIso(),
  };
  if (!/^[\w-]+$/.test(config.hostId) || !/^[\x21-\x7e]+$/.test(config.hostToken)) {
    throw new HostError("bad-request", "Relay returned invalid host credentials");
  }
  saveConfig(config, home);
  return config;
}

export async function cli(
  argv: string[], entrypoint: string, run: (config: HostConfig, home: string) => Promise<void>,
): Promise<void> {
  const [command, ...args] = argv;
  if (!command || command === "--help" || command === "-h") {
    process.stdout.write(usage + "\n");
    return;
  }
  const home = agentDeckHome();
  const output = (value: string) => process.stdout.write(value + "\n");
  if (!(command === "pair" || command === "install-service") && args.length) {
    throw new HostError("bad-request", usage);
  }
  switch (command) {
    case "pair": {
      let parsed;
      try {
        parsed = parseArgs({
          args, options: { relay: { type: "string" }, name: { type: "string" } }, allowPositionals: true,
        });
      } catch {
        throw new HostError("bad-request", usage);
      }
      const [code] = parsed.positionals;
      if (parsed.positionals.length !== 1 || !parsed.values.relay) throw new HostError("bad-request", usage);
      const name = string(parsed.values.name ?? hostname(), "host name").trim();
      const config = await pair(string(code, "pairing code").trim(), parsed.values.relay, name, home);
      output(config.hostId);
      break;
    }
    case "run": {
      const config = loadConfig(home);
      if (!config) throw new HostError("bad-request", "Host is not paired. Run agentdeck-host pair first.");
      await run(config, home);
      break;
    }
    case "status": {
      const config = loadConfig(home);
      if (!config) { output("Host is not paired"); break; }
      const saved = readJson(daemonStatusPath(home));
      let snapshot: Record<string, unknown> | undefined;
      if (saved !== undefined) snapshot = record(saved);
      const running = snapshot?.hostId === config.hostId && isAlive(snapshot.pid);
      let agents = running && Array.isArray(snapshot?.agents) ? snapshot.agents : undefined;
      if (!agents) {
        const registry = new AgentRegistry(config, home, () => {});
        await registry.initialize();
        agents = registry.list();
      }
      const summary = agents.map(({ id, name, kind, status, version }) => ({ id, name, kind, status, version }));
      output(JSON.stringify({
        hostId: config.hostId, name: config.hostName, relayUrl: config.relayUrl, pairedAt: config.pairedAt,
        version: config.version, allowedWorkspaces: config.allowedWorkspaces,
        tunnel: running ? snapshot?.tunnel : "offline", agents: summary,
      }, null, 2).replaceAll(config.hostToken, "[redacted]"));
      break;
    }
    case "unpair":
      removeConfig(home);
      output("Local pairing removed");
      break;
    case "install-service":
      if (args.length > 1 || (args.length === 1 && args[0] !== "--start")) throw new HostError("bad-request", usage);
      if (args[0] === "--start" && !loadConfig(home)) throw new HostError("bad-request", "Pair the host before starting the service");
      output(installService(entrypoint, home, args[0] === "--start"));
      break;
    case "uninstall-service":
      uninstallService();
      output("Service removed");
      break;
    default:
      throw new HostError("bad-request", usage);
  }
}
