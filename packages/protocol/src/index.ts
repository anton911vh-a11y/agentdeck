/**
 * AgentDeck shared wire contract v1.
 * See docs/PROTOCOL.md for the authoritative description.
 */
import { randomBytes } from "node:crypto";

export const CONTRACT_VERSION = 1 as const;
export const ACP_PROTOCOL_VERSION = 1 as const;

export const SESSION_COOKIE = "ad_sess";
export const HOST_ID_HEADER = "x-agentdeck-host-id";
export const VERSION_HEADER = "x-agentdeck-version";
export const UI_COOKIE_PREFIX = "ad_ui_";

export type IsoDate = string;

/* ------------------------------------------------------------------ */
/* REST DTOs                                                           */
/* ------------------------------------------------------------------ */

export type UserRole = "admin" | "user";

export interface User {
  id: string;
  email: string;
  displayName: string;
  role?: UserRole;
  createdAt: IsoDate;
}

export interface AdminUserSummary extends User {
  role: UserRole;
  hostCount: number;
}

export interface AuthResponse {
  user: User;
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
}

export interface ApiErrorBody {
  error: { code: string; message: string; details?: unknown };
}

export type AgentKind = "acp" | "exec";
export type AgentStatus = "running" | "stopped" | "starting" | "error";

export interface AgentCapabilities {
  acp: boolean;
  webUi: boolean;
  remoteControl?: boolean;
  /** Agent exposes the unified chat API (x/chats/* over the ACP channel). */
  chat?: boolean;
  /** Agent can run one-shot exec tasks. */
  exec?: boolean;
}

export interface AgentInfo {
  id: string;
  name: string;
  kind: AgentKind;
  status: AgentStatus;
  builtin: boolean;
  version?: string;
  lastError?: string | null;
  capabilities: AgentCapabilities;
  cwd?: string;
  allowedWorkspaces?: string[];
  command?: string;
  args?: string[];
}

/** Agent description used during pairing (before the host is known). */
export type AgentInfoLite = Pick<AgentInfo, "id" | "name" | "kind" | "version" | "capabilities">;

export interface AgentConfig {
  name: string;
  kind: AgentKind;
  command: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
}

export interface HostSummary {
  id: string;
  name: string;
  platform: string;
  version: string;
  online: boolean;
  lastSeen?: IsoDate | null;
  pairedAt: IsoDate;
  agents: AgentInfo[];
}

export interface HostInfo {
  name: string;
  platform: string;
  version: string;
  agents: AgentInfo[];
  allowedWorkspaces: string[];
}

export interface PairingCode {
  code: string;
  expiresAt: IsoDate;
  hostCommandHint: string;
}

export interface PairingClaimRequest {
  code: string;
  host: {
    name: string;
    platform: string;
    version: string;
    agents: AgentInfoLite[];
  };
}

export interface PairingClaimResponse {
  hostId: string;
  hostToken: string;
  publicUrl: string;
  owner: { id: string; displayName: string };
}

/* ------------------------------------------------------------------ */
/* Unified chat API (custom x/chats/* JSON-RPC methods over the ACP WS)   */
/* ------------------------------------------------------------------ */

export type ChatSource = "dsh" | "antigravity" | "codex" | "claude" | "opencode" | "multitool" | "custom";
export type PermissionMode = "plan" | "ask_all" | "ask_major" | "project" | "full";

export interface ChatToolCall {
  id: string;
  name: string;
  /** Human-readable title shown in the UI. */
  title?: string;
  /** running | completed | failed | cancelled */
  status?: string;
  /** Short input summary (command, file, query). */
  input?: string;
  /** Tool output, truncated by the host. */
  output?: string;
}

export interface ChatImageAttachment {
  /** Base64-encoded image bytes (without data: prefix). */
  data: string;
  mimeType: string;
  name?: string;
}

export interface ChatMessage {
  id: string;
  role: "user" | "assistant" | "system" | "tool";
  /** Main visible text. */
  text: string;
  /** Reasoning / thinking text, rendered collapsed. */
  thinking?: string;
  tools?: ChatToolCall[];
  images?: ChatImageAttachment[];
  at?: IsoDate;
}

