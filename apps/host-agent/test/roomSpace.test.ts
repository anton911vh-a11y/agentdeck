import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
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
