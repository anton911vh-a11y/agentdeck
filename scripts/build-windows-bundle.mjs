import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const distDir = join(root, "dist");
mkdirSync(distDir, { recursive: true });

const rootPkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const appVersion = String(rootPkg.version || "0.0.8");
const gradleText = existsSync(join(root, "android", "app", "build.gradle.kts"))
  ? readFileSync(join(root, "android", "app", "build.gradle.kts"), "utf8")
  : "";
const gradleCodeMatch = /versionCode\s*=\s*(\d+)/.exec(gradleText);
const versionCode = gradleCodeMatch ? Number(gradleCodeMatch[1]) : 7;

const hostDist = join(root, "apps", "host-agent", "dist", "host-agent.mjs");
const hostBin = join(root, "apps", "host-agent", "bin", "agentdeck-host.mjs");
const wsDir = join(root, "node_modules", "ws");
const winInstallerSrc = join(root, "scripts", "install-windows.ps1");
const linuxInstallerSrc = join(root, "scripts", "install-linux.sh");

if (!existsSync(hostDist)) throw new Error(`Missing built host-agent at ${hostDist}. Run 'npm run build' first.`);
if (!existsSync(wsDir)) throw new Error(`Missing node_modules/ws at ${wsDir}.`);
if (!existsSync(linuxInstallerSrc)) throw new Error(`Missing Linux installer at ${linuxInstallerSrc}.`);

const stage = mkdtempSync(join(tmpdir(), "agentdeck-host-bundles-"));
try {
  const winStage = join(stage, "win");
  const linuxStage = join(stage, "linux");
  for (const dir of [winStage, linuxStage]) {
    mkdirSync(join(dir, "dist"), { recursive: true });
    mkdirSync(join(dir, "bin"), { recursive: true });
    mkdirSync(join(dir, "node_modules"), { recursive: true });
    copyFileSync(hostDist, join(dir, "dist", "host-agent.mjs"));
    copyFileSync(hostBin, join(dir, "bin", "agentdeck-host.mjs"));
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ name: "agentdeck-host", version: appVersion, private: true, type: "module" }, null, 2) + "\n",
    );
    cpSync(wsDir, join(dir, "node_modules", "ws"), { recursive: true });
  }

  copyFileSync(winInstallerSrc, join(winStage, "install-windows.ps1"));
  copyFileSync(linuxInstallerSrc, join(linuxStage, "install-linux.sh"));
  chmodSync(join(linuxStage, "install-linux.sh"), 0o755);
  chmodSync(join(linuxStage, "bin", "agentdeck-host.mjs"), 0o755);

  const zipOut = join(distDir, "agentdeck-host-windows.zip");
  rmSync(zipOut, { force: true });
  execFileSync("zip", ["-rq", zipOut, "."], { cwd: winStage });

  const tgzOut = join(distDir, "agentdeck-host-linux.tar.gz");
  rmSync(tgzOut, { force: true });
  execFileSync("tar", ["-czf", tgzOut, "."], { cwd: linuxStage });

  const winInstallerOut = join(distDir, "install-windows.ps1");
  copyFileSync(winInstallerSrc, winInstallerOut);
  const linuxInstallerOut = join(distDir, "install-linux.sh");
  copyFileSync(linuxInstallerSrc, linuxInstallerOut);
  chmodSync(linuxInstallerOut, 0o755);

  const sha256File = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");
  const apkPath = join(distDir, "agentdeck.apk");
  const hasApk = existsSync(apkPath);

  const manifest = {
    appVersion,
    channel: rootPkg.releaseChannel || "stable",
    versionCode,
    tag: `v${appVersion}`,
    githubRepo: "anton911vh-a11y/agentdeck",
    apkUrl: "/download/agentdeck.apk",
    apkSize: hasApk ? statSync(apkPath).size : null,
    apkSha256: hasApk ? sha256File(apkPath) : null,
    windowsInstallerUrl: "/download/install-windows.ps1",
    windowsBundleUrl: "/download/agentdeck-host-windows.zip",
    windowsBundleSize: statSync(zipOut).size,
    windowsBundleSha256: sha256File(zipOut),
    linuxInstallerUrl: "/download/install-linux.sh",
    linuxBundleUrl: "/download/agentdeck-host-linux.tar.gz",
    linuxBundleSize: statSync(tgzOut).size,
    linuxBundleSha256: sha256File(tgzOut),
    builtAt: new Date().toISOString(),
  };
  writeFileSync(join(distDir, "version.json"), JSON.stringify(manifest, null, 2) + "\n");
  console.log(`Windows bundle: ${zipOut} (${manifest.windowsBundleSize} bytes)`);
  console.log(`Linux bundle:   ${tgzOut} (${manifest.linuxBundleSize} bytes)`);
  console.log(`Installers:     ${winInstallerOut}, ${linuxInstallerOut}`);
  console.log(`Manifest:       ${join(distDir, "version.json")}`);
} finally {
  rmSync(stage, { recursive: true, force: true });
}
