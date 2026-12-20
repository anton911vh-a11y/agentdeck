export interface User {
  id: string;
  email: string;
  displayName: string;
  role?: "admin" | "user";
  createdAt?: string;
}

export interface ProfileSummary {
  origin: string;
  email: string;
  displayName: string;
  authenticated: boolean;
  user?: User;
  lastUsedAt?: string;
}

export interface AuthState {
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

export interface AgentCapabilities {
  acp?: boolean;
  webUi?: boolean;
  remoteControl?: boolean;
  chat?: boolean;
  exec?: boolean;
}

export interface AgentInfo {
  id: string;
  name: string;
  kind: "acp" | "exec" | string;
  status: "running" | "stopped" | "starting" | "error" | string;
  builtin?: boolean;
  version?: string;
  lastError?: string | null;
  capabilities?: AgentCapabilities;
  cwd?: string;
  allowedWorkspaces?: string[];
  command?: string;
  args?: string[];
}

export interface HostSummary {
  id: string;
  name: string;
  platform: string;
  version: string;
  online: boolean;
  lastSeen?: string | null;
  pairedAt: string;
  agents: AgentInfo[];
}

export interface PairingInfo {
  code: string;
  expiresAt: string;
  hostCommandHint?: string;
  origin: string;
}

export interface HostLogs {
  path: string;
  lines: string[];
}

export interface WorkspaceBrowseEntry {
  name: string;
  path: string;
  isDir: boolean;
}

export interface WorkspaceBrowseResult {
  path: string;
  parent: string | null;
  entries: WorkspaceBrowseEntry[];
  roots: string[];
  drives?: string[];
}

export interface TaskInfo {
  id: string;
  hostId: string;
  agentId: string;
  status: "running" | "done" | "error" | "cancelled" | string;
  exitCode?: number | null;
  startedAt: string;
  finishedAt?: string | null;
  bytes?: number;
}

export type RoomRole = "owner" | "admin" | "member";
export type RoomTeamMode = "manual" | "auto";

export interface RoomMember {
  userId: string;
  displayName: string;
  email: string;
  role: RoomRole;
  joinedAt: string;
}

export type RoomTeamActorKind = "user" | "host" | "agent";

export interface RoomTeamActor {
  id: string;
  kind: RoomTeamActorKind;
  label?: string;
  userId?: string;
  hostId?: string;
  agentId?: string;
  model?: string;
  role?: "leader" | "member" | "expert";
  skills?: string[];
}

export interface RoomTeamCatalogAgent {
  id: string;
  name: string;
  kind: string;
  version?: string;
  models: string[];
  defaultModel?: string;
  canExecute?: boolean;
}

export interface RoomTeamCatalogHost {
  id: string;
  name: string;
  platform: string;
  version: string;
  online: boolean;
  consented?: boolean;
  ownerId: string;
  ownerName: string;
  agents: RoomTeamCatalogAgent[];
}

export interface RoomTeamCatalogUser {
  id: string;
  displayName: string;
  email: string;
  role: RoomRole;
  hosts: RoomTeamCatalogHost[];
}

export interface RoomTeamCatalog {
  roomId: string;
  users: RoomTeamCatalogUser[];
}

export interface RoomTeam {
  mode: RoomTeamMode;
  leader?: string;
  members?: RoomTeamActor[];
  subordinates?: Array<string | { harness: string; ids?: string[] }>;
  experts?: Record<string, string>;
  autoFallback?: boolean;
}

export interface RoomInvitationView {
  roomId: string;
  roomName: string;
  projectPath: string;
  ownerId: string;
  invitedBy: string;
  invitedByName?: string;
  createdAt: string;
  expiresAt: string;
}

export interface Room {
  id: string;
  name: string;
  projectPath: string;
  ownerId: string;
  hostId: string;
  members: RoomMember[];
  invitations?: unknown[];
  hostConsents?: Record<string, string>;
  team: RoomTeam;
  createdAt: string;
}

export interface RoomKnowledgeEntry {
  id: string;
  path: string;
  filename: string;
  updatedAt: number;
  source: string;
  title?: string;
  preview?: string;
  bytes?: number;
}

export interface RoomKnowledgeDocument {
  filename: string;
  path: string;
  source: string;
  updatedAt: number;
  content: string;
  bytes: number;
  title?: string;
}

export interface RoomMessage {
  id: string;
  authorId: string;
  authorName: string;
  authorRole?: string;
  kind: "user" | "agent" | "system";
  text: string;
  taskId?: string;
  createdAt: number;
}

export interface RoomEvent {
  ts: number;
  type: string;
  agent: string;
  taskId?: string;
  payload?: Record<string, unknown>;
}

export interface ChatToolCall {
  id: string;
  name: string;
  title?: string;
  status?: string;
  input?: string;
  output?: string;
}

export interface ChatImage {
  data: string;
  mimeType: string;
  name?: string;
}

export interface ChatMessage {
  id: string;
  role: "user" | "assistant" | "system" | "tool" | string;
  text: string;
  thinking?: string;
  tools?: ChatToolCall[];
  images?: ChatImage[];
  at?: string;
}

export interface ChatSummary {
  id: string;
  title: string;
  preview?: string;
  cwd: string;
  updatedAt?: string;
  source: string;
  agentId: string;
  model?: string;
  project?: string;
  projectPath?: string;
  main?: boolean;
  order?: number;
}

export interface QuotaWindow {
  id?: string;
  group?: string;
  label: string;
  usedPercent: number;
  windowMinutes?: number;
  resetsAt?: string;
}

export interface QuotaAutoContinue {
  enabled: boolean;
  scheduledAt?: string;
  status?: string;
  reason?: string;
}

export interface AgentQuota {
  exhausted: boolean;
  warning?: boolean;
  warningMessage?: string;
  planType?: string;
  summary?: string;
  resetsAt?: string;
  windows?: QuotaWindow[];
  creditsBalance?: string;
  autoContinue?: QuotaAutoContinue;
}

export interface ChatOpenResult {
  sessionId: string;
  title?: string;
  cwd: string;
  messages: ChatMessage[];
  configOptions?: unknown[];
  quota?: AgentQuota;
  truncated?: boolean;
  readOnly?: boolean;
  canTakeover?: boolean;
  canFork?: boolean;
  autoApprove?: boolean;
  permissionMode?: string;
  notice?: string;
  forkedFrom?: string;
  seedQuote?: string;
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

export interface AgentDraft {
  name: string;
  kind: "acp" | "exec";
  command: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
}

export type ClientEvent =
  | { type: "acp-state"; state: "connecting" | "open" | "closed" | "error"; hostId: string; agentId: string; error?: string }
  | { type: "acp-message"; message: unknown }
  | { type: "task-frame"; taskId: string; frame: unknown }
  | { type: "task-stream"; taskId: string; state: "open" | "closed" | "error"; error?: string }
  | { type: "room-event"; roomId: string; event: Record<string, unknown> }
  | { type: "session-expired" };

export interface DesktopBridge {
  bootstrap(): Promise<BootstrapData>;
  serverHealth(origin: string): Promise<HealthInfo>;
  login(input: LoginInput): Promise<AuthState>;
  logout(): Promise<AuthState>;
  switchProfile(origin: string): Promise<AuthState>;
  removeProfile(origin: string): Promise<AuthState>;

  listHosts(): Promise<HostSummary[]>;
  createPairingCode(): Promise<PairingInfo>;
  renameHost(hostId: string, name: string): Promise<void>;
  deleteHost(hostId: string): Promise<void>;
  getWorkspaces(hostId: string): Promise<string[]>;
  updateWorkspaces(hostId: string, allowedWorkspaces: string[]): Promise<string[]>;
  browseWorkspaces(hostId: string, path?: string): Promise<WorkspaceBrowseResult>;
  getHostLogs(hostId: string, lines?: number): Promise<HostLogs>;
  rescanAgents(hostId: string): Promise<AgentInfo[]>;
  agentControl(hostId: string, agentId: string, action: "start" | "stop"): Promise<unknown>;
  addAgent(hostId: string, draft: AgentDraft): Promise<AgentInfo>;
  updateAgent(hostId: string, agentId: string, patch: Partial<AgentDraft> & { enabled?: boolean }): Promise<AgentInfo>;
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
}
