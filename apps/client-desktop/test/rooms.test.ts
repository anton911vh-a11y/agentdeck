import { beforeEach, expect, test, vi } from "vitest";

const makeRoom = (id: string) => ({
  id, name: `Room ${id}`, projectPath: "/work", ownerId: "u1", hostId: "h1",
  members: [], invitations: [], team: { mode: "manual" as const },
  createdAt: "2026-01-01T00:00:00.000Z",
});

const api = {
  listRooms: vi.fn(async () => []),
  browseWorkspaces: vi.fn(async (_hostId: string, path?: string) => ({
    path: path || "/work", parent: "/", entries: [{ name: "repo", path: "/work/repo", isDir: true }], roots: ["/work"],
  })),
  getRoom: vi.fn(async (id: string) => makeRoom(id)),
  getRoomTeam: vi.fn(async () => ({ mode: "manual" as const })),
  roomCommand: vi.fn(async (_roomId: string, _cmd: string, _payload?: Record<string, unknown>): Promise<unknown> => ({})),
  createRoom: vi.fn(async (input: { name: string; projectPath: string }) => ({
    ...makeRoom("room_1"), name: input.name, projectPath: input.projectPath,
  })),
  inviteRoomMember: vi.fn(async () => undefined),
  removeRoomMember: vi.fn(async () => undefined),
  leaveRoom: vi.fn(async () => undefined),
  deleteRoom: vi.fn(async () => undefined),
  renameRoom: vi.fn(async () => makeRoom("room_1")),
};

const fields: Record<string, string> = {};
Object.defineProperty(globalThis, "window", {
  configurable: true,
  value: { agentdeck: api },
});
Object.defineProperty(globalThis, "document", {
  configurable: true,
  value: {
    querySelector: (selector: string) => {
      const match = /^\[data-field=(.+)\]$/.exec(selector);
      return match ? { value: fields[match[1]] ?? "" } : null;
    },
    getElementById: () => null,
  },
});

const { S } = await import("../src/renderer/state.ts");
const rooms = await import("../src/renderer/rooms.ts");

beforeEach(() => {
  vi.clearAllMocks();
  for (const key of Object.keys(fields)) delete fields[key];
  S.roomDetail = null;
  S.createRoomModal = null;
  S.roomInviteModal = null;
  S.roomTaskModal = null;
  S.roomRenameModal = null;
  S.rooms = [];
});

test("create room modal uses close-modal and survives being closed while saving", async () => {
  S.createRoomModal = {
    name: "", projectPath: "", hostIds: [], hostId: "", browse: null, browsing: false, browseError: "",
    busy: false, error: "",
  };
  const html = rooms.createRoomModalHtml();
  expect(html).toContain('data-action="close-modal"');
  expect(html).not.toContain('data-action="modal-close"');

  let rejectCreate!: (error: Error) => void;
  api.createRoom.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectCreate = reject; }));
  fields["room-name"] = "Test";
  fields["room-project"] = "/work";
  fields["room-host"] = "";
  const saving = rooms.saveRoomModal();
  expect(S.createRoomModal?.busy).toBe(true);
  S.createRoomModal = null;
  rejectCreate(new Error("network down"));
  await expect(saving).resolves.toBeUndefined();
  expect(S.createRoomModal).toBeNull();
});

test("room invite, task and rename flows work through in-app modals", async () => {
  rooms.openInviteModal("room_1");
  expect(S.roomInviteModal).toMatchObject({ roomId: "room_1", value: "", busy: false });
  expect(rooms.roomInviteModalHtml()).toContain('data-action="room-invite-save"');
  fields["room-invite-user"] = "user@example.com";
  await rooms.saveInviteModal();
  expect(api.inviteRoomMember).toHaveBeenCalledWith("room_1", "user@example.com");
  expect(S.roomInviteModal).toBeNull();

  rooms.openRoomTaskModal("room_1");
  expect(rooms.roomTaskModalHtml()).toContain('data-action="room-task-create-save"');
  fields["room-task-title"] = "Write docs";
  await rooms.saveRoomTaskModal();
  expect(api.roomCommand).toHaveBeenCalledWith("room_1", "rooms.tasks.create", { title: "Write docs" });
  expect(S.roomTaskModal).toBeNull();

  rooms.openRoomRenameModal("room_1", "Old name");
  expect(S.roomRenameModal?.name).toBe("Old name");
  expect(rooms.roomRenameModalHtml()).toContain('data-action="room-rename-save"');
  fields["room-rename-name"] = "New name";
  await rooms.saveRoomRenameModal();
  expect(api.renameRoom).toHaveBeenCalledWith("room_1", "New name");
  expect(S.roomRenameModal).toBeNull();
});

test("refreshRoomSpace ignores stale responses after the user switched rooms", async () => {
  let resolveTasks!: (value: unknown) => void;
  let resolveKnowledge!: (value: unknown) => void;
  api.roomCommand.mockImplementation((_roomId: string, cmd: string) => {
    if (cmd === "rooms.tasks.list") return new Promise(resolve => { resolveTasks = resolve; });
    return new Promise(resolve => { resolveKnowledge = resolve; });
  });
  const oldDetail = {
    room: makeRoom("room_old"), tasks: [] as unknown[], knowledge: [] as unknown[],
    team: null, loading: false, busy: false, error: "",
  };
  S.roomDetail = oldDetail;
  const pending = rooms.refreshRoomSpace("room_old");
  const newDetail = {
    room: makeRoom("room_new"), tasks: [] as unknown[], knowledge: [] as unknown[],
    team: null, loading: false, busy: false, error: "",
  };
  S.roomDetail = newDetail;
  resolveTasks({ tasks: [{ id: "t1" }] });
  for (let i = 0; i < 10 && typeof resolveKnowledge !== "function"; i++) await Promise.resolve();
  resolveKnowledge({ entries: [{ path: "knowledge/x.md" }] });
  await pending;
  expect(oldDetail.tasks).toEqual([]);
  expect(oldDetail.knowledge).toEqual([]);
  expect(newDetail.tasks).toEqual([]);
  expect(newDetail.knowledge).toEqual([]);
});

test("create room modal browses folders and picks one into the path field", async () => {
  S.hosts = [
    { id: "h1", name: "Mac", online: true, platform: "darwin", agents: [] },
    { id: "h2", name: "PC", online: false, platform: "win32", agents: [] },
  ] as unknown as typeof S.hosts;
  rooms.openCreateRoomModal();
  expect(S.createRoomModal?.hostId).toBe("h1");
  expect(S.createRoomModal?.hostIds).toEqual(["h1"]);
  for (let i = 0; i < 10 && S.createRoomModal?.browsing; i++) await Promise.resolve();
  expect(api.browseWorkspaces).toHaveBeenCalledWith("h1", undefined);
  expect(rooms.createRoomModalHtml()).toContain("repo");

  rooms.setCreateRoomPath("/work/repo");
  expect(S.createRoomModal?.projectPath).toBe("/work/repo");
  rooms.createRoomBrowse("/work/repo");
  expect(api.browseWorkspaces).toHaveBeenCalledWith("h1", "/work/repo");

  rooms.selectCreateRoomHost("h2");
  expect(S.createRoomModal?.hostId).toBe("h2");
  expect(S.createRoomModal?.hostIds).toEqual(["h2"]);
  expect(rooms.createRoomModalHtml()).not.toContain('value="h2" selected');
});
