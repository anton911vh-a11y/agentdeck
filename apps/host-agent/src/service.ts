import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, join, win32 } from "node:path";
import { writePrivate } from "./config.ts";
import { HostError } from "./util.ts";

const label = "com.agentdeck.host";
const unit = "agentdeck-host.service";
const winTaskName = "AgentDeckHost";

function xml(value: string): string {
  return value.replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[char]!);
}

function unitQuote(value: string, command = false): string {
  const escaped = value.replaceAll("%", "%%");
  return JSON.stringify(command ? escaped.replaceAll("$", () => "$$") : escaped);
}

function vbsQuote(value: string): string {
  return '"' + value.replaceAll('"', '""') + '"';
}

function execute(command: string, args: string[], tolerateFailure = false): boolean {
  const result = spawnSync(command, args, { stdio: "ignore", timeout: 15_000, windowsHide: true });
  if (result.status === 0) return true;
  if (tolerateFailure && !result.error) return false;
  throw new HostError("internal", `Service command failed: ${command} ${args.slice(0, 3).join(" ")}`);
}

export function serviceFile(platform = process.platform, home = homedir()): string {
  if (platform === "darwin") return join(home, "Library", "LaunchAgents", label + ".plist");
  if (platform === "linux") return join(home, ".config", "systemd", "user", unit);
  if (platform === "win32") return win32.join(home, "service", "agentdeck-host.vbs");
  throw new HostError("bad-request", "Service installation is supported on macOS, Linux, and Windows");
}

function serviceEnvironment(home: string): Record<string, string> {
  const environment: Record<string, string> = { AGENTDECK_HOME: home };
  for (const key of ["PATH", "DSH_HOME"]) {
    const value = process.env[key];
    if (value) environment[key] = value;
  }
  return environment;
}

export function serviceContents(
  platform: NodeJS.Platform, entrypoint: string, home: string, cwd: string,
): string {
  const args = [process.execPath, entrypoint, "run"];
  const env = serviceEnvironment(home);
  if (platform === "darwin") {
    const output = xml(join(home, "logs", "service.log"));
    return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple Inc//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${label}</string>
  <key>ProgramArguments</key><array>${args.map(arg => `<string>${xml(arg)}</string>`).join("")}</array>
  <key>WorkingDirectory</key><string>${xml(cwd)}</string>
  <key>EnvironmentVariables</key><dict>${Object.entries(env).map(([key, value]) =>
    `<key>${key}</key><string>${xml(value)}</string>`).join("")}</dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>StandardOutPath</key><string>${output}</string>
  <key>StandardErrorPath</key><string>${output}</string>
  <key>Umask</key><integer>63</integer>
</dict>
</plist>
`;
  }
  if (platform === "win32") {
    const logPath = win32.join(home, "logs", "service.log");
    const envLines = Object.entries(env).map(([key, value]) => `env(${vbsQuote(key)}) = ${vbsQuote(value)}`).join("\r\n");
    const cmdInner = `""${process.execPath}" "${entrypoint}" run >> "${logPath}" 2>&1"`;
    return [
      'Set shell = CreateObject("WScript.Shell")',
      `shell.CurrentDirectory = ${vbsQuote(cwd)}`,
      'Set env = shell.Environment("PROCESS")',
      envLines,
      "Do",
      `  code = shell.Run("cmd.exe /d /c " & ${vbsQuote(cmdInner)}, 0, True)`,
      "  If code = 0 Then Exit Do",
      "  WScript.Sleep 5000",
      "Loop",
      "",
    ].join("\r\n");
  }
  return `[Unit]
Description=AgentDeck host daemon
After=network-online.target

[Service]
Type=simple
ExecStart=${args.map(arg => unitQuote(arg, true)).join(" ")}
WorkingDirectory=${unitQuote(cwd)}
${Object.entries(env).map(([key, value]) => `Environment=${unitQuote(key + "=" + value)}`).join("\n")}
Restart=on-failure
RestartSec=5
UMask=0077

[Install]
WantedBy=default.target
`;
}

export function installService(entrypoint: string, home: string, start: boolean): string {
  const path = serviceFile();
  mkdirSync(join(home, "logs"), { recursive: true, mode: 0o700 });
  mkdirSync(dirname(path), { recursive: true });
  writePrivate(path, serviceContents(process.platform, entrypoint, home, process.cwd()));
  if (process.platform === "darwin" && start) {
    const domain = `gui/${userInfo().uid}`;
    if (execute("launchctl", ["print", `${domain}/${label}`], true)) {
      execute("launchctl", ["bootout", `${domain}/${label}`]);
    }
    execute("launchctl", ["bootstrap", domain, path]);
  } else if (process.platform === "linux") {
    execute("systemctl", ["--user", "daemon-reload"]);
    execute("systemctl", ["--user", "enable", ...(start ? ["--now"] : []), unit]);
  } else if (process.platform === "win32") {
    execute("schtasks.exe", [
      "/Create", "/TN", winTaskName,
      "/TR", `wscript.exe "${path}"`,
      "/SC", "ONLOGON", "/RL", "LIMITED", "/F",
    ]);
    if (start) execute("schtasks.exe", ["/Run", "/TN", winTaskName]);
  }
  return path;
}

export function uninstallService(): void {
  const path = serviceFile();
  if (process.platform === "darwin") {
    const target = `gui/${userInfo().uid}/${label}`;
    if (execute("launchctl", ["print", target], true)) execute("launchctl", ["bootout", target]);
  } else if (process.platform === "win32") {
    execute("schtasks.exe", ["/End", "/TN", winTaskName], true);
    execute("schtasks.exe", ["/Delete", "/TN", winTaskName, "/F"], true);
  } else if (existsSync(path)) {
    execute("systemctl", ["--user", "disable", "--now", unit]);
  }
  if (!existsSync(path)) return;
  rmSync(path);
  if (process.platform === "linux") execute("systemctl", ["--user", "daemon-reload"]);
}