export interface ChatSummary {
  id: string;
  title: string;
  preview?: string;
  cwd: string;
  updatedAt?: IsoDate;
  source: ChatSource;
  agentId: string;
  model?: string;
  /** Display name of the project/workspace this chat belongs to (Harness sidebar style). */
  project?: string;
  /** Absolute project/workspace path. */
  projectPath?: string;
  /** True for a main user chat (never a subagent/background chat). */
  main?: boolean;
  /** Stable project ordering hint (e.g. workspace recency). */
  order?: number;
}

export interface ChatListResult {
  chats: ChatSummary[];
}

export interface UsageLimitWindow {
  id?: string;
  group?: string;
  label: string;
  usedPercent: number;
  windowMinutes?: number;
  resetsAt?: IsoDate;
}

export interface QuotaAutoContinueInfo {
  enabled: boolean;
  scheduledAt?: IsoDate;
  sessionId?: string;
  attempts?: number;
  status?: "scheduled" | "resuming";
  reason?: string;
}

export interface AgentQuotaInfo {
  exhausted: boolean;
  warning?: boolean;
  warningMessage?: string;
  planType?: string;
  summary?: string;
  resetsAt?: IsoDate;
  windows: UsageLimitWindow[];
  creditsBalance?: string;
  autoContinue?: QuotaAutoContinueInfo;
}

export interface ChatOpenResult {
  sessionId: string;
  title?: string;
  cwd: string;
  messages: ChatMessage[];
  /** ACP/MCP-style config options (model, reasoning effort, mode...). */
  configOptions?: unknown[];
  models?: unknown;
  quota?: AgentQuotaInfo;
  /** True when only the newest part of a long history was returned. */
  truncated?: boolean;
  /** History is viewable but the session cannot accept prompts (e.g. opened in DSH desktop). */
  readOnly?: boolean;
  /** True when the desktop lock can be released remotely so the original chat can continue. */
  canTakeover?: boolean;
  /** True when a locked chat can be forked into a writable copy via x/chats/fork. */
  canFork?: boolean;
  /** True when full auto-approve is active for this session. */
  autoApprove?: boolean;
  /** Active permission policy for this session. */
  permissionMode?: PermissionMode;
  /** Human-readable explanation for readOnly mode. */
  notice?: string;
  /** Set when the chat is a fork created because the original was locked on the desktop. */
  forkedFrom?: string;
  /** Optional selected text quote carried into a newly branched chat. */
  seedQuote?: string;
}

export interface ChatBranchRequest {
  chatId: string;
  quote?: string;
  messageText?: string;
  messageRole?: string;
}

export interface WorkspaceBrowseEntry {
  name: string;
  path: string;
  isDir: boolean;
}

export interface WorkspaceBrowseResult {
  path: string;
  parent?: string | null;
  entries: WorkspaceBrowseEntry[];
  roots: string[];
  drives?: string[];
}

export interface GitSummaryResult {
  branch: string;
  status: string;
  diffStat: string;
  diff: string;
  truncated: boolean;
  clean: boolean;
}

export interface HostLogsResult {
  lines: string[];
  path: string;
}

export interface SubagentModelRef {
  provider: string;
  model: string;
  label?: string;
}

export interface SubagentSettings {
  enabled: boolean;
  allowedModels: SubagentModelRef[];
  availableModels?: SubagentModelRef[];
}

export interface ChatNewRequest {
  cwd: string;
  model?: string;
}

export interface ChatNewResult {
  sessionId: string;
  cwd: string;
  configOptions?: unknown[];
  models?: unknown;
  quota?: AgentQuotaInfo;
  permissionMode?: PermissionMode;
  autoApprove?: boolean;
}

export interface UiBootstrapResponse {
  enterPath: string;
  expiresAt: IsoDate;
}

export interface TaskInfo {
  id: string;
  hostId: string;
  agentId: string;
  status: "running" | "done" | "error" | "cancelled";
  exitCode?: number | null;
  startedAt: IsoDate;
  finishedAt?: IsoDate | null;
  bytes?: number;
}

/* ------------------------------------------------------------------ */
/* Rooms (collaborative shared space)                                  */
/* ------------------------------------------------------------------ */

export type RoomRole = "owner" | "admin" | "member";
export type RoomTeamMode = "manual" | "auto";

