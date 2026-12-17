import { mkdtempSync, mkdirSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agentDeckHome, configPath, defaultWorkspaces, loadAgentPrefs, loadConfig, removeConfig, saveConfig } from "../src/config.ts";
import { validateCwd } from "../src/util.ts";
import { serviceContents } from "../src/service.ts";

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "agentdeck-config-"));
  vi.stubEnv("AGENTDECK_HOME", home);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

describe("config", () => {
  it("writes a private atomic config under AGENTDECK_HOME and removes it idempotently", () => {
    const config = {
      hostId: "h_test", hostToken: "secret", hostName: "Test", version: "1.0.0",
      relayUrl: "https://relay.example", pairedAt: "2026-01-01T00:00:00.000Z",
      agents: [], allowedWorkspaces: [home],
    };
    expect(agentDeckHome()).toBe(home);
    expect(loadConfig()).toBeUndefined();
    saveConfig(config);
    saveConfig({ ...config, hostName: "Updated" });
    expect(loadConfig()).toEqual({ ...config, hostName: "Updated" });
    expect(statSync(configPath()).mode & 0o777).toBe(0o600);
    expect(readdirSync(home)).toEqual(["config.json"]);
    removeConfig();
    removeConfig();
    expect(loadConfig()).toBeUndefined();
  });

  it("uses workspace defaults when absent", () => {
    writeFileSync(configPath(), JSON.stringify({
      hostId: "h_test", hostToken: "secret", hostName: "Test", version: "1.0.0",
      relayUrl: "https://relay.example", pairedAt: "2026-01-01T00:00:00.000Z",
    }));
    expect(loadConfig()?.allowedWorkspaces).toEqual(defaultWorkspaces());
  });

  it("returns empty prefs instead of throwing when agent-prefs.json is corrupt", () => {
    writeFileSync(join(home, "agent-prefs.json"), "{ not valid json");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(loadAgentPrefs(home)).toEqual({});
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it("quotes service paths and preserves the AgentDeck home", () => {
    const path = '/opt/agent & tools/node"$%/host.mjs';
    expect(serviceContents("darwin", path, home, home)).toContain("&amp; tools/node&quot;$%");
    const linux = serviceContents("linux", path, home, home);
    expect(linux).toContain('tools/node\\"$$%%/host.mjs');
    expect(linux).toContain(`Environment="AGENTDECK_HOME=${home}"`);
  });
});

describe("cwd validation", () => {
  it("accepts descendants and checks resolved paths against directory boundaries", async () => {
    const root = join(home, "work");
    const nested = join(root, "nested");
    const sibling = root + "-sibling";
    mkdirSync(nested, { recursive: true });
    mkdirSync(sibling);
    symlinkSync(sibling, join(root, "escape"));
    symlinkSync(nested, join(home, "inside"));
    writeFileSync(join(root, "file"), "");
    const canonical = await validateCwd(nested, [root]);
    expect(await validateCwd(join(home, "inside"), [root])).toBe(canonical);
    expect(await validateCwd(root, [root])).toBe(canonical.slice(0, -"/nested".length));
    await expect(validateCwd(sibling, [root])).rejects.toMatchObject({ code: "forbidden" });
    await expect(validateCwd(join(root, "escape"), [root])).rejects.toMatchObject({ code: "forbidden" });
    await expect(validateCwd("relative", [root])).rejects.toMatchObject({ code: "bad-request" });
    await expect(validateCwd(join(root, "file"), [root])).rejects.toMatchObject({ code: "bad-request" });
    await expect(validateCwd(join(root, "missing"), [root])).rejects.toMatchObject({ code: "bad-request" });
  });
});
