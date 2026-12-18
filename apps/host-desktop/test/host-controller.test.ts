import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { HostController } from "../src/host.ts";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

it("stops the daemon before updating config so its final write cannot overwrite changes", async () => {
  const home = await mkdtemp(join(tmpdir(), "agentdeck-host-controller-"));
  dirs.push(home);
  const configPath = join(home, "config.json");
  await writeFile(configPath, JSON.stringify({
    relayUrl: "https://relay.example.com:8444", hostId: "h1", hostToken: "token", hostName: "Old",
    version: "1.0.0", allowedWorkspaces: [home], agents: [], pairedAt: "2026-01-01T00:00:00.000Z",
  }));
  const entrypoint = join(home, "fake-entry.mjs");
  await writeFile(entrypoint, `import fs from "node:fs";
const file = process.env.AGENTDECK_HOME + "/config.json";
process.on("SIGTERM", () => {
  try {
    const config = JSON.parse(fs.readFileSync(file, "utf8"));
    config.hostName = "DaemonWrite";
    fs.writeFileSync(file, JSON.stringify(config));
  } catch {}
  process.exit(0);
});
setInterval(() => {}, 1000);
`);
  const controller = new HostController({
    home, entrypoint, execPath: process.execPath, appVersion: "1.0.0", platform: process.platform,
  });
  try {
    controller.tick();
    await new Promise(resolve => setTimeout(resolve, 120));
    const result = await controller.updateHostName("Renamed");
    expect(result).toEqual({ ok: true });
    const saved = JSON.parse(await readFile(configPath, "utf8")) as { hostName: string };
    expect(saved.hostName).toBe("Renamed");
  } finally {
    await controller.shutdown();
  }
});
