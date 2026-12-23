import type {
  AdminUserSummary,
  AgentCapabilities as ProtocolAgentCapabilities,
  AgentConfig,
  AgentInfo as ProtocolAgentInfo,
  AgentQuotaInfo,
  ChatImageAttachment,
  ChatMessage as ProtocolChatMessage,
  ChatOpenResult as ProtocolChatOpenResult,
  ChatSummary as ProtocolChatSummary,
  ChatToolCall,
  HostLogsResult,
  HostSummary as ProtocolHostSummary,
  QuotaAutoContinueInfo,
  Room as ProtocolRoom,
  RoomEvent,
  RoomInvitationView,
  RoomKnowledgeDocument,
  RoomKnowledgeEntry,
  RoomMember,
  RoomMessage,
  RoomRole,
  RoomTeam,
  RoomTeamActor,
  RoomTeamActorKind,
  RoomTeamCatalog,
  RoomTeamCatalogAgent,
  RoomTeamCatalogHost,
  RoomTeamCatalogUser,
  RoomTeamMode,
  TaskInfo as ProtocolTaskInfo,
  UsageLimitWindow,
  User as ProtocolUser,
  WorkspaceBrowseEntry,
  WorkspaceBrowseResult as ProtocolWorkspaceBrowseResult,
} from "@agentdeck/protocol";

export type {
  AdminUserSummary,
  AgentConfig as AgentDraft,
  ChatImageAttachment as ChatImage,
  ChatToolCall,
  HostLogsResult as HostLogs,
  RoomEvent,
  RoomInvitationView,
  RoomKnowledgeDocument,
  RoomKnowledgeEntry,
  RoomMember,
  RoomMessage,
  RoomRole,
  RoomTeam,
  RoomTeamActor,
  RoomTeamActorKind,
  RoomTeamCatalog,
  RoomTeamCatalogAgent,
  RoomTeamCatalogHost,
  RoomTeamCatalogUser,
  RoomTeamMode,
  UsageLimitWindow as QuotaWindow,
  WorkspaceBrowseEntry,
};

export interface User extends Omit<ProtocolUser, "createdAt"> {
  createdAt?: string;
}

export interface ProfileSummary {
  id?: string;
  origin: string;
  email: string;
  displayName: string;
  authenticated: boolean;
  user?: User;
  lastUsedAt?: string;
}

export interface AuthState {
  activeId?: string;
  authenticated: boolean;
  origin: string;
  user: User | null;
  profiles: ProfileSummary[];
  error?: string | null;
}

export interface HealthInfo {
  ok: boolean;
  name: string;
  version: string;
  appVersion: string;
  time?: string;
}

export interface BootstrapData {
  appVersion: string;
  platform: string;
  auth: AuthState;
}

export type AgentCapabilities = Partial<ProtocolAgentCapabilities>;

export interface AgentInfo extends Omit<ProtocolAgentInfo, "kind" | "status" | "builtin" | "capabilities"> {
  kind: "acp" | "exec" | string;
  status: "running" | "stopped" | "starting" | "error" | string;
  builtin?: boolean;
  capabilities?: AgentCapabilities;
}

export interface HostSummary extends Omit<ProtocolHostSummary, "agents"> {
  agents: AgentInfo[];
}

export interface PairingInfo {
  code: string;
  expiresAt: string;
  hostCommandHint?: string;
  origin: string;
}

export interface WorkspaceBrowseResult extends Omit<ProtocolWorkspaceBrowseResult, "parent"> {
  parent: string | null;
}

export interface TaskInfo extends Omit<ProtocolTaskInfo, "status"> {
  status: "running" | "done" | "error" | "cancelled" | string;
}

export interface Room extends Omit<ProtocolRoom, "invitations"> {
  invitations?: unknown[];
}

export interface ChatMessage extends Omit<ProtocolChatMessage, "role"> {
  role: "user" | "assistant" | "system" | "tool" | string;
}

export interface ChatSummary extends Omit<ProtocolChatSummary, "source"> {
  source: string;
}

export interface QuotaAutoContinue extends Omit<QuotaAutoContinueInfo, "status"> {
  status?: string;
}

export interface AgentQuota extends Omit<AgentQuotaInfo, "windows" | "autoContinue"> {
  windows?: UsageLimitWindow[];
  autoContinue?: QuotaAutoContinue;
}

export interface ChatOpenResult extends Omit<ProtocolChatOpenResult, "quota" | "permissionMode"> {
  quota?: AgentQuota;
  permissionMode?: string;
}

export interface AttachedFile {
  name: string;
  mime: string;
  size: number;
  base64: string;
  isImage: boolean;
}

export interface LoginInput {
  origin: string;
  email: string;
  password: string;
  displayName?: string;
  register?: boolean;
}

