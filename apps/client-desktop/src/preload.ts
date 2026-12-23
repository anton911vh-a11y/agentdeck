import { contextBridge, ipcRenderer } from "electron";
import type {
  AdminUserSummary, AgentDraft, AttachedFile, AuthState, BootstrapData, ClientEvent, DesktopBridge, HealthInfo, HostLogs, HostSummary,
  LoginInput, PairingInfo, Room, RoomTeam, RoomTeamCatalog, TaskInfo, WorkspaceBrowseResult,
} from "./shared.ts";

const bridge: DesktopBridge = {
  bootstrap: () => ipcRenderer.invoke("app:bootstrap") as Promise<BootstrapData>,
  serverHealth: (origin: string) => ipcRenderer.invoke("server:health", origin) as Promise<HealthInfo>,
  login: (input: LoginInput) => ipcRenderer.invoke("auth:login", input) as Promise<AuthState>,
  logout: () => ipcRenderer.invoke("auth:logout") as Promise<AuthState>,
  switchProfile: (origin: string) => ipcRenderer.invoke("profiles:switch", origin) as Promise<AuthState>,
  removeProfile: (origin: string) => ipcRenderer.invoke("profiles:remove", origin) as Promise<AuthState>,

  listHosts: () => ipcRenderer.invoke("hosts:list") as Promise<HostSummary[]>,
  listAdminUsers: () => ipcRenderer.invoke("admin:users") as Promise<AdminUserSummary[]>,
  createPairingCode: () => ipcRenderer.invoke("hosts:pairingCode") as Promise<PairingInfo>,
  renameHost: (hostId: string, name: string) => ipcRenderer.invoke("hosts:rename", hostId, name) as Promise<void>,
  deleteHost: (hostId: string) => ipcRenderer.invoke("hosts:delete", hostId) as Promise<void>,
  getWorkspaces: (hostId: string) => ipcRenderer.invoke("hosts:workspaces", hostId) as Promise<string[]>,
  updateWorkspaces: (hostId: string, allowedWorkspaces: string[]) =>
    ipcRenderer.invoke("hosts:updateWorkspaces", hostId, allowedWorkspaces) as Promise<string[]>,
  browseWorkspaces: (hostId: string, path?: string) =>
    ipcRenderer.invoke("hosts:browseWorkspaces", hostId, path) as Promise<WorkspaceBrowseResult>,
  getHostLogs: (hostId: string, lines?: number) =>
    ipcRenderer.invoke("hosts:logs", hostId, lines) as Promise<HostLogs>,
  rescanAgents: (hostId: string) => ipcRenderer.invoke("hosts:rescan", hostId) as Promise<HostSummary["agents"]>,
  agentControl: (hostId: string, agentId: string, action: "start" | "stop") =>
    ipcRenderer.invoke("agents:control", hostId, agentId, action) as Promise<unknown>,
  addAgent: (hostId: string, draft: AgentDraft) =>
    ipcRenderer.invoke("agents:add", hostId, draft) as Promise<HostSummary["agents"][number]>,
  updateAgent: (hostId: string, agentId: string, patch: Partial<AgentDraft> & { enabled?: boolean }) =>
    ipcRenderer.invoke("agents:update", hostId, agentId, patch) as Promise<HostSummary["agents"][number]>,
  removeAgent: (hostId: string, agentId: string) =>
    ipcRenderer.invoke("agents:remove", hostId, agentId) as Promise<void>,

  createTask: (hostId: string, agentId: string, prompt: string, cwd?: string) =>
    ipcRenderer.invoke("tasks:create", hostId, agentId, prompt, cwd) as Promise<TaskInfo>,
  getTask: (taskId: string) => ipcRenderer.invoke("tasks:get", taskId) as Promise<TaskInfo>,
  cancelTask: (taskId: string) => ipcRenderer.invoke("tasks:cancel", taskId) as Promise<void>,
  startTaskStream: (taskId: string) => ipcRenderer.invoke("tasks:stream", taskId) as Promise<void>,
  stopTaskStream: () => ipcRenderer.invoke("tasks:stopStream") as Promise<void>,

  listRooms: () => ipcRenderer.invoke("rooms:list") as Promise<Room[]>,
  listRoomInvitations: () => ipcRenderer.invoke("rooms:invitations") as Promise<import("./shared.ts").RoomInvitationView[]>,
  declineRoomInvitation: (roomId: string) =>
    ipcRenderer.invoke("rooms:declineInvitation", roomId) as Promise<void>,
  enableRoomHost: (roomId: string, hostId: string) =>
    ipcRenderer.invoke("rooms:enableHost", roomId, hostId) as Promise<Room>,
  disableRoomHost: (roomId: string, hostId: string) =>
    ipcRenderer.invoke("rooms:disableHost", roomId, hostId) as Promise<Room>,
  createRoom: (room: { name: string; projectPath: string; hostIds?: string[] }) =>
    ipcRenderer.invoke("rooms:create", room) as Promise<Room>,
  getRoom: (roomId: string) => ipcRenderer.invoke("rooms:get", roomId) as Promise<Room>,
  renameRoom: (roomId: string, name: string) => ipcRenderer.invoke("rooms:rename", roomId, name) as Promise<Room>,
  updateRoom: (roomId: string, patch: { name?: string; projectPath?: string }) =>
    ipcRenderer.invoke("rooms:update", roomId, patch) as Promise<Room>,
  deleteRoom: (roomId: string) => ipcRenderer.invoke("rooms:delete", roomId) as Promise<void>,
  inviteRoomMember: (roomId: string, userId: string) => ipcRenderer.invoke("rooms:invite", roomId, userId) as Promise<void>,
  setRoomMemberRole: (roomId: string, userId: string, role: "admin" | "member") =>
    ipcRenderer.invoke("rooms:setMemberRole", roomId, userId, role) as Promise<Room>,
  joinRoom: (roomId: string) => ipcRenderer.invoke("rooms:join", roomId) as Promise<Room>,
  leaveRoom: (roomId: string) => ipcRenderer.invoke("rooms:leave", roomId) as Promise<void>,
  removeRoomMember: (roomId: string, userId: string) => ipcRenderer.invoke("rooms:removeMember", roomId, userId) as Promise<void>,
  getRoomTeam: (roomId: string) => ipcRenderer.invoke("rooms:getTeam", roomId) as Promise<RoomTeam>,
  setRoomTeam: (roomId: string, team: RoomTeam) => ipcRenderer.invoke("rooms:setTeam", roomId, team) as Promise<RoomTeam>,
  getRoomCatalog: (roomId: string) => ipcRenderer.invoke("rooms:catalog", roomId) as Promise<RoomTeamCatalog>,
  roomCommand: (roomId: string, cmd: string, payload?: Record<string, unknown>) =>
    ipcRenderer.invoke("rooms:command", roomId, cmd, payload) as Promise<unknown>,
  readRoomKnowledge: (roomId: string, filename: string) =>
    ipcRenderer.invoke("rooms:knowledgeRead", roomId, filename) as Promise<import("./shared.ts").RoomKnowledgeDocument>,
  publishRoomKnowledge: (roomId: string, input: { title?: string; filename?: string; content: string }) =>
    ipcRenderer.invoke("rooms:knowledgePublish", roomId, input) as Promise<unknown>,
  deleteRoomKnowledge: (roomId: string, filename: string) =>
    ipcRenderer.invoke("rooms:knowledgeDelete", roomId, filename) as Promise<void>,
  listRoomMessages: (roomId: string, limit?: number) =>
    ipcRenderer.invoke("rooms:messagesList", roomId, limit) as Promise<import("./shared.ts").RoomMessage[]>,
  postRoomMessage: (roomId: string, input: { text: string; triggerLeader?: boolean; taskId?: string }) =>
    ipcRenderer.invoke("rooms:messagesPost", roomId, input) as Promise<Record<string, unknown>>,
  listRoomEvents: (roomId: string, limit?: number) =>
    ipcRenderer.invoke("rooms:eventsList", roomId, limit) as Promise<import("./shared.ts").RoomEvent[]>,
  connectRoomStream: (roomId: string) =>
    ipcRenderer.invoke("rooms:streamConnect", roomId) as Promise<void>,
  disconnectRoomStream: () =>
    ipcRenderer.invoke("rooms:streamDisconnect") as Promise<void>,

  acpConnect: (hostId: string, agentId: string) =>
    ipcRenderer.invoke("acp:connect", hostId, agentId) as Promise<void>,
  acpDisconnect: () => ipcRenderer.invoke("acp:disconnect") as Promise<void>,
  acpRequest: (method: string, params: Record<string, unknown> = {}) =>
    ipcRenderer.invoke("acp:request", method, params) as Promise<unknown>,
  acpPermissionResponse: (requestId: unknown, optionId: string | null) =>
    ipcRenderer.invoke("acp:permission", requestId, optionId) as Promise<void>,

  openWebUi: (hostId: string, agentId: string) =>
    ipcRenderer.invoke("webui:open", hostId, agentId) as Promise<void>,
  pickFiles: () => ipcRenderer.invoke("files:pick") as Promise<AttachedFile[]>,
  copyText: (text: string) => ipcRenderer.invoke("copy:text", text) as Promise<void>,
  openExternal: (url: string) => ipcRenderer.invoke("app:openExternal", url) as Promise<void>,
  onEvent: callback => {
    const listener = (_event: Electron.IpcRendererEvent, event: ClientEvent) => callback(event);
    ipcRenderer.on("client:event", listener);
    return () => ipcRenderer.removeListener("client:event", listener);
  },

  listHostPorts: (hostId: string) =>
    ipcRenderer.invoke("hosts:portsList", hostId) as Promise<import("./shared.ts").HostPortsResult>,
  openHostPort: (hostId: string, port: number) =>
    ipcRenderer.invoke("hosts:portOpen", hostId, port) as Promise<Record<string, unknown>>,
  closeHostPort: (hostId: string, port: number) =>
    ipcRenderer.invoke("hosts:portClose", hostId, port) as Promise<Record<string, unknown>>,

  listWorktrees: (hostId: string, cwd: string) =>
    ipcRenderer.invoke("hosts:worktreeList", hostId, cwd) as Promise<{ worktrees: import("./shared.ts").WorktreeInfo[] }>,
  createWorktree: (hostId: string, input: { cwd: string; name: string; baseBranch?: string }) =>
    ipcRenderer.invoke("hosts:worktreeCreate", hostId, input) as Promise<Record<string, unknown>>,

  listCheckpoints: (hostId: string, cwd: string, sessionId: string) =>
    ipcRenderer.invoke("hosts:checkpointList", hostId, cwd, sessionId) as Promise<{ checkpoints: import("./shared.ts").CheckpointInfo[] }>,
  createCheckpoint: (hostId: string, input: { cwd: string; sessionId: string; label?: string }) =>
    ipcRenderer.invoke("hosts:checkpointCreate", hostId, input) as Promise<import("./shared.ts").CheckpointInfo>,
  diffCheckpoint: (hostId: string, input: { cwd: string; fromOid: string; toOid?: string }) =>
    ipcRenderer.invoke("hosts:checkpointDiff", hostId, input) as Promise<import("./shared.ts").CheckpointDiffResult>,
  rollbackCheckpoint: (hostId: string, input: { cwd: string; sessionId: string; targetOid: string }) =>
    ipcRenderer.invoke("hosts:checkpointRollback", hostId, input) as Promise<Record<string, unknown>>,

  gitCommit: (hostId: string, input: { cwd: string; message: string; addAll?: boolean }) =>
    ipcRenderer.invoke("hosts:gitCommit", hostId, input) as Promise<Record<string, unknown>>,
  gitPush: (hostId: string, input: { cwd: string; remote?: string; branch?: string; setUpstream?: boolean }) =>
    ipcRenderer.invoke("hosts:gitPush", hostId, input) as Promise<Record<string, unknown>>,
  createPullRequest: (hostId: string, input: { cwd: string; title: string; body?: string; base?: string; draft?: boolean }) =>
    ipcRenderer.invoke("hosts:prCreate", hostId, input) as Promise<Record<string, unknown>>,
  getPrStatus: (hostId: string, input: { cwd: string; pr?: string }) =>
    ipcRenderer.invoke("hosts:prStatus", hostId, input) as Promise<import("./shared.ts").PrEvaluationInfo>,
  listPrWatches: (hostId: string) =>
    ipcRenderer.invoke("hosts:prWatchList", hostId) as Promise<{ watches: import("./shared.ts").PrWatchInfo[] }>,
  startPrWatch: (hostId: string, input: { cwd: string; agentId: string; pr?: string; intervalSecs?: number }) =>
    ipcRenderer.invoke("hosts:prWatchStart", hostId, input) as Promise<Record<string, unknown>>,
  stopPrWatch: (hostId: string, watchId: string) =>
    ipcRenderer.invoke("hosts:prWatchStop", hostId, watchId) as Promise<Record<string, unknown>>,

  handoffChat: (hostId: string, input) =>
    ipcRenderer.invoke("hosts:chatHandoff", hostId, input) as Promise<import("./shared.ts").HandoffPacket>,

  listGuestLinks: () =>
    ipcRenderer.invoke("guest:list") as Promise<{ links: import("./shared.ts").GuestLinkInfo[] }>,
  createGuestLink: input =>
    ipcRenderer.invoke("guest:create", input) as Promise<import("./shared.ts").GuestLinkInfo>,
  revokeGuestLink: (linkId: string) =>
    ipcRenderer.invoke("guest:revoke", linkId) as Promise<Record<string, unknown>>,
  listGuestRequests: (linkId: string) =>
    ipcRenderer.invoke("guest:requests", linkId) as Promise<{ linkId: string; requests: import("./shared.ts").GuestPendingRequest[] }>,
  approveGuestRequest: (linkId: string, reqId: string) =>
    ipcRenderer.invoke("guest:approve", linkId, reqId) as Promise<Record<string, unknown>>,
  dismissGuestRequest: (linkId: string, reqId: string) =>
    ipcRenderer.invoke("guest:dismiss", linkId, reqId) as Promise<Record<string, unknown>>,
};

contextBridge.exposeInMainWorld("agentdeck", bridge);
