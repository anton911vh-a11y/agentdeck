import { beforeEach, expect, test, vi } from "vitest";

const api = {
  listHostPorts: vi.fn(async () => ({
    ports: [{ port: 5173, process: "node", pid: 4321, address: "127.0.0.1:5173", previewUrl: "http://localhost:5173", allowed: false }],
    allowedPorts: [],
  })),
  openHostPort: vi.fn(async () => ({ ok: true, port: 5173 })),
  closeHostPort: vi.fn(async () => ({ ok: true, port: 5173 })),
  listCheckpoints: vi.fn(async () => ({
    checkpoints: [{ seq: 1, oid: "abcdef1234567890", refName: "refs/agentdeck/checkpoints/s1/0001", label: "До правок" }],
  })),
  createCheckpoint: vi.fn(async () => ({
    seq: 2, oid: "9988776655443322", refName: "refs/agentdeck/checkpoints/s1/0002", label: "Снимок 2",
  })),
  diffCheckpoint: vi.fn(async () => ({
    fromOid: "abcdef1234567890", stat: "1 file changed, 3 insertions(+)", diff: "+const ok = true;",
  })),
  rollbackCheckpoint: vi.fn(async () => ({ ok: true })),
  listWorktrees: vi.fn(async () => ({
    worktrees: [{ path: "/work/deepseek-app", branch: "main", head: "11223344" }],
  })),
  createWorktree: vi.fn(async () => ({ worktreePath: "/work/wt-feat" })),
  gitCommit: vi.fn(async () => ({ commit: "a1b2c3d4" })),
  gitPush: vi.fn(async () => ({ ok: true })),
  createPullRequest: vi.fn(async () => ({ url: "https://github.com/example/repo/pull/7" })),
  getPrStatus: vi.fn(async () => ({
    number: 7, title: "Polish UI", url: "https://github.com/example/repo/pull/7",
    state: "OPEN", mergeState: "CLEAN", reviewDecision: "APPROVED",
    failingChecks: [], pendingChecks: [], passingChecks: 4, terminal: false, wakeReason: null,
  })),
  listPrWatches: vi.fn(async () => ({ watches: [] })),
  startPrWatch: vi.fn(async () => ({ id: "watch_1", active: true })),
  stopPrWatch: vi.fn(async () => ({ ok: true })),
  handoffChat: vi.fn(async () => ({
    fromAgent: "claude",
    toAgent: "codex",
    handoffPrompt: "## Portable Context Handoff\nUser: Fix UI",
    includedTurns: 2,
    omittedTurns: 0,
    estimatedTokens: 180,
    tokenCap: 16000,
  })),
  listGuestLinks: vi.fn(async () => ({
    links: [{ id: "glink_1", label: "Демо клиенту", roomId: "room_1", expiresAtMs: Date.now() + 3600_000, active: true, pendingCount: 1 }],
  })),
  createGuestLink: vi.fn(async () => ({
    id: "glink_2", token: "gl_tok", url: "https://relay.example/guest/gl_tok", label: "Чат", expiresAtMs: Date.now() + 86400_000,
  })),
  revokeGuestLink: vi.fn(async () => ({ ok: true, revoked: true })),
  listGuestRequests: vi.fn(async () => ({
    linkId: "glink_1",
    requests: [{ id: "req_1", authorName: "Алексей", text: "Проверьте мобильную вёрстку", createdAtMs: Date.now() }],
  })),
  approveGuestRequest: vi.fn(async () => ({ ok: true })),
  dismissGuestRequest: vi.fn(async () => ({ ok: true })),
};

Object.defineProperty(globalThis, "window", {
  configurable: true,
  value: { agentdeck: api, confirm: () => true, setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout },
});
Object.defineProperty(globalThis, "document", {
  configurable: true,
  value: { getElementById: () => null },
});

const { S } = await import("../src/renderer/state.ts");
const chatView = await import("../src/renderer/chat-view.ts");
const devtools = await import("../src/renderer/devtools.ts");

beforeEach(() => {
  vi.clearAllMocks();
  S.hosts = [{
    id: "h1", name: "MacBook Pro", platform: "darwin", version: "0.0.42", online: true,
    pairedAt: "2026-01-01T00:00:00.000Z",
    agents: [
      { id: "claude", name: "Claude Code", kind: "acp", status: "running", capabilities: { chat: true, exec: true } },
      { id: "codex", name: "Codex", kind: "acp", status: "running", capabilities: { chat: true, exec: true } },
    ],
  }];
  S.chatHostId = "h1";
  S.chatAgentId = "claude";
  S.acpState = "open";
  S.room = { sessionId: "s1", title: "Обзор проекта", cwd: "/Users/dev/deepseek-app" };
  S.items = [];
  S.portsModal = null;
  S.gitModal = null;
  S.handoffModal = null;
  S.guestModal = null;
});