export type ClientEvent =
  | { type: "acp-state"; state: "connecting" | "open" | "closed" | "error"; hostId: string; agentId: string; error?: string }
  | { type: "acp-message"; message: unknown }
  | { type: "task-frame"; taskId: string; frame: unknown }
  | { type: "task-stream"; taskId: string; state: "open" | "closed" | "error"; error?: string }
  | { type: "room-event"; roomId: string; event: Record<string, unknown> }
  | { type: "session-expired" };

export interface ListeningPort {
  port: number;
  process: string;
  pid?: number | null;
  address: string;
  previewUrl: string;
  allowed: boolean;
}

export interface HostPortsResult {
  ports: ListeningPort[];
  allowedPorts: number[];
}

export interface WorktreeInfo {
  path: string;
  branch?: string;
  head?: string;
}

export interface CheckpointInfo {
  sessionId?: string;
  seq: number;
  oid: string;
  treeOid?: string;
  refName: string;
  label: string;
  createdAt?: number;
}

export interface CheckpointDiffResult {
  fromOid: string;
  toOid?: string | null;
  stat: string;
  diff: string;
  truncated?: boolean;
}

export interface PrEvaluationInfo {
  number: number;
  title: string;
  url: string;
  state: string;
  mergeState: string;
  reviewDecision: string;
  failingChecks: string[];
  pendingChecks: string[];
  passingChecks: number;
  terminal: boolean;
  wakeReason?: string | null;
}

export interface PrWatchInfo {
  id: string;
  cwd: string;
  agentId: string;
  pr?: string | null;
  active: boolean;
  wakesCount: number;
  consecutiveFailures: number;
  lastError?: string | null;
  lastEval?: PrEvaluationInfo | null;
}

export interface HandoffPacket {
  fromAgent: string;
  toAgent: string;
  handoffPrompt: string;
  includedTurns: number;
  omittedTurns: number;
  estimatedTokens: number;
  tokenCap: number;
  taskId?: string;
}

export interface GuestLinkInfo {
  id: string;
  token?: string;
  url?: string;
  label: string;
  roomId?: string | null;
  threadId?: string | null;
  createdAtMs?: number;
  expiresAtMs: number;
  active?: boolean;
  revoked?: boolean;
  pendingCount?: number;
}

export interface GuestPendingRequest {
  id: string;
  authorName: string;
  text: string;
  createdAtMs: number;
}

export interface DesktopBridge {
  bootstrap(): Promise<BootstrapData>;
  serverHealth(origin: string): Promise<HealthInfo>;
  login(input: LoginInput): Promise<AuthState>;
  logout(): Promise<AuthState>;
  switchProfile(origin: string): Promise<AuthState>;
  removeProfile(origin: string): Promise<AuthState>;

  listHosts(): Promise<HostSummary[]>;
  listAdminUsers(): Promise<AdminUserSummary[]>;
  createPairingCode(): Promise<PairingInfo>;
  renameHost(hostId: string, name: string): Promise<void>;
  deleteHost(hostId: string): Promise<void>;
  getWorkspaces(hostId: string): Promise<string[]>;
  updateWorkspaces(hostId: string, allowedWorkspaces: string[]): Promise<string[]>;
  browseWorkspaces(hostId: string, path?: string): Promise<WorkspaceBrowseResult>;
  getHostLogs(hostId: string, lines?: number): Promise<HostLogsResult>;
  rescanAgents(hostId: string): Promise<AgentInfo[]>;
  agentControl(hostId: string, agentId: string, action: "start" | "stop"): Promise<unknown>;
  addAgent(hostId: string, draft: AgentConfig): Promise<AgentInfo>;
  updateAgent(hostId: string, agentId: string, patch: Partial<AgentConfig> & { enabled?: boolean }): Promise<AgentInfo>;
  removeAgent(hostId: string, agentId: string): Promise<void>;

  createTask(hostId: string, agentId: string, prompt: string, cwd?: string): Promise<TaskInfo>;
  getTask(taskId: string): Promise<TaskInfo>;
  cancelTask(taskId: string): Promise<void>;
  startTaskStream(taskId: string): Promise<void>;
  stopTaskStream(): Promise<void>;

