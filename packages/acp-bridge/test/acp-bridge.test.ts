import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AcpHub, AcpProcessError, evaluatePermissionPolicy, isDangerousCommand, isWithinCwd, parseLine,
  pickAllowOption, prepareSpawn, type AcpChannel, type HubOptions, type JsonRpcRequest,
} from "../src/index.js";

const fixture = fileURLToPath(new URL("./fixtures/fake-acp-agent.mjs", import.meta.url));
const hubs: AcpHub[] = [];
const dirs: string[] = [];
const cwd = tmpdir();

function hub(options: Partial<HubOptions> = {}, args: string[] = []): AcpHub {
  const transcriptDir = mkdtempSync(join(tmpdir(), "acp-transcripts-"));
  dirs.push(transcriptDir);
  const instance = new AcpHub({
    spec: { id: "fixture", name: "Fixture", command: process.execPath, args: [fixture, ...args], cwd, env: { ACP_FIXTURE: "yes" } },
    requestTimeoutMs: 1_500,
    transcriptDir,
    ...options,
  });
  hubs.push(instance);
  return instance;
}

function client(id: string) {
  const messages: NonNullable<ReturnType<typeof parseLine>>[] = [];
  const channel: AcpChannel = {
    id,
    json: vi.fn((line: string) => messages.push(parseLine(line)!)),
    closed: vi.fn(),
  };
  return { channel, messages };
}

function send(instance: AcpHub, channel: string, message: Record<string, unknown>) {
  return instance.receive(channel, JSON.stringify({ jsonrpc: "2.0", ...message }));
}

async function newSession(instance: AcpHub) {
  const { sessionId } = await instance.request("session/new", { cwd, mcpServers: [] }) as { sessionId: string };
  return sessionId;
}

function prompt(sessionId: string, text: string) {
  return { sessionId, prompt: [{ type: "text", text }] };
}

function permission(messages: ReturnType<typeof client>["messages"]) {
  return messages.find((message) => "method" in message && message.method === "session/request_permission");
}

