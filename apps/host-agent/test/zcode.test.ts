import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { discoverZcode, findZcodeRuntimeBuiltin, zcodeEnv } from "../src/zcodeAgent.ts";

let home: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "agentdeck-zcode-test-"));
  vi.stubEnv("PATH", "/nonexistent");
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

async function writeBundle(resources: string) {
  await mkdir(join(resources, "glm"), { recursive: true });
  await mkdir(join(resources, "config", "provider"), { recursive: true });
  await writeFile(join(resources, "glm", "zcode.cjs"), "#!/usr/bin/env node\n");
  await writeFile(join(resources, "config", "provider", "zcode-builtin.json"), "{}");
}

it("spawns the bundled ZCode CLI through Node and points it at its provider config", async () => {
  const resources = join(home, "Applications", "ZCode.app", "Contents", "Resources");
  await writeBundle(resources);
  const found = await discoverZcode("darwin", { PATH: "/nonexistent" } as NodeJS.ProcessEnv, home);
  expect(found).toBeTruthy();
  const cli = join(resources, "glm", "zcode.cjs");
  expect(found!.command).toBe(process.execPath);
  expect(found!.args).toEqual([cli, "--prompt", "{prompt}"]);
  expect(found!.versionArgs).toEqual([cli, "--version"]);
  expect(found!.env?.ZCODE_RESOURCES).toBe(resources);
  expect(found!.env?.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE).toBe(join(resources, "config", "provider", "zcode-builtin.json"));
});

it("prefers the newest runtime builtin provider config over the bundled fallback", async () => {
  const runtimeOld = join(home, ".zcode", "v2", "runtime", "provider", "darwin-aarch64", "0.0.0-dev", "endpoint-1");
  const runtimeNew = join(home, ".zcode", "v2", "runtime", "provider", "darwin-aarch64", "4.2.1", "endpoint-1");
  await mkdir(runtimeOld, { recursive: true });
  await mkdir(runtimeNew, { recursive: true });
  await writeFile(join(runtimeOld, "zcode-builtin.json"), "{}");
  await writeFile(join(runtimeNew, "zcode-builtin.json"), "{}");
  expect(findZcodeRuntimeBuiltin(home, "darwin")).toBe(join(runtimeNew, "zcode-builtin.json"));
  const env = zcodeEnv(join(home, "ZCode.app", "Contents", "Resources", "glm", "zcode.cjs"), home, "darwin", {});
  expect(env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE).toBe(join(runtimeNew, "zcode-builtin.json"));
});

it("returns undefined when ZCode is not installed", async () => {
  expect(await discoverZcode("linux", { PATH: "/nonexistent" } as NodeJS.ProcessEnv, home)).toBeUndefined();
});