test("project monogram and redesigned hero + floating pill composer render cleanly", () => {
  expect(chatView.projectBaseName("/Users/dev/deepseek-app")).toBe("deepseek-app");
  expect(chatView.projectMonogram("/Users/dev/deepseek-app")).toBe("DA");

  const html = chatView.renderChatView();
  expect(html).toContain("Что создадим в deepseek-app?");
  expect(html).toContain('class="composer-wrap"');
  expect(html).toContain('class="send-circle"');
  expect(html).toContain('data-action="git-modal-open"');
});

test("ports modal lists discovered dev ports and toggles preview proxy", async () => {
  devtools.openPortsModal("h1");
  for (let i = 0; i < 10 && S.portsModal?.loading; i++) await Promise.resolve();
  expect(api.listHostPorts).toHaveBeenCalledWith("h1");
  expect(devtools.portsModalHtml()).toContain("localhost:5173");
  expect(devtools.portsModalHtml()).toContain("Разрешить превью");

  await devtools.toggleHostPort(5173, true);
  expect(api.openHostPort).toHaveBeenCalledWith("h1", 5173);
});

test("git modal manages hidden checkpoints and turn diffs", async () => {
  devtools.openGitModal("checkpoints");
  for (let i = 0; i < 10 && S.gitModal?.loading; i++) await Promise.resolve();
  expect(api.listCheckpoints).toHaveBeenCalledWith("h1", "/Users/dev/deepseek-app", "s1");
  expect(devtools.gitModalHtml()).toContain("До правок");

  S.gitModal!.checkpointLabel = "Снимок 2";
  await devtools.createCheckpointNow();
  expect(api.createCheckpoint).toHaveBeenCalledWith("h1", {
    cwd: "/Users/dev/deepseek-app", sessionId: "s1", label: "Снимок 2",
  });

  await devtools.viewCheckpointDiff("abcdef1234567890");
  expect(api.diffCheckpoint).toHaveBeenCalledWith("h1", { cwd: "/Users/dev/deepseek-app", fromOid: "abcdef1234567890" });
  expect(devtools.gitModalHtml()).toContain("+const ok = true;");
});

test("portable handoff builds token-capped packet across harnesses", async () => {
  S.items = [
    { role: "user", text: "Сделай редизайн" },
    { role: "thinking", text: "Скрытое рассуждение" },
    { role: "assistant", text: "Стили обновлены" },
  ];
  devtools.openHandoffModal();
  expect(S.handoffModal?.fromAgent).toBe("claude");
  expect(S.handoffModal?.toAgent).toBe("codex");

  await devtools.generateHandoff(false);
  expect(api.handoffChat).toHaveBeenCalledWith("h1", expect.objectContaining({
    fromAgent: "claude",
    toAgent: "codex",
    tokenCap: 16000,
    run: false,
  }));
  // Thinking traces are never sent into raw messages payload
  const sentMessages = (api.handoffChat.mock.calls[0] as unknown as [string, { messages: Array<{ role: string }> }])[1].messages;
  expect(sentMessages.some(m => m.role === "thinking")).toBe(false);
  expect(devtools.handoffModalHtml()).toContain("Portable Context Handoff");
});

test("guest links modal creates 24h links, moderates pending guest messages, and revokes access", async () => {
  devtools.openGuestModal({ threadId: "s1", label: "Обзор проекта" });
  for (let i = 0; i < 15 && S.guestModal?.loading; i++) await new Promise(r => setTimeout(r, 0));
  expect(api.listGuestLinks).toHaveBeenCalled();
  expect(devtools.guestModalHtml()).toContain("Проверьте мобильную вёрстку");

  await devtools.moderateGuestRequest("glink_1", "req_1", true);
  expect(api.approveGuestRequest).toHaveBeenCalledWith("glink_1", "req_1");

  await devtools.createGuestLinkNow();
  expect(api.createGuestLink).toHaveBeenCalledWith({ threadId: "s1", label: "Обзор проекта", ttlHours: 24 });
  expect(devtools.guestModalHtml()).toContain("https://relay.example/guest/gl_tok");

  await devtools.revokeGuestLinkNow("glink_1");
  expect(api.revokeGuestLink).toHaveBeenCalledWith("glink_1");
});