export interface RoomMember {
  userId: string;
  displayName: string;
  email: string;
  role: RoomRole;
  joinedAt: IsoDate;
}

export interface RoomInvitation {
  userId: string;
  issuedBy: string;
  createdAt: IsoDate;
  expiresAt: IsoDate;
  used: boolean;
}

/** Incoming room invitation shown to the invited user. */
export interface RoomInvitationView {
  roomId: string;
  roomName: string;
  projectPath: string;
  ownerId: string;
  invitedBy: string;
  invitedByName?: string;
  createdAt: IsoDate;
  expiresAt: IsoDate;
}

export type RoomTeamActorKind = "user" | "host" | "agent";

/** A team participant: a room user, one of their computers, or a single harness on such a computer. */
export interface RoomTeamActor {
  /** Canonical id: `user:<userId>`, `host:<hostId>` or `agent:<hostId>:<agentId>`. */
  id: string;
  kind: RoomTeamActorKind;
  /** Human-readable label filled by the relay (user name, computer name, harness @ computer). */
  label?: string;
  /** Owner of the actor. For users it is the user themself; room membership is required. */
  userId?: string;
  /** Computer id for host/agent actors. */
  hostId?: string;
  /** Harness (host agent) id for agent actors. */
  agentId?: string;
  /** Model picked from the harness catalog. */
  model?: string;
  role?: "leader" | "member" | "expert";
  skills?: string[];
}

/** Known models per harness id. Used to offer model choices for team actors. */
export const HARNESS_MODEL_CATALOG: Record<string, { defaultModel?: string; models: string[] }> = {
  dsh: { defaultModel: "deepseek-v4.1-flash", models: ["deepseek-v4.1-flash", "deepseek-v4-pro", "deepseek-v4.1", "deepseek-flash"] },
  antigravity: { defaultModel: "claude-sonnet-4.6", models: ["claude-sonnet-4.6", "gpt-6.2-sol", "gpt-6.2-astra", "GLM-5.3-Flash"] },
  opencode: { defaultModel: "GLM-4.6", models: ["GLM-4.6", "GLM-5.3-Flash", "deepseek-v4.1-flash", "claude-sonnet-4.6"] },
  zcode: { defaultModel: "GLM-5.3-Flash", models: ["GLM-5.4", "GLM-5.3", "GLM-5.3-Flash", "GLM-5.1", "GLM-5", "GLM-4.7", "GLM-4.6"] },
  codex: { defaultModel: "gpt-6.2-sol", models: ["gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.1-terra"] },
  claude: { defaultModel: "claude-sonnet-4.6", models: ["claude-sonnet-4.6"] },
  gemini: { defaultModel: "gemini-2.5-pro", models: ["gemini-2.5-pro", "gemini-2.5-flash"] },
  multitool: { defaultModel: "GigaChat-4-Reasoning", models: ["GigaChat-4-Reasoning", "GigaChat 4", "GLM-5.3-Flash", "deepseek-v4.1-flash"] },
};

