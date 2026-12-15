import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { createRelayServer } from "./server.ts";

const dataDir = resolve(process.env.DATA_DIR ?? "data");
const port = Number(process.env.PORT ?? "8787");
if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("Invalid PORT");
const defaultApk = resolve("dist", "agentdeck-debug.apk");
const apkPath = process.env.APK_PATH ? resolve(process.env.APK_PATH) : (existsSync(defaultApk) ? defaultApk : undefined);
const defaultDownloadDir = resolve("dist");
const downloadDir = process.env.DOWNLOAD_DIR
  ? resolve(process.env.DOWNLOAD_DIR)
  : (apkPath ? dirname(apkPath) : (existsSync(defaultDownloadDir) ? defaultDownloadDir : undefined));

const rawReg = process.env.ALLOW_REGISTRATION?.trim().toLowerCase();
const allowRegistration: boolean | "first-user" =
  rawReg === "true" ? true : rawReg === "false" ? false : "first-user";

const relay = await createRelayServer({
  port,
  host: process.env.HOST,
  dataDir,
  publicUrl: process.env.PUBLIC_URL,
  secret: process.env.RELAY_SECRET,
  allowRegistration,
  apkPath,
  downloadDir,
  allowPublicApk: process.env.ALLOW_PUBLIC_APK === "true",
  logger: { info: message => console.error(message), error: message => console.error(message) },
});
console.log(`relay listening on ${relay.url} (data=${dataDir})`);

function shutdown() {
  void relay.close().catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
}
process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
