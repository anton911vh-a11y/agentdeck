#!/usr/bin/env node
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const built = new URL("../dist/host-agent.mjs", import.meta.url);
const entrypoint = fileURLToPath(import.meta.url);
const hasBuild = existsSync(built);
if (!hasBuild) {
  const { register } = await import("tsx/esm/api");
  register();
}
const { main } = await import(hasBuild ? built.href : "../src/main.ts");
await main(process.argv.slice(2), entrypoint);