afterEach(async () => {
  await Promise.all(hubs.splice(0).map((instance) => instance.stop()));
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("ACP bridge", () => {
  it("captures load replay before and after the response, with no duplicate channel or transcript updates", async () => {
    const onUpdate = vi.fn();
    const instance = hub({ onUpdate });
    const first = client("first");
    const second = client("second");
    await Promise.all([instance.attach(first.channel), instance.attach(second.channel)]);
    await expect(instance.resumeSession("resume", cwd)).resolves.toEqual({ sessionId: "resume" });
    const loading = instance.loadSession("history", cwd);
    expect(instance.loadSession("history", cwd)).toBe(loading);
    const { result, updates } = await loading;
    expect(result).toEqual({ configOptions: [{ id: "model" }] });
    expect(updates.map(({ update }) => update.content)).toMatchObject([
      { text: "Old question" }, { text: "Old answer" }, { text: " continued" },
    ]);
    for (const { messages } of [first, second]) {
      expect(messages).toMatchObject([{ params: { sessionId: "other-session" } }]);
    }
    expect(onUpdate).toHaveBeenCalledTimes(1);
    await send(instance, "first", { id: 7, method: "session/prompt", params: prompt("history", "New answer") });
    expect(second.messages.slice(1)).toMatchObject([
      { params: { sessionId: "history", update: { content: { text: "Hello 👋" } } } },
      { params: { sessionId: "history", update: { content: { text: "New answer" } } } },
    ]);
    expect((await instance.transcript("history")).entries.map(entry => entry.kind)).toEqual(["user", "update", "update"]);
  });

  it("initializes once and streams coalesced and UTF-8-split updates in order", async () => {
    const updates = vi.fn();
    const onState = vi.fn();
    const instance = hub({ onUpdate: updates, onState });
    const first = client("first");

    await Promise.all([instance.start(), instance.attach(first.channel), instance.start()]);
    await send(instance, "first", { id: 8, method: "initialize", params: { protocolVersion: 1 } });
    expect(first.messages.pop()).toMatchObject({ id: 8, result: { protocolVersion: 1 } });

    const inspected = await instance.request("fixture/inspect");
    expect(inspected).toMatchObject({
      initializeCount: 1, cwd: await realpath(cwd), env: "yes",
      calls: [{ method: "initialize", params: {
        protocolVersion: 1, clientCapabilities: { terminal: true }, clientInfo: { name: "AgentDeck", version: "1.0.0" },
      } }, { method: "fixture/inspect" }],
    });

    const sessionId = await newSession(instance);
    await send(instance, "first", { id: 9, method: "session/prompt", params: prompt(sessionId, "world") });
    expect(first.messages).toMatchObject([
      { method: "session/update", params: { sessionId, update: { content: { text: "Hello 👋" } } } },
      { method: "session/update", params: { sessionId, update: { content: { text: "world" } } } },
      { id: 9, result: { stopReason: "end_turn" } },
    ]);
    expect(updates).toHaveBeenCalledTimes(2);
    expect(onState).toHaveBeenCalledWith("ready", expect.any(Error));
    await instance.stop();
    instance.detach("first");
    expect(first.channel.closed).toHaveBeenCalledTimes(1);
    expect(instance.state).toBe("exited");
    await expect(instance.attach(first.channel)).rejects.toMatchObject({ code: "agent-stopped" });
    await expect(instance.start()).resolves.toMatchObject({ initialize: { protocolVersion: 1 } });
  });

  it("remaps duplicate IDs, preserves extensions and broadcasts notifications", async () => {
    const instance = hub();
    const first = client("first");
    const second = client("second");
    await Promise.all([instance.attach(first.channel), instance.attach(second.channel)]);
    expect(instance.channelIds().sort()).toEqual(["first", "second"]);

    await Promise.all([
      send(instance, "first", { id: "same", method: "fixture/echo", params: { delay: 50 }, extra: "first" }),
      send(instance, "second", { id: "same", method: "fixture/echo", params: { delay: 0 }, extra: "second" }),
    ]);
    expect(first.messages).toMatchObject([{ id: "same", result: { params: { delay: 50 }, extra: "first" } }]);
    expect(second.messages).toMatchObject([{ id: "same", result: { params: { delay: 0 }, extra: "second" } }]);
    expect(first.messages[0]).not.toMatchObject({ result: { id: (second.messages[0] as { result: { id: number } }).result.id } });

    const sessionId = await newSession(instance);
    await send(instance, "first", { method: "session/cancel", params: { sessionId } });
    await vi.waitFor(() => {
      expect(first.messages[1]).toMatchObject({ method: "session/update" });
      expect(second.messages[1]).toEqual(first.messages[1]);
    });
    await send(instance, "second", { id: 3, method: "session/set_config_option", params: { sessionId, configId: "model", value: "test" } });
    expect(second.messages[2]).toMatchObject({ id: 3, result: { configOptions: [{ id: "model", currentValue: "test" }] } });
    await instance.closeSession(sessionId);
    expect(await instance.listSessions()).toEqual({ sessions: [] });
  });

  it("broadcasts permission requests even when the first client answers immediately", async () => {
    const instance = hub();
    const first = client("first");
    const second = client("second");
    const selected = { outcome: { outcome: "selected", optionId: "allow" } };
    first.channel.json = (line) => {
      const message = parseLine(line)!;
      first.messages.push(message);
      if ("method" in message && message.method === "session/request_permission") {
        void send(instance, "first", { id: message.id, result: selected });
      }
    };
    await instance.attach(first.channel);
    await instance.attach(second.channel);
    const sessionId = await newSession(instance);
    const answer = await instance.request("session/prompt", prompt(sessionId, "perm:approve"));
    expect(answer).toMatchObject({ permission: selected });
    expect(permission(first.messages)).toEqual(permission(second.messages));
    await send(instance, "second", { id: permission(second.messages)?.id, result: { outcome: { outcome: "cancelled" } } });
    expect(await instance.request("fixture/inspect")).toMatchObject({
      replies: [{ id: 1, result: selected }],
    });
  });

  it("routes permission requests only to the channel that owns the active prompt", async () => {
    const instance = hub({ permissionTimeoutMs: 1_000 });
    const owner = client("owner");
    const other = client("other");
    await Promise.all([instance.attach(owner.channel), instance.attach(other.channel)]);
    const sessionId = await newSession(instance);
    const pending = send(instance, "owner", { id: 55, method: "session/prompt", params: prompt(sessionId, "perm:approve") });
    await vi.waitFor(() => expect(permission(owner.messages)).toBeDefined());
    expect(permission(other.messages)).toBeUndefined();
    const permId = permission(owner.messages)!.id as string;

    await send(instance, "other", { id: 56, method: "x/permissions", params: { sessionId } });
    const otherList = other.messages.find((m) => "id" in m && m.id === 56) as { result?: { permissions?: unknown[] } } | undefined;
    expect(otherList?.result?.permissions).toEqual([]);
    await send(instance, "other", { id: permId, result: { outcome: { outcome: "selected", optionId: "allow" } } });
    expect(instance.hasActiveWork()).toBe(true);

    const selected = { outcome: { outcome: "selected", optionId: "allow" } };
    await send(instance, "owner", { id: permId, result: selected });
    await pending;
    await vi.waitFor(() =>
      expect(owner.messages.find((m) => "id" in m && m.id === 55)).toMatchObject({ result: { permission: selected } }),
    );
  });

  it("queues a permission for a late attach and cancels an unanswered one", async () => {
    const transcriptDir = await mkdtemp(join(tmpdir(), "agentdeck-permission-"));
    dirs.push(transcriptDir);
    const instance = hub({ permissionTimeoutMs: 400, transcriptDir });
    const sessionId = await newSession(instance);
    const waiting = instance.request("session/prompt", prompt(sessionId, "perm:queued"));
    await vi.waitFor(async () => {
      const inspected = await instance.request("fixture/inspect") as { calls: { method: string }[] };
      expect(inspected.calls.some((call) => call.method === "session/prompt")).toBe(true);
    });
    const first = client("late");
    await instance.attach(first.channel);
    await vi.waitFor(() => expect(permission(first.messages)).toBeDefined());
    const permissionId = permission(first.messages)?.id;
    const selected = { outcome: { outcome: "selected", optionId: "allow" } };
    await send(instance, "late", { id: permissionId, result: selected });
    await expect(waiting).resolves.toMatchObject({ permission: selected });

    instance.detach("late");
    const cancelled = await instance.request("session/prompt", prompt(sessionId, "perm:timeout"));
    expect(cancelled).toMatchObject({ permission: { outcome: { outcome: "cancelled" } } });
    const after = client("after");
    await instance.attach(after.channel);
    expect(after.messages).toEqual([]);
    expect((await instance.transcript(sessionId)).entries).toMatchObject([
      { kind: "user" }, { kind: "permission", payload: { method: "session/request_permission", id: 1 } },
      { kind: "user" }, { kind: "permission", payload: { method: "session/request_permission", id: 2 } },
    ]);
  });

  it("persists JSONL, paginates by sequence and continues after reopening a transcript", async () => {
    const transcriptDir = await mkdtemp(join(tmpdir(), "agentdeck-acp-"));
    dirs.push(transcriptDir);
    const cursorAtUpdate: Promise<number>[] = [];
    const instance = hub({ transcriptDir, onUpdate: (id) => {
      cursorAtUpdate.push(instance.transcript(id).then((page) => page.nextSeq));
    } });
    const sessionId = await newSession(instance);
    await instance.request("session/prompt", prompt(sessionId, "history"));
    const [firstCursor, secondCursor] = await Promise.all(cursorAtUpdate);
    expect(firstCursor).toBeGreaterThanOrEqual(2);
    expect(secondCursor).toBe(3);

    const page = await instance.transcript(sessionId);
    expect(page.entries).toMatchObject([
      { seq: 1, kind: "user", payload: { method: "session/prompt", params: prompt(sessionId, "history") } },
      { seq: 2, kind: "update", payload: { method: "session/update" } },
      { seq: 3, kind: "update", payload: { method: "session/update" } },
    ]);
    expect(await instance.transcript(sessionId, 2)).toEqual({ entries: [page.entries[2]], nextSeq: 3 });
    expect(await instance.transcript(sessionId, 3)).toEqual({ entries: [], nextSeq: 3 });
    const file = join(transcriptDir, "fixture", sessionId + ".jsonl");
    expect((await readFile(file, "utf8")).trim().split("\n").map((line) => JSON.parse(line))).toEqual(page.entries);
    await instance.stop();
    await appendFile(file, '{"seq":4');
    const reopened = hub({ transcriptDir });
    expect(await reopened.transcript(sessionId)).toEqual(page);
    await reopened.request("session/prompt", prompt(sessionId, "more"));
    expect((await reopened.transcript(sessionId, 3)).entries.map(({ seq }) => seq)).toEqual([4, 5, 6]);
  });

  it("rejects all pending requests on crash and restarts on attach", async () => {
    const onState = vi.fn();
    const instance = hub({ onState }, ["--allow-crash"]);
    const first = client("first");
    await instance.attach(first.channel);
    const before = await instance.request("fixture/inspect") as { pid: number };
    const pending = Promise.allSettled([
      instance.request("fixture/hang"),
      instance.request("fixture/crash"),
    ]);
    for (const outcome of await pending) {
      expect(outcome).toMatchObject({ status: "rejected", reason: { code: "agent-exited" } });
    }
    expect(instance.state).toBe("error");
    expect(onState).toHaveBeenCalledWith("error", expect.any(AcpProcessError));
    const second = client("second");
    await instance.attach(second.channel);
    expect(instance.channelIds()).toEqual(["first", "second"]);
    expect(await instance.request("fixture/inspect")).toMatchObject({ initializeCount: 1 });
    expect(await instance.request("fixture/inspect")).not.toMatchObject({ pid: before.pid });
  });

  it("implements local extensions and degrades when list is unavailable", async () => {
    const instance = hub({}, ["--no-list"]);
    const first = client("first");
    await instance.attach(first.channel);
    await send(instance, "first", { id: 1, method: "x/ping" });
    await send(instance, "first", { id: 2, method: "x/sessions", params: { cwd } });
    await send(instance, "first", { id: 3, method: "x/transcript", params: { sessionId: "missing", afterSeq: 12 } });
    await send(instance, "first", { id: 4, method: "x/transcript", params: {} });
    await send(instance, "first", { id: 5, method: "x/custom" });
    expect(first.messages).toMatchObject([
      { id: 1, result: { pong: true, now: expect.any(String) } },
      { id: 2, result: { sessions: [] } },
      { id: 3, result: { entries: [], nextSeq: 12 } },
      { id: 4, error: { code: -32602 } },
      { id: 5, error: { code: -32601, data: { method: "x/custom" } } },
    ]);
    expect(await instance.request("fixture/inspect")).toMatchObject({
      calls: [
        { method: "initialize" },
        { method: "session/list", params: { cwd } },
        { method: "x/custom" },
        { method: "fixture/inspect" },
      ],
    });
  });

  it("validates cwd for both channel and internal session requests", async () => {
    const validateCwd = vi.fn(async (value: string) => {
      if (value !== cwd) throw new Error("Directory denied");
    });
    const instance = hub({ validateCwd });
    const first = client("first");
    await instance.attach(first.channel);
    await send(instance, "first", { id: "one", method: "session/new", params: { cwd: "/denied" } });
    await send(instance, "first", { id: "two", method: "session/resume", params: { sessionId: "session-1" } });
    await expect(instance.request("session/resume", { cwd: "/also-denied" })).rejects.toThrow("Directory denied");
    const sessionId = await newSession(instance);
    await expect(instance.request("session/resume", { sessionId, cwd })).resolves.toEqual({ sessionId });
    expect(first.messages).toMatchObject([
      { id: "one", error: { code: -32602, message: "Directory denied" } },
      { id: "two", error: { code: -32602, message: "Expected a cwd string" } },
    ]);
    expect(validateCwd.mock.calls).toEqual([["/denied"], ["/also-denied"], [cwd], [cwd]]);
    expect(await instance.request("fixture/inspect")).toMatchObject({
      calls: [{ method: "initialize" }, { method: "session/new" }, { method: "session/resume" }, { method: "fixture/inspect" }],
    });
  });

  it("times out a single request and reports spawn failure without crashing the hub", async () => {
    const instance = hub();
    await instance.start();
    await expect(instance.request("fixture/hang", {}, 25)).rejects.toMatchObject({ code: "request-timeout" });
    expect(instance.state).toBe("ready");
    await expect(instance.request("fixture/echo", { ok: true })).resolves.toMatchObject({ params: { ok: true } });

    const missing = hub({ spec: { ...instance.spec, command: join(cwd, "agentdeck-no-such-agent") } });
    await expect(missing.start()).rejects.toBeInstanceOf(AcpProcessError);
    expect(missing.state).toBe("error");
  });

  it("handles detach and stop during startup", async () => {
    const instance = hub({}, ["--slow-init"]);
    const first = client("first");
    const rejectedAttach = expect(instance.attach(first.channel)).rejects.toThrow("Channel detached");
    instance.detach("first");
    await rejectedAttach;
    expect(first.channel.closed).toHaveBeenCalledTimes(1);
    expect(instance.channelIds()).toEqual([]);

    const starting = hub({}, ["--slow-init"]);
    const second = client("second");
    const rejectedStart = expect(starting.attach(second.channel)).rejects.toBeInstanceOf(AcpProcessError);
    await starting.stop();
    await rejectedStart;
    expect(second.channel.closed).toHaveBeenCalledTimes(1);
    expect(starting.state).toBe("exited");
  });

  it("rejects unadvertised agent requests without sending them to channels", async () => {
    const instance = hub();
    const first = client("first");
    await instance.attach(first.channel);
    await instance.request("fixture/unsupportedClient");
    expect(first.messages).toEqual([]);
    expect(await instance.request("fixture/inspect")).toMatchObject({
      replies: [{ id: "agent-request", error: { code: -32601 } }],
    });
  });

  it("closes tracked sessions and escalates to SIGKILL for an agent that ignores SIGTERM", async () => {
    const directory = await mkdtemp(join(tmpdir(), "agentdeck-close-"));
    dirs.push(directory);
    const closeFile = join(directory, "closed");
    const instance = hub({}, ["--ignore-term"]);
    instance.spec.env = { ...instance.spec.env, ACP_CLOSE_FILE: closeFile };
    const sessionId = await newSession(instance);
    const { pid } = await instance.request("fixture/inspect") as { pid: number };
    const first = instance.stop();
    expect(instance.stop()).toBe(first);
    await first;
    expect(await readFile(closeFile, "utf8")).toBe(sessionId + "\n");
    expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
  });

  it("parses supported JSON-RPC shapes and rejects malformed frames", () => {
    expect(parseLine('{"jsonrpc":"2.0","id":0,"result":null}\r\n')).toEqual({ jsonrpc: "2.0", id: 0, result: null });
    expect(parseLine('{"jsonrpc":"2.0","method":"session/cancel"}')).toMatchObject({ method: "session/cancel" });
    for (const malformed of [
      "banner", "[]", "null", '{"jsonrpc":"2.0"}', '{"jsonrpc":"2.0","id":true,"method":"foo"}',
      '{"jsonrpc":"2.0","id":1,"result":3,"error":{"code":-1,"message":"err"}}',
    ]) expect(parseLine(malformed)).toBeUndefined();
  });

  it("auto-approves queued and future permissions via x/session/auto_approve and supports prompt hooks", async () => {
    const onPermission = vi.fn();
    const onPromptFinished = vi.fn();
    const transformPrompt = vi.fn(async (blocks: unknown[]) => blocks);
    const instance = hub({ permissionTimeoutMs: 1_000, onPermission, onPromptFinished, transformPrompt });
    const first = client("first");
    await instance.attach(first.channel);
    const sessionId = await newSession(instance);

    const waiting = instance.request("session/prompt", prompt(sessionId, "perm:queued"));
    await vi.waitFor(() => expect(onPermission).toHaveBeenCalledTimes(1));

    await send(instance, "first", { id: 42, method: "x/session/auto_approve", params: { sessionId, enabled: true } });
    expect(first.messages.some(m => "id" in m && m.id === 42)).toBe(true);
    await expect(waiting).resolves.toMatchObject({ permission: { outcome: { outcome: "selected", optionId: "allow" } } });

    const second = await instance.request("session/prompt", prompt(sessionId, "perm:instant"));
    expect(second).toMatchObject({ permission: { outcome: { outcome: "selected", optionId: "allow" } } });
    expect(onPermission).toHaveBeenCalledTimes(1);
    expect(transformPrompt).toHaveBeenCalledTimes(2);
    expect(onPromptFinished).toHaveBeenCalledWith(sessionId, "end_turn");
  });

  it("unwraps Windows npm .cmd shims and quotes generic .cmd files for cmd.exe", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agentdeck-winspawn-"));
    dirs.push(dir);
    const jsTarget = join(dir, "cli.js");
    const npmCmd = join(dir, "codex.cmd");
    const batCmd = join(dir, "tool.cmd");
    await writeFile(jsTarget, "console.log('ok');\n");
    await writeFile(npmCmd, `@ECHO off\r\n"%dp0%\\cli.js" %*\r\n`);
    await writeFile(batCmd, `@ECHO off\r\n"DeepSeek.exe" %*\r\n`);

    expect(prepareSpawn(npmCmd, ["--version"], "win32", "C:\\node.exe")).toEqual({
      command: "C:\\node.exe",
      args: [jsTarget, "--version"],
    });
    expect(prepareSpawn(batCmd, ["--profile", "acp"], "win32", "C:\\node.exe")).toMatchObject({
      command: expect.stringMatching(/cmd\.exe$/i),
      args: ["/d", "/s", "/c", expect.stringContaining("--profile acp")],
      windowsVerbatimArguments: true,
    });
  });

  it("evaluates 5 permission modes, project boundaries, dangerous commands, and preferOnce options", async () => {
    const makeReq = (kind: string, title: string, rawInput: Record<string, unknown> = {}, extraLoc?: string): JsonRpcRequest => ({
      jsonrpc: "2.0",
      id: "perm-1",
      method: "session/request_permission",
      params: {
        sessionId: "s1",
        toolCall: {
          toolCallId: "tc-1",
          kind,
          title,
          rawInput,
          ...(extraLoc ? { locations: [{ path: extraLoc }] } : {}),
        },
        options: [
          { optionId: "allow_always", name: "Always", kind: "allow_always" },
          { optionId: "allow_once", name: "Once", kind: "allow_once" },
          { optionId: "reject", name: "Reject", kind: "reject_once" },
        ],
      },
    });

    expect(pickAllowOption(makeReq("edit", "Edit file"), false)).toBe("allow_always");
    expect(pickAllowOption(makeReq("edit", "Edit file"), true)).toBe("allow_once");

    const projectCwd = "/work/my-app";
    expect(isWithinCwd("/work/my-app/src/index.ts", projectCwd)).toBe(true);
    expect(isWithinCwd("src/index.ts", projectCwd)).toBe(true);
    expect(isWithinCwd("../other-app/secret.txt", projectCwd)).toBe(false);
    expect(isWithinCwd("D:\\Repo\\file.ts", "d:\\repo")).toBe(true);
    expect(isWithinCwd("D:\\Other\\file.ts", "D:\\Repo")).toBe(false);

    expect(isDangerousCommand("sudo rm -rf /", projectCwd)).toMatchObject({ dangerous: true });
    expect(isDangerousCommand("git push origin main --force", projectCwd)).toMatchObject({ dangerous: true });
    expect(isDangerousCommand("cat /etc/passwd", projectCwd)).toMatchObject({ outsideProject: true });
    expect(isDangerousCommand("curl https://example.com", projectCwd)).toMatchObject({ dangerous: true });
    expect(isDangerousCommand("echo $(id)", projectCwd)).toMatchObject({ dangerous: true });
    expect(isDangerousCommand("cat $HOME/.ssh/id_rsa", projectCwd)).toMatchObject({ dangerous: true });
    expect(isDangerousCommand("cat sub/../secret", projectCwd)).toMatchObject({ outsideProject: true });
    expect(isDangerousCommand("npm test", projectCwd)).toEqual({ dangerous: false, outsideProject: false });

    expect(isWithinCwd("/work/my-app/.ssh/id_rsa", projectCwd)).toBe(false);
    expect(isWithinCwd("/work/my-app/.agentdeck/config.json", projectCwd)).toBe(false);
    expect(isWithinCwd("/work/my-app/.git/hooks/pre-commit", projectCwd)).toBe(false);

    const symDir = await mkdtemp(join(tmpdir(), "agentdeck-sym-"));
    dirs.push(symDir);
    const projReal = join(symDir, "proj");
    const outsideReal = join(symDir, "outside");
    await mkdir(projReal, { recursive: true });
    await mkdir(outsideReal, { recursive: true });
    await symlink(outsideReal, join(projReal, "link-out"));
    expect(isWithinCwd(join(projReal, "link-out", "secret.txt"), projReal)).toBe(false);

    const readInside = makeReq("read", "Read file", { path: "README.md" });
    const editInside = makeReq("edit", "Edit file", { file_path: "/work/my-app/src/a.ts" });
    const execInside = makeReq("execute", "Run tests", { command: "npm test" });
    const deleteInside = makeReq("delete", "Delete file", { path: "old.ts" });
    const editOutside = makeReq("edit", "Edit outside", { path: "/Users/dev/other/a.ts" });
    const execDanger = makeReq("execute", "Run sudo", { command: "sudo launchctl list" });
    const execOutsidePath = makeReq("execute", "Cat secret", { command: "cat /etc/passwd" });

    // full
    expect(evaluatePermissionPolicy("full", execDanger, projectCwd)).toBe("allow_always");
    // ask_all
    expect(evaluatePermissionPolicy("ask_all", readInside, projectCwd)).toBe("ask");
    // plan
    expect(evaluatePermissionPolicy("plan", readInside, projectCwd)).toBe("allow_once");
    expect(evaluatePermissionPolicy("plan", editInside, projectCwd)).toBe("ask");
    expect(evaluatePermissionPolicy("plan", execInside, projectCwd)).toBe("ask");
    // ask_major
    expect(evaluatePermissionPolicy("ask_major", readInside, projectCwd)).toBe("allow_once");
    expect(evaluatePermissionPolicy("ask_major", editInside, projectCwd)).toBe("allow_once");
    expect(evaluatePermissionPolicy("ask_major", execInside, projectCwd)).toBe("ask");
    expect(evaluatePermissionPolicy("ask_major", deleteInside, projectCwd)).toBe("ask");
    expect(evaluatePermissionPolicy("ask_major", editOutside, projectCwd)).toBe("ask");
    // project
    expect(evaluatePermissionPolicy("project", readInside, projectCwd)).toBe("allow_once");
    expect(evaluatePermissionPolicy("project", editInside, projectCwd)).toBe("allow_once");
    expect(evaluatePermissionPolicy("project", deleteInside, projectCwd)).toBe("ask");
    expect(evaluatePermissionPolicy("project", execInside, projectCwd)).toBe("ask");
    expect(evaluatePermissionPolicy("project", editOutside, projectCwd)).toBe("ask");
    expect(evaluatePermissionPolicy("project", execDanger, projectCwd)).toBe("ask");
    expect(evaluatePermissionPolicy("project", execOutsidePath, projectCwd)).toBe("ask");

    const onPermission = vi.fn();
    const instance = hub({ permissionTimeoutMs: 1_000, onPermission });
    const first = client("first");
    await instance.attach(first.channel);
    const sessionId = await newSession(instance);
    await send(instance, "first", { id: 91, method: "x/session/permission_mode", params: { sessionId, mode: "full" } });
    expect(instance.getSessionPermissionMode(sessionId)).toBe("full");
    await expect(instance.request("session/prompt", prompt(sessionId, "perm:instant"))).resolves
      .toMatchObject({ permission: { outcome: { outcome: "selected", optionId: "allow" } } });
    expect(onPermission).not.toHaveBeenCalled();
  });

  it("lists pending permissions via x/permissions, broadcasts x/permission/resolved, and keeps prompts alive longer than requestTimeoutMs", async () => {
    const onPermission = vi.fn();
    const instance = hub({ requestTimeoutMs: 150, promptTimeoutMs: 5_000, permissionTimeoutMs: 5_000, onPermission });
    const first = client("first");
    const second = client("second");
    await instance.attach(first.channel);
    const sessionId = await newSession(instance);

    // Start a prompt that blocks on permission longer than requestTimeoutMs (150ms)
    const waiting = instance.request("session/prompt", prompt(sessionId, "perm:wait"));
    await vi.waitFor(() => expect(onPermission).toHaveBeenCalledTimes(1));

    // Wait longer than requestTimeoutMs to prove session/prompt does not prematurely time out
    await new Promise((r) => setTimeout(r, 250));

    // Attach second client and query x/permissions explicitly
    await instance.attach(second.channel);
    await send(instance, "second", { id: 77, method: "x/permissions", params: { sessionId } });
    const listReply = second.messages.find((m) => "id" in m && m.id === 77) as { result?: { permissions?: Array<{ id: string; sessionId?: string }> } } | undefined;
    expect(listReply?.result?.permissions).toHaveLength(1);
    const permId = listReply!.result!.permissions![0].id;
    expect(listReply!.result!.permissions![0].sessionId).toBe(sessionId);

    // Answer from second client and verify BOTH clients receive x/permission/resolved
    await send(instance, "second", { id: permId, result: { outcome: { outcome: "selected", optionId: "allow" } } });
    await expect(waiting).resolves.toMatchObject({ permission: { outcome: { outcome: "selected", optionId: "allow" } } });

    await vi.waitFor(() => {
      expect(first.messages.some((m) => "method" in m && m.method === "x/permission/resolved" && (m.params as { id?: string })?.id === permId)).toBe(true);
      expect(second.messages.some((m) => "method" in m && m.method === "x/permission/resolved" && (m.params as { id?: string })?.id === permId)).toBe(true);
    });

    // Subsequent x/permissions is empty
    await send(instance, "second", { id: 78, method: "x/permissions", params: {} });
    const emptyReply = second.messages.find((m) => "id" in m && m.id === 78) as { result?: { permissions?: unknown[] } } | undefined;
    expect(emptyReply?.result?.permissions).toEqual([]);
  });
});

describe("ACP client terminals", () => {
  it("advertises terminal capability and runs terminal/create..release for the agent", async () => {
    const dir = await mkdtemp(join(tmpdir(), "acp-term-cwd-"));
    dirs.push(dir);
    const validateCwd = vi.fn(async () => {});
    const instance = hub({ validateCwd });
    const first = client("first");
    await instance.attach(first.channel);
    const sessionId = await newSession(instance);
    const script = "process.stdout.write('hello ' + process.cwd().split('/').pop())";
    const res = await instance.request("fixture/clientTerminal", { sessionId, script, cwd: dir, env: [{ name: "ACP_TERM", value: "1" }] }) as any;
    expect(res.created.result.terminalId).toMatch(/^term_/);
    expect(res.exited.result).toEqual({ exitCode: 0 });
    expect(res.output.result.output).toBe("hello " + dir.split("/").pop());
    expect(res.output.result.truncated).toBe(false);
    expect(validateCwd).toHaveBeenCalledWith(dir);
    const inspected = await instance.request("fixture/clientRequests") as any;
    expect(inspected.capabilities).toEqual({ terminal: true });
    expect(inspected.clientRequests.map((item: any) => item.method)).toEqual([
      "terminal/create", "terminal/wait_for_exit", "terminal/output", "terminal/release",
    ]);
    expect(inspected.clientRequests[3].response.result).toEqual({});
  });

  it("rejects terminal directories outside the allowed workspaces", async () => {
    const instance = hub({ validateCwd: async (value: string) => { if (!value.startsWith(cwd)) throw new Error("Directory is outside the allowed workspaces"); } });
    const first = client("first");
    await instance.attach(first.channel);
    const sessionId = await newSession(instance);
    const script = "process.stdout.write('x')";
    const denied = await instance.request("fixture/clientTerminal", { sessionId, script, cwd: "/etc" }) as any;
    expect(denied.created.error).toMatchObject({ code: -32602, message: "Directory is outside the allowed workspaces" });
  });

  it("kills a long-running terminal", async () => {
    const instance = hub();
    const first = client("first");
    await instance.attach(first.channel);
    const sessionId = await newSession(instance);
    const res = await instance.request("fixture/clientTerminal", { sessionId, script: "setInterval(() => {}, 1000)", cwd, kill: true }) as any;
    expect(res.created.result.terminalId).toMatch(/^term_/);
    expect(res.killed.result).toEqual({});
  });

  it("returns -32601 for unknown client methods and keeps permission requests working", async () => {
    const instance = hub();
    const first = client("first");
    await instance.attach(first.channel);
    await instance.request("fixture/unsupportedClient");
    const replies = first.messages.filter((message) => "id" in message) as any[];
    // the rejected client request may be delivered to any channel; ensure the error text exists somewhere
    expect(JSON.stringify(replies) + JSON.stringify((await instance.request("fixture/inspect") as any).replies)).toContain("Unsupported client method: fs/read_text_file");
  });
});
