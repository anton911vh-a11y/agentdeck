import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const gradle = readFileSync(join(root, "android/app/build.gradle.kts"), "utf8");
const versionName = /versionName\s*=\s*"([^"]+)"/.exec(gradle)?.[1];
const versionCode = Number(/versionCode\s*=\s*(\d+)/.exec(gradle)?.[1]);
if (!versionName || !Number.isFinite(versionCode)) throw new Error("Could not read Android version from build.gradle.kts");
const apkPath = [join(root, "dist/agentdeck.apk"), join(root, "dist/agentdeck-debug.apk")].find(path => existsSync(path));
if (!apkPath) throw new Error("APK not found in dist/ (run scripts/build-apk.sh first)");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const data = readFileSync(apkPath);
const dist = join(root, "dist");
const fileField = (name, field) => {
  const path = join(dist, name);
  if (!existsSync(path)) return null;
  return field === "sha256"
    ? createHash("sha256").update(readFileSync(path)).digest("hex")
    : statSync(path).size;
};
const manifest = {
  appVersion: versionName,
  channel: pkg.releaseChannel || "stable",
  versionCode,
  tag: "v" + versionName,
  githubRepo: "anton911vh-a11y/agentdeck",
  apkUrl: "/download/agentdeck.apk",
  apkSize: statSync(apkPath).size,
  apkSha256: createHash("sha256").update(data).digest("hex"),
  windowsInstallerUrl: "/download/install-windows.ps1",
  windowsBundleUrl: "/download/agentdeck-host-windows.zip",
  windowsBundleSize: fileField("agentdeck-host-windows.zip", "size"),
  windowsBundleSha256: fileField("agentdeck-host-windows.zip", "sha256"),
  linuxInstallerUrl: "/download/install-linux.sh",
  linuxBundleUrl: "/download/agentdeck-host-linux.tar.gz",
  linuxBundleSize: fileField("agentdeck-host-linux.tar.gz", "size"),
  linuxBundleSha256: fileField("agentdeck-host-linux.tar.gz", "sha256"),
  builtAt: new Date().toISOString(),
};
writeFileSync(join(root, "dist/version.json"), JSON.stringify(manifest, null, 2) + "\n");
console.log("version.json:", manifest.appVersion, manifest.versionCode, manifest.apkSha256);