  listRooms(): Promise<Room[]>;
  listRoomInvitations(): Promise<RoomInvitationView[]>;
  declineRoomInvitation(roomId: string): Promise<void>;
  enableRoomHost(roomId: string, hostId: string): Promise<Room>;
  disableRoomHost(roomId: string, hostId: string): Promise<Room>;
  createRoom(room: { name: string; projectPath: string; hostIds?: string[] }): Promise<Room>;
  getRoom(roomId: string): Promise<Room>;
  renameRoom(roomId: string, name: string): Promise<Room>;
  updateRoom(roomId: string, patch: { name?: string; projectPath?: string }): Promise<Room>;
  deleteRoom(roomId: string): Promise<void>;
  inviteRoomMember(roomId: string, userId: string): Promise<void>;
  setRoomMemberRole(roomId: string, userId: string, role: "admin" | "member"): Promise<Room>;
  joinRoom(roomId: string): Promise<Room>;
  leaveRoom(roomId: string): Promise<void>;
  removeRoomMember(roomId: string, userId: string): Promise<void>;
  getRoomTeam(roomId: string): Promise<RoomTeam>;
  setRoomTeam(roomId: string, team: RoomTeam): Promise<RoomTeam>;
  getRoomCatalog(roomId: string): Promise<RoomTeamCatalog>;
  roomCommand(roomId: string, cmd: string, payload?: Record<string, unknown>): Promise<unknown>;
  readRoomKnowledge(roomId: string, filename: string): Promise<RoomKnowledgeDocument>;
  publishRoomKnowledge(roomId: string, input: { title?: string; filename?: string; content: string }): Promise<unknown>;
  deleteRoomKnowledge(roomId: string, filename: string): Promise<void>;
  listRoomMessages(roomId: string, limit?: number): Promise<RoomMessage[]>;
  postRoomMessage(roomId: string, input: { text: string; triggerLeader?: boolean; taskId?: string }): Promise<Record<string, unknown>>;
  listRoomEvents(roomId: string, limit?: number): Promise<RoomEvent[]>;
  connectRoomStream(roomId: string): Promise<void>;
  disconnectRoomStream(): Promise<void>;

  acpConnect(hostId: string, agentId: string): Promise<void>;
  acpDisconnect(): Promise<void>;
  acpRequest(method: string, params?: Record<string, unknown>): Promise<unknown>;
  acpPermissionResponse(requestId: unknown, optionId: string | null): Promise<void>;

  openWebUi(hostId: string, agentId: string): Promise<void>;
  pickFiles(): Promise<AttachedFile[]>;
  copyText(text: string): Promise<void>;
  openExternal(url: string): Promise<void>;
  onEvent(callback: (event: ClientEvent) => void): () => void;

  listHostPorts(hostId: string): Promise<HostPortsResult>;
  openHostPort(hostId: string, port: number): Promise<Record<string, unknown>>;
  closeHostPort(hostId: string, port: number): Promise<Record<string, unknown>>;

  listWorktrees(hostId: string, cwd: string): Promise<{ worktrees: WorktreeInfo[] }>;
  createWorktree(hostId: string, input: { cwd: string; name: string; baseBranch?: string }): Promise<Record<string, unknown>>;

  listCheckpoints(hostId: string, cwd: string, sessionId: string): Promise<{ checkpoints: CheckpointInfo[] }>;
  createCheckpoint(hostId: string, input: { cwd: string; sessionId: string; label?: string }): Promise<CheckpointInfo>;
  diffCheckpoint(hostId: string, input: { cwd: string; fromOid: string; toOid?: string }): Promise<CheckpointDiffResult>;
  rollbackCheckpoint(hostId: string, input: { cwd: string; sessionId: string; targetOid: string }): Promise<Record<string, unknown>>;

  gitCommit(hostId: string, input: { cwd: string; message: string; addAll?: boolean }): Promise<Record<string, unknown>>;
  gitPush(hostId: string, input: { cwd: string; remote?: string; branch?: string; setUpstream?: boolean }): Promise<Record<string, unknown>>;
  createPullRequest(hostId: string, input: { cwd: string; title: string; body?: string; base?: string; draft?: boolean }): Promise<Record<string, unknown>>;
  getPrStatus(hostId: string, input: { cwd: string; pr?: string }): Promise<PrEvaluationInfo>;
  listPrWatches(hostId: string): Promise<{ watches: PrWatchInfo[] }>;
  startPrWatch(hostId: string, input: { cwd: string; agentId: string; pr?: string; intervalSecs?: number }): Promise<Record<string, unknown>>;
  stopPrWatch(hostId: string, watchId: string): Promise<Record<string, unknown>>;

  handoffChat(hostId: string, input: {
    fromAgent: string;
    toAgent: string;
    messages: Array<Record<string, unknown>>;
    tokenCap?: number;
    note?: string;
    cwd?: string;
    run?: boolean;
  }): Promise<HandoffPacket>;

  listGuestLinks(): Promise<{ links: GuestLinkInfo[] }>;
  createGuestLink(input: { roomId?: string; threadId?: string; label?: string; ttlHours?: number }): Promise<GuestLinkInfo>;
  revokeGuestLink(linkId: string): Promise<Record<string, unknown>>;
  listGuestRequests(linkId: string): Promise<{ linkId: string; requests: GuestPendingRequest[] }>;
  approveGuestRequest(linkId: string, reqId: string): Promise<Record<string, unknown>>;
  dismissGuestRequest(linkId: string, reqId: string): Promise<Record<string, unknown>>;
}
