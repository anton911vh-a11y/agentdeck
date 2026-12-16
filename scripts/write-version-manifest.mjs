import { createHash } from "node:crypto";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const gradle = readFileSync(join(root, "android/app/build.gradle.kts"), "utf8");
const versionName = /versionName\s*=\s*"([^"]+)"/.exec(gradle)?.[1];
const versionCode = Number(/versionCode\s*=\s*(\d+)/.exec(gradle)?.[1]);
if (!versionName || !Number.isFinite(versionCode)) throw new Error("Could not read Android version from build.gradle.kts");
const apkPath = join(root, "dist/agentdeck-debug.apk");
const data = readFileSync(apkPath);
const manifest = {
  appVersion: versionName,
  versionCode,
  tag: "v" + versionName,
  githubRepo: "anton911vh-a11y/agentdeck",
  apkUrl: "/download/agentdeck.apk",
  apkSize: statSync(apkPath).size,
  apkSha256: createHash("sha256").update(data).digest("hex"),
  builtAt: new Date().toISOString(),
};
writeFileSync(join(root, "dist/version.json"), JSON.stringify(manifest, null, 2) + "\n");
console.log("version.json:", manifest.appVersion, manifest.versionCode, manifest.apkSha256);