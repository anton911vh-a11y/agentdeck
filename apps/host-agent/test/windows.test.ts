import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prepareSpawn } from "@agentdeck/acp-bridge";
import { isTemporaryCwd } from "../src/chats/types.ts";
import { detectPlatform } from "../src/cli.ts";
import { discoverAntigravity } from "../src/antigravityAgent.ts";
import { discoverDsh, dshBaseArgs } from "../src/dshAgent.ts";
import { serviceContents, serviceFile } from "../src/service.ts";
import { findExecutable, isWithinRoot, windowsExtraBins } from "../src/util.ts";

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "agentdeck-win-"));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

describe("Windows compatibility", () => {
  it("resolves .cmd / .bat / .exe executables and checks case-insensitive Windows roots", async () => {
    const binDir = join(home, "bin");
    mkdirSync(binDir, { recursive: true });
    const cmdFile = join(binDir, "codex.cmd");
    const exeFile = join(binDir, "claude.exe");
    writeFileSync(cmdFile, "@ECHO off\r\n");
    writeFileSync(exeFile, "MZ");

    vi.stubEnv("PATH", binDir);
    vi.stubEnv("PATHEXT", ".EXE;.CMD;.BAT");
    expect(await findExecutable("codex", [], "win32")).toBe(cmdFile);
    expect(await findExecutable("claude", [], "win32")).toBe(exeFile);
    expect(isWithinRoot("C:\\Work\\Project\\Repo", "c:\\work\\project", "win32")).toBe(true);
    expect(isWithinRoot("D:\\Other\\Repo", "C:\\Work\\Project", "win32")).toBe(false);
  });

  it("discovers Windows npm/pnpm/user extra bin directories and temporary paths", () => {
    const bins = windowsExtraBins({ APPDATA: "C:\\Users\\u\\AppData\\Roaming", LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local" }, "C:\\Users\\u");
    expect(bins).toContain("C:\\Users\\u\\AppData\\Roaming\\npm");
    expect(bins).toContain("C:\\Users\\u\\AppData\\Local\\pnpm");
    expect(isTemporaryCwd("C:\\Users\\u\\AppData\\Local\\Temp\\agent-123")).toBe(true);
    expect(isTemporaryCwd("C:\\Windows\\Temp\\test")).toBe(true);
    expect(isTemporaryCwd("D:\\Projects\\MyApp")).toBe(false);
  });

  it("generates hidden Windows VBScript launcher and service file path", () => {
    expect(serviceFile("win32", "C:\\Users\\u\\.agentdeck")).toBe("C:\\Users\\u\\.agentdeck\\service\\agentdeck-host.vbs");
    const script = serviceContents("win32", "C:\\repo\\apps\\host-agent\\bin\\agentdeck-host.mjs", "C:\\Users\\u\\.agentdeck", "C:\\repo");
    expect(script).toContain('CreateObject("WScript.Shell")');
    expect(script).toContain('env("AGENTDECK_HOME") = "C:\\Users\\u\\.agentdeck"');
    expect(script).toContain("0, True");
  });

  it("handles Windows DSH Electron fallback args and Antigravity discovery cleanly when absent", async () => {
    expect(dshBaseArgs("C:\\Users\\u\\AppData\\Local\\Programs\\DeepSeek Harness\\DeepSeek Harness.exe")).toEqual([
      "--expose-internals",
      "C:\\Users\\u\\AppData\\Local\\Programs\\DeepSeek Harness\\resources\\app.asar\\dsh\\node_modules\\@deepseek-ai\\dsh-desktop-host\\lib\\cli.js",
    ]);
    expect(dshBaseArgs("C:\\bin\\dsh.cmd")).toEqual([]);
    vi.stubEnv("PATH", "");
    expect(await discoverDsh("win32", {})).toBeUndefined();
    expect(await discoverAntigravity("win32", {}, home)).toBeUndefined();
  });

  it("detects human-readable OS labels and versions without misclassifying macOS as Windows", () => {
    expect(detectPlatform("darwin", "arm64", "24.3.0", "15.4")).toBe("darwin-arm64 · macOS 15.4");
    expect(detectPlatform("win32", "x64", "10.0.22631")).toBe("win32-x64 · Windows 11");
    expect(detectPlatform("win32", "x64", "10.0.19045")).toBe("win32-x64 · Windows 10");
    expect(detectPlatform("linux", "x64", "6.8.0", undefined, "Ubuntu 24.04.1 LTS")).toBe("linux-x64 · Ubuntu 24.04.1 LTS");
  });

  it("rejects control characters and neutralizes cmd.exe metacharacters in prepareSpawn", () => {
    expect(() => prepareSpawn("C:\\bin\\tool.cmd", ["ok\ncalc.exe"], "win32")).toThrow(/Control characters/i);
    expect(() => prepareSpawn("C:\\bin\\tool.cmd", ["ok\rcalc.exe"], "win32")).toThrow(/Control characters/i);
    expect(() => prepareSpawn("C:\\bin\\tool.cmd", ["ok\0calc"], "win32")).toThrow(/Control characters/i);
    const spec = prepareSpawn("C:\\bin\\tool.cmd", ['%PATH% & "evil" | calc'], "win32");
    expect(spec.windowsVerbatimArguments).toBe(true);
    const cmdLine = spec.args[3];
    expect(cmdLine).toContain('"^%"PATH"^%"');
    expect(cmdLine).toContain('""evil""');
  });
});