export function harnessModelCatalog(agentId: string): { defaultModel?: string; models: string[] } {
  const entry = HARNESS_MODEL_CATALOG[agentId];
  if (entry) return { ...entry, models: [...entry.models] };
  return { models: [] };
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

/** Everything a room member may add to the room team: members, their computers and harnesses. */
export interface RoomTeamCatalog {
  roomId: string;
  users: RoomTeamCatalogUser[];
}

export interface RoomTeam {
  mode: RoomTeamMode;
  leader?: string;
  /** Selected team actors: users, their computers and individual harnesses with models. */
  members?: RoomTeamActor[];
  subordinates?: Array<string | { harness: string; ids?: string[] }>;
  experts?: Record<string, string>;
  autoFallback?: boolean;
}

export interface Room {
  id: string;
  name: string;
  projectPath: string;
  ownerId: string;
  hostId: string;
  members: RoomMember[];
  invitations: RoomInvitation[];
  /** Explicit consent of a computer owner to use their host in this room (hostId -> timestamp). */
  hostConsents?: Record<string, IsoDate>;
  team: RoomTeam;
  createdAt: IsoDate;
}

export interface RoomTeamView extends RoomTeam {}

/** Room task stored in `<room>/tasks/queue.jsonl` and `<taskId>.json` on the room host. */
export interface RoomTask {
  id: string;
  title: string;
  prompt?: string;
  scope?: string;
  status?: "open" | "in_progress" | "done" | "error" | "cancelled" | string;
  createdAt?: number;
  assignee?: string | null;
  assigneeName?: string | null;
  model?: string | null;
  parentId?: string | null;
  createdBy?: string;
  createdByName?: string;
  attempts?: number;
  maxAttempts?: number;
  dependsOn?: string[];
  startedAt?: number;
  finishedAt?: number | null;
  outcome?: string | null;
  artifact?: string | null;
  summary?: string | null;
  relayTaskId?: string | null;
  [key: string]: unknown;
}

export interface RoomTaskView {
  id: string;
  title: string;
  prompt?: string;
  status: "open" | "in_progress" | "done" | "error" | "cancelled";
  assignee?: string | null;
  assigneeName?: string | null;
  model?: string | null;
  parentId?: string | null;
  attempts?: number;
  maxAttempts?: number;
  outcome?: string | null;
  summary?: string | null;
  artifact?: string | null;
  createdBy?: string;
  createdByName?: string;
  createdAt?: number;
  startedAt?: number;
  finishedAt?: number | null;
  relayTaskId?: string | null;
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

export interface RoomStreamEvent {
  type: string;
  roomId: string;
  at: IsoDate;
  detail?: Record<string, unknown>;
}

/** Subtask created by the leader engine for a room task. */
export interface RoomLeaderSubtask {
  taskId?: string;
  title: string;
  assignee: string;
  hostId?: string;
  agentId?: string;
  model?: string;
}

/** Result of `POST /v1/rooms/{roomId}/tasks/{taskId}/dispatch` or the `leader` field of task creation. */
export interface RoomLeaderStartResult {
  started: boolean;
  reason?: string;
  parentTaskId: string;
  subtasks?: RoomLeaderSubtask[];
}

export interface TranscriptEntry {
  seq: number;
  at: IsoDate;
  kind: "update" | "permission" | "user" | "assistant";
  payload: unknown;
}

/* ------------------------------------------------------------------ */
/* Tunnel frames (Relay <-> Host)                                      */
/* ------------------------------------------------------------------ */

export interface FrameBase {
  type: string;
  id?: string;
}

export interface HelloFrame extends FrameBase {
  type: "hello";
  hostId: string;
  version: string;
  host: HostInfo;
}
export interface HelloOkFrame extends FrameBase {
  type: "hello-ok";
  publicUrl: string;
  relayHost: string;
  uiMountBase: string;
  serverTime: IsoDate;
}
export interface PingFrame extends FrameBase { type: "ping"; t: number }
export interface PongFrame extends FrameBase { type: "pong"; t: number }

export interface HttpOpenFrame extends FrameBase {
  type: "http.open";
  streamId: string;
  method: string;
  path: string;
  headers: Record<string, string>;
  hasBody: boolean;
}
export interface HttpDataFrame extends FrameBase {
  type: "http.data";
  streamId: string;
  data: string; // base64
}
export interface HttpEndFrame extends FrameBase { type: "http.end"; streamId: string }
export interface HttpAbortFrame extends FrameBase { type: "http.abort"; streamId: string; reason?: string }
export interface HttpResponseFrame extends FrameBase {
  type: "http.response";
  streamId: string;
  status: number;
  headers: Record<string, string | string[]>;
  hasBody: boolean;
}
export interface HttpErrorFrame extends FrameBase {
  type: "http.error";
  streamId: string;
  code: string;
  message: string;
}

export interface WsOpenFrame extends FrameBase {
  type: "ws.open";
  streamId: string;
  path: string;
  headers: Record<string, string>;
}
export interface WsFrame extends FrameBase {
  type: "ws.frame";
  streamId: string;
  opcode: "text" | "binary";
  data: string; // base64
}
export interface WsCloseFrame extends FrameBase {
  type: "ws.close";
  streamId: string;
  code?: number;
  reason?: string;
}

export interface CmdFrame extends FrameBase {
  type: "cmd";
  id: string;
  cmd: string;
  payload?: unknown;
}
export interface CmdResultFrame extends FrameBase {
  type: "cmd.result";
  id: string;
  ok: boolean;
  payload?: unknown;
  error?: { code: string; message: string; details?: unknown };
}

export interface AcpOpenFrame extends FrameBase { type: "acp.open"; channelId: string; agentId: string }
export interface AcpReadyFrame extends FrameBase { type: "acp.ready"; channelId: string }
export interface AcpErrorFrame extends FrameBase {
  type: "acp.error";
  channelId: string;
  error: { code: string; message: string };
}
export interface AcpFrameFrame extends FrameBase { type: "acp.frame"; channelId: string; data: string }
export interface AcpCloseFrame extends FrameBase { type: "acp.close"; channelId: string }

export interface EventFrame extends FrameBase {
  type: "event";
  topic: string;
  payload: unknown;
}

export type TunnelFrame =
  | HelloFrame | HelloOkFrame | PingFrame | PongFrame
  | HttpOpenFrame | HttpDataFrame | HttpEndFrame | HttpAbortFrame | HttpResponseFrame | HttpErrorFrame
  | WsOpenFrame | WsFrame | WsCloseFrame
  | CmdFrame | CmdResultFrame
  | AcpOpenFrame | AcpReadyFrame | AcpErrorFrame | AcpFrameFrame | AcpCloseFrame
  | EventFrame;

/* ------------------------------------------------------------------ */
/* ACP JSON-RPC (subset)                                               */
/* ------------------------------------------------------------------ */

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id: number | string;
  method: string;
  params?: unknown;
}
export interface JsonRpcNotification {
  jsonrpc: "2.0";
  method: string;
  params?: unknown;
  /** Notifications never carry an id; declared optional so generic JSON-RPC values type-check. */
  id?: undefined;
}
export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}
export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: number | string;
  result?: unknown;
  error?: JsonRpcErrorObject;
}
export type JsonRpcMessage = JsonRpcRequest | JsonRpcNotification | JsonRpcResponse;

