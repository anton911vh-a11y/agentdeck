import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { RoomSpace } from "../src/roomSpace.ts";

let home: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "agentdeck-room-test-"));
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

it("rejects traversal in room ids, task ids and knowledge paths and never writes outside the room", async () => {
  expect(() => new RoomSpace(home, "../escape")).toThrow(/roomId/i);
  expect(() => new RoomSpace(home, "room/escape")).toThrow(/roomId/i);
  expect(() => new RoomSpace(home, "room\\escape")).toThrow(/roomId/i);
  expect(() => new RoomSpace(home, "room_ok")).not.toThrow();

  const space = new RoomSpace(home, "room_ok");
  await expect(space.publishKnowledge({ filename: "../evil.md", content: "x" })).rejects.toMatchObject({ code: "bad-request" });
  await expect(space.publishKnowledge({ filename: "note.md", source: "../escape", content: "x" })).rejects.toMatchObject({ code: "bad-request" });
  await expect(space.publishKnowledge({ filename: "index.json", content: "{}" })).rejects.toMatchObject({ code: "bad-request" });
  await expect(space.claimTask({ taskId: "../rtask-000001" })).rejects.toMatchObject({ code: "bad-request" });
  await expect(space.finishTask({ taskId: "../../etc/passwd" })).rejects.toMatchObject({ code: "bad-request" });

  await expect(stat(join(home, "shared", "rooms", "evil.md"))).rejects.toThrow();
  await expect(stat(join(home, "evil.md"))).rejects.toThrow();
  await expect(stat(join(home, "shared", "rooms", "room_ok", "knowledge"))).rejects.toThrow();

  const created = await space.createTask({ title: "Do work" });
  expect(created.taskId).toMatch(/^rtask-\d{6}$/);
  await expect(space.claimTask({ taskId: created.taskId })).resolves.toMatchObject({ ok: true, taskId: created.taskId });
  await expect(space.finishTask({ taskId: created.taskId, outcome: "done" })).resolves.toMatchObject({ ok: true });
  await expect(space.publishKnowledge({ filename: "notes.md", content: "hello" })).resolves.toMatchObject({ file: "notes.md", source: "system" });
  expect(await readFile(join(home, "shared", "rooms", "room_ok", "knowledge", "notes.md"), "utf8")).toBe("hello");
});

it("stores leader subtask assignee/model, counts attempts and syncs queue status", async () => {
  const space = new RoomSpace(home, "room_tasks");
  const parent = await space.createTask({ title: "Починить сборку" });
  const created = await space.createTask({
    title: "Собрать APK", prompt: "Собери APK", assignee: "agent:h1:zcode", model: "GLM-5.4",
    parentId: parent.taskId, maxAttempts: 2, createdBy: "leader",
  });
  expect(created).toMatchObject({ assignee: "agent:h1:zcode", model: "GLM-5.4", maxAttempts: 2 });
  expect(created.taskId).not.toBe(parent.taskId);
  expect(created.taskId).toMatch(/^rtask-\d{6}$/);

  // Claim increments attempts; the same holder may re-claim to retry, other agents cannot steal the lock.
  expect(await space.claimTask({ taskId: created.taskId, agentId: "agent:h1:zcode" })).toMatchObject({ ok: true, attempts: 1 });
  expect(await space.claimTask({ taskId: created.taskId, agentId: "agent:h1:zcode" })).toMatchObject({ ok: true, attempts: 2 });
  expect(await space.claimTask({ taskId: created.taskId, agentId: "agent:h1:codex" })).toMatchObject({ ok: false });

  const inProgress = await space.listTasks() as Array<Record<string, unknown>>;
  expect(inProgress.find(task => task.id === created.taskId)).toMatchObject({
    status: "in_progress", assignee: "agent:h1:zcode", model: "GLM-5.4", attempts: 2, parentId: parent.taskId,
  });

  expect(await space.finishTask({
    taskId: created.taskId, agentId: "agent:h1:zcode", outcome: "done",
    artifact: "knowledge/result.md", summary: "APK собран",
  })).toMatchObject({ ok: true, status: "done" });
  const done = await space.listTasks() as Array<Record<string, unknown>>;
  expect(done.find(task => task.id === created.taskId)).toMatchObject({
    status: "done", outcome: "done", artifact: "knowledge/result.md", summary: "APK собран",
  });
  expect(await space.getTask({ taskId: created.taskId })).toMatchObject({
    id: created.taskId, title: "Собрать APK", prompt: "Собери APK", status: "done",
  });

  const events = (await readFile(join(home, "shared", "rooms", "room_tasks", "events", "events.jsonl"), "utf8"))
    .trim().split("\n").map(line => JSON.parse(line) as { type: string; payload: Record<string, unknown> });
  expect(events.find(event => event.type === "task.done")).toMatchObject({
    payload: { outcome: "done", artifact: "knowledge/result.md", summary: "APK собран" },
  });
  await expect(space.createTask({ title: "Bad", parentId: "../escape" })).rejects.toMatchObject({ code: "bad-request" });
  await expect(space.getTask({ taskId: "rtask-999999" })).resolves.toBeNull();
});

it("recovers a stale task lock after its TTL and keeps fresh locks", async () => {
  const space = new RoomSpace(home, "room_locks");
  const created = await space.createTask({ title: "Retry me" });
  const lockDir = join(home, "shared", "rooms", "room_locks", "locks", `task-${created.taskId}.lock`);
  await mkdir(lockDir, { recursive: true });
  await writeFile(join(lockDir, "info"), JSON.stringify({ holder: "dead-agent", ts: Date.now(), ttl: 60_000 }));
  expect(await space.claimTask({ taskId: created.taskId, agentId: "agent:h1:zcode" })).toMatchObject({ ok: false });
  await writeFile(join(lockDir, "info"), JSON.stringify({ holder: "dead-agent", ts: Date.now() - 120_000, ttl: 60_000 }));
  expect(await space.claimTask({ taskId: created.taskId, agentId: "agent:h1:zcode" })).toMatchObject({ ok: true, attempts: 1 });
  expect(await space.finishTask({ taskId: created.taskId, agentId: "agent:h1:zcode", outcome: "done" })).toMatchObject({ ok: true });
  await expect(stat(lockDir)).rejects.toThrow();
});

it("syncs the agent catalog into an existing room registry without losing the team", async () => {
  const space = new RoomSpace(home, "room_catalog");
  await space.setTeam({ mode: "manual", leader: "agent:h1:zcode", subordinates: [], experts: {} });
  const catalog = await space.syncCatalog([
    { id: "zcode", name: "ZCode", kind: "exec", status: "stopped", capabilities: { exec: true } },
  ] as Parameters<RoomSpace["syncCatalog"]>[0]);
  expect(catalog).toMatchObject([{ id: "zcode", harness: "ZCode", capabilities: ["exec"] }]);
  expect(await space.listAgents()).toMatchObject([{ id: "zcode", harness: "ZCode" }]);
  expect(await space.getTeam()).toMatchObject({ mode: "manual", leader: "agent:h1:zcode" });
});
