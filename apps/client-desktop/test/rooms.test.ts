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
  getRoomCatalog: vi.fn(async (roomId: string) => ({
    roomId,
    users: [
      { id: "u1", displayName: "Owner", email: "o@example.com", role: "owner", hosts: [
        { id: "h1", name: "Mac", platform: "darwin", version: "1.0", online: true, ownerId: "u1", ownerName: "Owner", agents: [
          { id: "zcode", name: "ZCode", kind: "exec", models: ["GLM-5.4", "GLM-5.3-Flash"], defaultModel: "GLM-5.3-Flash" },
          { id: "dsh", name: "DeepSeek Harness", kind: "acp", models: ["deepseek-v4.1-flash"], defaultModel: "deepseek-v4.1-flash" },
        ] },
      ] },
      { id: "u2", displayName: "Friend", email: "f@example.com", role: "member", hosts: [
        { id: "h2", name: "Win PC", platform: "win32", version: "1.0", online: false, ownerId: "u2", ownerName: "Friend", agents: [
          { id: "codex", name: "Codex", kind: "exec", models: ["gpt-6.2-sol"], defaultModel: "gpt-6.2-sol" },
        ] },
      ] },
    ],
  })),
  setRoomTeam: vi.fn(async (_roomId: string, team: Record<string, unknown>) => team),
  roomCommand: vi.fn(async (_roomId: string, _cmd: string, _payload?: Record<string, unknown>): Promise<unknown> => ({})),
  createRoom: vi.fn(async (input: { name: string; projectPath: string }) => ({
    ...makeRoom("room_1"), name: input.name, projectPath: input.projectPath,
  })),
  inviteRoomMember: vi.fn(async () => undefined),
  removeRoomMember: vi.fn(async () => undefined),
  leaveRoom: vi.fn(async () => undefined),
  deleteRoom: vi.fn(async () => undefined),
  renameRoom: vi.fn(async () => makeRoom("room_1")),
  updateRoom: vi.fn(async () => makeRoom("room_1")),
  listRoomMessages: vi.fn(async () => []),
  listRoomEvents: vi.fn(async () => []),
  connectRoomStream: vi.fn(async () => undefined),
  disconnectRoomStream: vi.fn(async () => undefined),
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
  api.roomCommand.mockImplementation(async () => ({}));
  api.setRoomTeam.mockImplementation(async (_roomId: string, team: Record<string, unknown>) => team);
  api.getRoomTeam.mockImplementation(async () => ({ mode: "manual" as const }));
  for (const key of Object.keys(fields)) delete fields[key];
  S.roomDetail = null;
  S.createRoomModal = null;
  S.roomInviteModal = null;
  S.roomTaskModal = null;
  S.roomRenameModal = null;
  S.roomTeamModal = null;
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
  expect(api.roomCommand).toHaveBeenCalledWith("room_1", "rooms.tasks.create", { title: "Write docs", dispatch: false });
  expect(S.roomTaskModal).toBeNull();

  rooms.openRoomRenameModal("room_1", "Old name");
  expect(S.roomRenameModal?.name).toBe("Old name");
  expect(rooms.roomRenameModalHtml()).toContain('data-action="room-rename-save"');
  fields["room-rename-name"] = "New name";
  fields["room-rename-path"] = "/work";
  await rooms.saveRoomRenameModal();
  expect(api.updateRoom).toHaveBeenCalledWith("room_1", { name: "New name", projectPath: "/work" });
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
    room: makeRoom("room_old"), tab: "chat" as const, taskFilter: "all" as const,
    tasks: [] as unknown[], knowledge: [] as unknown[], messages: [], events: [],
    messageDraft: "", triggerLeader: false, sending: false,
    team: null, loading: false, busy: false, error: "",
  };
  S.roomDetail = oldDetail;
  const pending = rooms.refreshRoomSpace("room_old");
  const newDetail = {
    room: makeRoom("room_new"), tab: "chat" as const, taskFilter: "all" as const,
    tasks: [] as unknown[], knowledge: [] as unknown[], messages: [], events: [],
    messageDraft: "", triggerLeader: false, sending: false,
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


test("room team editor builds a team from users, computers and harnesses with models", async () => {
  S.roomDetail = {
    room: makeRoom("room_1"), tasks: [], knowledge: [], team: { mode: "manual" },
    loading: false, busy: false, error: "",
  } as unknown as typeof S.roomDetail;
  rooms.openRoomTeamModal("room_1");
  expect(S.roomTeamModal?.loading).toBe(true);
  for (let i = 0; i < 30 && S.roomTeamModal?.loading; i++) await new Promise(resolve => setTimeout(resolve, 0));
  expect(api.getRoomCatalog).toHaveBeenCalledWith("room_1");
  const html = rooms.roomTeamModalHtml();
  expect(html).toContain("ZCode");
  expect(html).toContain("GLM-5.3-Flash");
  expect(html).toContain("Пользователь");
  expect(html).toContain("Компьютер");
  expect(html).toContain("Win PC");

  rooms.toggleTeamActor("user", { userId: "u2" });
  rooms.toggleTeamActor("host", { hostId: "h1" });
  rooms.toggleTeamActor("agent", { hostId: "h1", agentId: "zcode" });
  rooms.toggleTeamActor("agent", { hostId: "h2", agentId: "codex" });
  const modal = S.roomTeamModal!;
  expect(modal.members.map(m => m.id)).toEqual(["user:u2", "host:h1", "agent:h1:zcode", "agent:h2:codex"]);
  expect(modal.members.find(m => m.id === "agent:h1:zcode")).toMatchObject({ model: "GLM-5.3-Flash", label: "ZCode · Mac", userId: "u1" });
  expect(modal.members.find(m => m.id === "user:u2")).toMatchObject({ label: "Friend" });
  expect(modal.leader).toBe("user:u2");

  rooms.setRoomTeamLeader("agent:h1:zcode");
  expect(modal.leader).toBe("agent:h1:zcode");
  rooms.setRoomTeamLeader("missing");
  expect(modal.leader).toBe("");
  rooms.setRoomTeamLeader("agent:h1:zcode");

  rooms.setRoomTeamActorModel("agent:h1:zcode", "GLM-5.4");
  expect(modal.members.find(m => m.id === "agent:h1:zcode")?.model).toBe("GLM-5.4");
  expect(rooms.roomTeamModalHtml()).toContain('data-change="room-team-model"');

  await rooms.saveRoomTeamModal();
  expect(api.setRoomTeam).toHaveBeenCalledWith("room_1", expect.objectContaining({
    mode: "manual",
    leader: "agent:h1:zcode",
    members: expect.arrayContaining([
      expect.objectContaining({ id: "agent:h1:zcode", model: "GLM-5.4", role: "leader" }),
      expect.objectContaining({ id: "agent:h2:codex", model: "gpt-6.2-sol", role: "member" }),
      expect.objectContaining({ id: "user:u2", role: "member" }),
    ]),
  }));
  expect(S.roomTeamModal).toBeNull();

  // Removing the leader clears the selection.
  rooms.openRoomTeamModal("room_1");
  for (let i = 0; i < 30 && S.roomTeamModal?.loading; i++) await new Promise(resolve => setTimeout(resolve, 0));
  rooms.toggleTeamActor("agent", { hostId: "h1", agentId: "zcode" });
  expect(S.roomTeamModal?.leader).toBe("agent:h1:zcode");
  rooms.toggleTeamActor("agent", { hostId: "h1", agentId: "zcode" });
  expect(S.roomTeamModal?.leader).toBe("");
});

test("room task modal lets you assign a team member when a team exists", async () => {
  S.roomDetail = {
    room: makeRoom("room_1"), tasks: [], knowledge: [],
    team: { mode: "manual", leader: "agent:h1:zcode", members: [
      { id: "agent:h1:zcode", kind: "agent", hostId: "h1", agentId: "zcode", label: "ZCode · Mac", model: "GLM-5.4", role: "leader" },
    ] },
    loading: false, busy: false, error: "",
  } as unknown as typeof S.roomDetail;
  rooms.openRoomTaskModal("room_1");
  const html = rooms.roomTaskModalHtml();
  expect(html).toContain("Исполнитель из команды");
  expect(html).toContain("ZCode · Mac");
  S.roomTaskModal!.assignee = "agent:h1:zcode";
  fields["room-task-title"] = "Собрать релиз";
  fields["room-task-assignee"] = "agent:h1:zcode";
  await rooms.saveRoomTaskModal();
  expect(api.roomCommand).toHaveBeenCalledWith("room_1", "rooms.tasks.create", {
    title: "Собрать релиз", assignee: "agent:h1:zcode", dispatch: false,
  });
});

test("room task actions, branding and placeholders are fixed", () => {
  const inProgressHtml = rooms.taskRowHtml({ id: "rtask-000001", title: "Work", status: "in_progress" }, "room_1", [], true);
  expect(inProgressHtml).toContain('data-action="room-task-finish"');
  expect(inProgressHtml).toContain('data-action="room-task-cancel"');
  const doneHtml = rooms.taskRowHtml({ id: "rtask-000002", title: "Done", status: "done", artifact: "knowledge/report.md" }, "room_1", [], true);
  expect(doneHtml).not.toContain('data-action="room-task-finish"');
  expect(doneHtml).toContain('data-action="room-knowledge-open"');
  const openMemberHtml = rooms.taskRowHtml({ id: "rtask-000003", title: "Open", status: "open" }, "room_1", [], false);
  expect(openMemberHtml).not.toContain('data-action="room-task-dispatch"');
  expect(openMemberHtml).toContain('data-action="room-task-claim"');

  rooms.openInviteModal("room_1");
  expect(rooms.roomInviteModalHtml()).toContain("AgentDeck");
  expect(rooms.roomInviteModalHtml()).not.toContain("MultiTool");

  rooms.openCreateRoomModal();
  expect(rooms.createRoomModalHtml()).toContain("Бэкенд проекта");
});