export interface AcpInitializeResult {
  protocolVersion: number;
  agentInfo?: { name: string; version: string };
  agentCapabilities?: Record<string, unknown>;
  authMethods?: Array<{ id: string; name: string; description?: string }>;
}

export interface AcpContentBlock {
  type: "text" | "image" | "audio" | "resource_link" | "resource";
  text?: string;
  data?: string;
  mimeType?: string;
  uri?: string;
  name?: string;
  resource?: {
    uri: string;
    mimeType?: string;
    text?: string;
    blob?: string;
    name?: string;
  };
}

export interface AcpSessionUpdate {
  sessionId: string;
  update: {
    sessionUpdate: string;
    [key: string]: unknown;
  };
}

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

export function nowIso(): IsoDate {
  return new Date().toISOString();
}

export function randomId(prefix: string, bytes = 12): string {
  return prefix + "_" + randomBytes(bytes).toString("base64url");
}

export function uiMountFor(hostId: string): string {
  return "/ui/" + hostId + "/";
}

export function isTunnelFrame(value: unknown): value is TunnelFrame {
  return typeof value === "object" && value !== null && typeof (value as { type?: unknown }).type === "string";
}

export function parseJsonRpcLine(line: string): JsonRpcMessage | undefined {
  try {
    const value = JSON.parse(line) as JsonRpcMessage;
    if (value && (value as { jsonrpc?: string }).jsonrpc === "2.0") return value;
  } catch {
    // ignore malformed
  }
  return undefined;
}

export function jsonRpcResult(id: number | string, result: unknown): JsonRpcResponse {
  return { jsonrpc: "2.0", id, result };
}

export function jsonRpcError(id: number | string, code: number, message: string, data?: unknown): JsonRpcResponse {
  return { jsonrpc: "2.0", id, error: { code, message, data } };
}

export function isRequest(msg: JsonRpcMessage): msg is JsonRpcRequest {
  return typeof (msg as JsonRpcRequest).method === "string" && (msg as JsonRpcRequest).id !== undefined;
}

export function isNotification(msg: JsonRpcMessage): msg is JsonRpcNotification {
  return typeof (msg as JsonRpcNotification).method === "string" && (msg as JsonRpcNotification).id === undefined;
}