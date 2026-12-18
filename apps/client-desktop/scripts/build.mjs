import { build } from "esbuild";
import { cpSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const appDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dist = join(appDir, "dist");
rmSync(dist, { recursive: true, force: true });
mkdirSync(join(dist, "renderer"), { recursive: true });

await build({
  entryPoints: [join(appDir, "src", "main.ts")],
  outfile: join(dist, "main.cjs"),
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node22",
  external: ["electron", "electron-updater", "bufferutil", "utf-8-validate"],
  logLevel: "info",
});

await build({
  entryPoints: [join(appDir, "src", "preload.ts")],
  outfile: join(dist, "preload.cjs"),
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node22",
  external: ["electron"],
  logLevel: "info",
});

await build({
  entryPoints: [join(appDir, "src", "renderer", "app.ts")],
  outfile: join(dist, "renderer", "app.js"),
  bundle: true,
  platform: "browser",
  format: "esm",
  target: "chrome120",
  logLevel: "info",
});

cpSync(join(appDir, "src", "renderer", "index.html"), join(dist, "renderer", "index.html"));
cpSync(join(appDir, "src", "renderer", "styles.css"), join(dist, "renderer", "styles.css"));
console.log(`AgentDeck Desktop built in ${dist}`);
