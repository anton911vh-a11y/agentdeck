import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { antigravityAcpArgs } from "../src/antigravityAgent.ts";
import { ChatLabelStore } from "../src/chats/chatLabels.ts";
import { ZCodeChats } from "../src/chats/zcodeChats.ts";

test("ChatLabelStore persists chat and project renames and clears on empty title", () => {
  const dir = mkdtempSync(join(tmpdir(), "agentdeck-labels-"));
  try {
    const store = new ChatLabelStore(dir);
    store.renameChat("dsh", "chat-1", "  Моя ветка  ");
    store.renameProject("dsh", "/work/my-app/", "Главный проект");

    const reloaded = new ChatLabelStore(dir);
    const listed = reloaded.applyToList("dsh", [
      { id: "chat-1", title: "Original", cwd: "/work/my-app", project: "my-app", updatedAt: "2026-01-01T00:00:00.000Z", source: "dsh", agentId: "dsh" },
      { id: "chat-2", title: "Other", cwd: "/work/other", project: "other", updatedAt: "2026-01-01T00:00:00.000Z", source: "dsh", agentId: "dsh" },
    ]);
    expect(listed[0]?.title).toBe("Моя ветка");
    expect(listed[0]?.project).toBe("Главный проект");
    expect(listed[1]?.title).toBe("Other");
    expect(listed[1]?.project).toBe("other");

    // Different harness stays unaffected
    const otherHarness = reloaded.applyToList("codex", [
      { id: "chat-1", title: "Original", cwd: "/work/my-app", project: "my-app", updatedAt: "2026-01-01T00:00:00.000Z", source: "codex", agentId: "codex" },
    ]);
    expect(otherHarness[0]?.title).toBe("Original");
    expect(otherHarness[0]?.project).toBe("my-app");

    const opened = reloaded.applyToOpen("dsh", {
      sessionId: "chat-1",
      title: "Original",
      cwd: "/work/my-app",
      messages: [],
    });
    expect(opened.title).toBe("Моя ветка");

    reloaded.renameChat("dsh", "chat-1", "");
    reloaded.renameProject("dsh", "/work/my-app", "   ");
    const cleared = new ChatLabelStore(dir).applyToList("dsh", [
      { id: "chat-1", title: "Original", cwd: "/work/my-app", project: "my-app", updatedAt: "2026-01-01T00:00:00.000Z", source: "dsh", agentId: "dsh" },
    ]);
    expect(cleared[0]?.title).toBe("Original");
    expect(cleared[0]?.project).toBe("my-app");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("antigravityAcpArgs shares desktop antigravity app-data-dir when present", () => {
  const home = mkdtempSync(join(tmpdir(), "agentdeck-agy-"));
  try {
    expect(antigravityAcpArgs(home)).toEqual(["acp"]);
    mkdirSync(join(home, ".gemini", "antigravity"), { recursive: true });
    expect(antigravityAcpArgs(home)).toEqual(["acp", "--app-data-dir", "antigravity"]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("ZCodeChats supports new, list, open, branch, options and setConfigOption", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agentdeck-zcode-"));
  try {
    const zcode = new ZCodeChats(
      { command: "zcode", deckHome: dir },
      () => {},
    );
    const created = await zcode.new({ cwd: dir, model: "GLM-5.4" });
    expect(created.sessionId).toBeTruthy();
    expect(created.cwd).toBe(dir);
    expect(Array.isArray(created.configOptions)).toBe(true);

    const list = await zcode.list();
    expect(list.length).toBe(1);
    expect(list[0]?.id).toBe(created.sessionId);
    expect(list[0]?.model).toBe("GLM-5.4");

    const opened = await zcode.open(created.sessionId);
    expect(opened.sessionId).toBe(created.sessionId);

    const opt = await zcode.options();
    expect(opt.configOptions?.some(item => (item as { id?: string }).id === "model")).toBe(true);
    expect(opt.configOptions?.some(item => (item as { id?: string }).id === "permission_mode")).toBe(true);

    await zcode.setConfigOption(created.sessionId, "permission_mode", "plan");
    await zcode.setConfigOption(created.sessionId, "model", "GLM-5.3-Flash");
    const afterSet = await zcode.open(created.sessionId);
    expect(afterSet.permissionMode).toBe("plan");

    const branched = await zcode.branch({ chatId: created.sessionId, quote: "quoted text" });
    expect(branched.sessionId).not.toBe(created.sessionId);
    expect(branched.seedQuote).toBe("quoted text");
    expect((await zcode.list()).length).toBe(2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
