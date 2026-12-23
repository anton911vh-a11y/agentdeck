import type {
  AdminUserSummary, AgentInfo, AgentQuota, AttachedFile, AuthState, BootstrapData, ChatImage, ChatOpenResult, ChatSummary,
  CheckpointDiffResult, CheckpointInfo, DesktopBridge, GuestLinkInfo, GuestPendingRequest, HandoffPacket, HealthInfo,
  HostLogs, HostSummary, ListeningPort, PairingInfo, PrEvaluationInfo, PrWatchInfo, Room, RoomEvent, RoomInvitationView,
  RoomMessage, RoomTeam, RoomTeamActor, RoomTeamCatalog, TaskInfo, WorkspaceBrowseResult, WorktreeInfo,
} from "../shared.ts";

declare global {
  interface Window { agentdeck: DesktopBridge }
}

import { tauriBridge } from "./tauriBridge.ts";

export const api: DesktopBridge = window.agentdeck ?? tauriBridge();

export type View = "hosts" | "chat" | "tasks" | "settings" | "rooms";
export type AcpState = "idle" | "connecting" | "open" | "closed" | "error";
export type PairingTab = "app" | "linux" | "windows" | "macoscli";

export interface ChatItem {
  role: string;
  text?: string;
  images?: ChatImage[];
  title?: string;
  status?: string;
  detail?: string;
  toolId?: string;
  /** The agent-turn group index this item belongs to; group-level collapse state. */
  _group?: number;
  _collapsed?: boolean;
  /** Per-item expansion for an individual thinking block. */
  _expanded?: boolean;
}

export interface RoomState {
  sessionId: string;
  title?: string;
  cwd: string;
  readOnly?: boolean;
  canTakeover?: boolean;
  canFork?: boolean;
  autoApprove?: boolean;
  notice?: string;
  permissionMode?: string;
}

export interface ApprovalRequest {
  id: unknown;
  params: {
    options?: Array<{ optionId: string; name?: string; kind?: string }>;
    toolCall?: { title?: string; name?: string; content?: unknown; rawInput?: unknown };
    [key: string]: unknown;
  };
}

export interface ConfigOption {
  id: string;
  name?: string;
  category?: string;
  currentValue?: string;
  options?: Array<{
    value?: string;
    name?: string;
    options?: Array<{ value: string; name: string }>;
  }>;
}

export interface TaskHistoryEntry {
  id: string;
  hostId: string;
  agentId: string;
  prompt: string;
  cwd?: string;
  status: string;
  startedAt: string;
}

export interface PairingModalState extends PairingInfo {
  tab: PairingTab;
}

export interface WorkspacesModalState {
  hostId: string;
  hostName: string;
  list: string[];
  browse: WorkspaceBrowseResult | null;
  loading: boolean;
  busy: boolean;
  error: string;
  manual: string;
}

export interface CreateRoomModalState {
  name: string;
  projectPath: string;
  hostIds: string[];
  hostId: string;
  browse: WorkspaceBrowseResult | null;
  browsing: boolean;
  browseError: string;
  busy: boolean;
  error: string;
}

export interface RoomInviteModalState {
  roomId: string;
  value: string;
  query: string;
  users: AdminUserSummary[];
  loadingUsers: boolean;
  usersError: string;
  busy: boolean;
  error: string;
}

export interface RoomTaskModalState {
  roomId: string;
  title: string;
  prompt: string;
  assignee: string;
  dispatch: boolean;
  busy: boolean;
  error: string;
}

export interface RoomRenameModalState {
  roomId: string;
  name: string;
  projectPath: string;
  busy: boolean;
  error: string;
}

export interface RoomKnowledgeModalState {
  mode: "view" | "create";
  roomId: string;
  filename: string;
  title: string;
  content: string;
  source: string;
  updatedAt: number;
  loading: boolean;
  busy: boolean;
  error: string;
}

export interface RoomTeamModalState {
  roomId: string;
  roomName: string;
  catalog: RoomTeamCatalog | null;
  loading: boolean;
  busy: boolean;
  error: string;
  mode: "manual" | "auto";
  leader: string;
  members: RoomTeamActor[];
}

export type RoomDetailTab = "chat" | "tasks" | "team" | "knowledge" | "events";

export interface RoomDetailState {
  room: Room | null;
  tab: RoomDetailTab;
  taskFilter: "all" | "open" | "in_progress" | "done" | "error" | "cancelled";
  tasks: unknown[];
  knowledge: unknown[];
  messages: RoomMessage[];
  events: RoomEvent[];
  messageDraft: string;
  triggerLeader: boolean;
  sending: boolean;
  team: RoomTeam | null;
  loading: boolean;
  busy: boolean;
  error: string;
}

export interface LogsModalState {
  hostId: string;
  hostName: string;
  data: HostLogs | null;
  loading: boolean;
  error: string;
}

export interface RenameModalState {
  hostId: string;
  name: string;
  busy: boolean;
  error: string;
}

export interface DeleteModalState {
  hostId: string;
  name: string;
  busy: boolean;
  error: string;
}

export interface DeleteAgentModalState {
  hostId: string;
  agentId: string;
  name: string;
  busy: boolean;
  error: string;
}

export interface NewChatModalState {
  hostId: string;
  agentId: string;
  cwd: string;
  options: string[];
  busy: boolean;
  error: string;
}

export interface AddAgentModalState {
  hostId: string;
  hostName: string;
  name: string;
  kind: "acp" | "exec";
  command: string;
  args: string;
  cwd: string;
  busy: boolean;
  error: string;
}

export interface LabelRenameModalState {
  targetType: "chat" | "project";
  targetId: string;
  title: string;
  busy: boolean;
  error: string;
}

export interface PortsModalState {
  hostId: string;
  hostName: string;
  ports: ListeningPort[];
  allowedPorts: number[];
  loading: boolean;
  busyPort: number | null;
  error: string;
}

export type GitModalTab = "checkpoints" | "worktrees" | "pr";

export interface GitModalState {
  hostId: string;
  hostName: string;
  cwd: string;
  sessionId: string;
  agentId: string;
  tab: GitModalTab;
  loading: boolean;
  busy: boolean;
  error: string;
  notice: string;

  checkpointLabel: string;
  checkpoints: CheckpointInfo[];
  diff: CheckpointDiffResult | null;

  worktrees: WorktreeInfo[];
  worktreeName: string;
  worktreeBase: string;

  commitMessage: string;
  prTitle: string;
  prBody: string;
  prBase: string;
  prDraft: boolean;
  prStatus: PrEvaluationInfo | null;
  prWatches: PrWatchInfo[];
  watchAgentId: string;
}

export interface HandoffModalState {
  hostId: string;
  hostName: string;
  cwd: string;
  fromAgent: string;
  toAgent: string;
  tokenCap: number;
  note: string;
  busy: boolean;
  error: string;
  packet: HandoffPacket | null;
}

export interface GuestModalState {
  roomId?: string;
  threadId?: string;
  label: string;
  ttlHours: number;
  createdUrl: string;
  links: GuestLinkInfo[];
  selectedLinkId: string;
  requests: GuestPendingRequest[];
  loading: boolean;
  busy: boolean;
  error: string;
}

export interface State {
  boot: BootstrapData | null;
  auth: AuthState | null;
  view: View;

  hosts: HostSummary[];
  hostsLoading: boolean;
  hostsError: string;

  rooms: Room[];
  roomInvitations: RoomInvitationView[];
  roomsLoading: boolean;
  roomsError: string;
  selectedRoomId: string;
  createRoomModal: CreateRoomModalState | null;
  roomInviteModal: RoomInviteModalState | null;
  roomTaskModal: RoomTaskModalState | null;
  roomRenameModal: RoomRenameModalState | null;
  roomKnowledgeModal: RoomKnowledgeModalState | null;
  roomTeamModal: RoomTeamModalState | null;
  roomDetail: RoomDetailState | null;

  chatHostId: string;
  chatAgentId: string;
  chatSearch: string;
  chats: ChatSummary[];
  chatsLoading: boolean;
  room: RoomState | null;
  roomLoading: boolean;
  items: ChatItem[];
  approvals: ApprovalRequest[];
  options: ConfigOption[];
  quota: AgentQuota | null;
  notes: string[];
  attachments: AttachedFile[];
  promptText: string;
  prompting: boolean;
  acpState: AcpState;
  acpHostId: string;
  acpAgentId: string;
  acpError: string;
  chatError: string;

  taskHostId: string;
  taskAgentId: string;
  taskCwdOptions: string[];
  task: TaskInfo | null;
  taskPrompt: string;
  taskCwd: string;
  taskLog: string;
  taskError: string;
  taskConnectionError: string;
  taskStreaming: boolean;
  taskCreating: boolean;
  taskHistory: TaskHistoryEntry[];
  taskDecoders: { stdout: TextDecoder; stderr: TextDecoder };

  authMode: "login" | "register";
  authOrigin: string;
  authEmail: string;
  authPassword: string;
  authDisplayName: string;
  authError: string;
  authBusy: boolean;
  authHealth: HealthInfo | null;
  authHealthError: string;
  authHealthBusy: boolean;

  pairingModal: PairingModalState | null;
  workspacesModal: WorkspacesModalState | null;
  logsModal: LogsModalState | null;
  renameModal: RenameModalState | null;
  deleteModal: DeleteModalState | null;
  deleteAgentModal: DeleteAgentModalState | null;
  newChatModal: NewChatModalState | null;
  addAgentModal: AddAgentModalState | null;
  labelRenameModal: LabelRenameModalState | null;
  portsModal: PortsModalState | null;
  gitModal: GitModalState | null;
  handoffModal: HandoffModalState | null;
  guestModal: GuestModalState | null;
}

export const S: State = {
  boot: null,
  auth: null,
  view: "hosts",

  hosts: [],
  hostsLoading: false,
  hostsError: "",

  rooms: [],
  roomInvitations: [],
  roomsLoading: false,
  roomsError: "",
  selectedRoomId: "",
  createRoomModal: null,
  roomInviteModal: null,
  roomTaskModal: null,
  roomRenameModal: null,
  roomKnowledgeModal: null,
  roomTeamModal: null,
  roomDetail: null,

  chatHostId: "",
  chatAgentId: "",
  chatSearch: "",
  chats: [],
  chatsLoading: false,
  room: null,
  roomLoading: false,
  items: [],
  approvals: [],
  options: [],
  quota: null,
  notes: [],
  attachments: [],
  promptText: "",
  prompting: false,
  acpState: "idle",
  acpHostId: "",
  acpAgentId: "",
  acpError: "",
  chatError: "",

  taskHostId: "",
  taskAgentId: "",
  taskCwdOptions: [],
  task: null,
  taskPrompt: "",
  taskCwd: "",
  taskLog: "",
  taskError: "",
  taskConnectionError: "",
  taskStreaming: false,
  taskCreating: false,
  taskHistory: [],
  taskDecoders: { stdout: new TextDecoder("utf-8"), stderr: new TextDecoder("utf-8") },

  authMode: "login",
  authOrigin: "",
  authEmail: "",
  authPassword: "",
  authDisplayName: "",
  authError: "",
  authBusy: false,
  authHealth: null,
  authHealthError: "",
  authHealthBusy: false,

  pairingModal: null,
  workspacesModal: null,
  logsModal: null,
  renameModal: null,
  deleteModal: null,
  deleteAgentModal: null,
  newChatModal: null,
  addAgentModal: null,
  labelRenameModal: null,
  portsModal: null,
  gitModal: null,
  handoffModal: null,
  guestModal: null,
};

export const hooks = {
  render: () => {},
  renderModal: () => {},
  scheduleRender: (_delay?: number) => {},
  enterApp: async () => {},
};

export function esc(value: unknown): string {
  return String(value ?? "").replace(/[&<>"']/g, char => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char]!
  ));
}

export function friendlyError(error: unknown): string {
  let message = error instanceof Error ? error.message : String(error ?? "");
  for (let i = 0; i < 3; i++) {
    const next = message
      .replace(/^Error invoking remote method '[^']+':\s*/, "")
      .replace(/^(?:Error|RelayError):\s*/, "")
      .trim();
    if (next === message) break;
    message = next;
  }
  return message || "Неизвестная ошибка";
}

export function showToast(message: string, isError = false): void {
  const toast = document.getElementById("toast");
  if (!toast) return;
  toast.textContent = message;
  toast.classList.toggle("error", isError);
  toast.classList.remove("hidden");
  const win = window as unknown as { __toastTimer?: number };
  if (win.__toastTimer) window.clearTimeout(win.__toastTimer);
  win.__toastTimer = window.setTimeout(() => toast.classList.add("hidden"), 3200);
}

export function fmtDateTime(iso?: string | null): string {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString("ru-RU", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}

export function fmtTime(iso?: string | null): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });
}

export function originLabel(origin: string): string {
  try {
    return new URL(origin).host;
  } catch {
    return origin;
  }
}

export function renderMarkdown(text: string): string {
  const parts = String(text ?? "").split("```");
  return parts.map((part, index) => {
    if (index % 2 === 1) {
      const newline = part.indexOf("\n");
      const body = newline >= 0 ? part.slice(newline + 1) : part;
      return `<pre>${esc(body)}</pre>`;
    }
    return esc(part)
      .replace(/`([^`\n]+)`/g, "<code>$1</code>")
      .replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
  }).join("");
}

export function currentHost(): HostSummary | undefined {
  return S.hosts.find(host => host.id === S.chatHostId);
}

export function agentById(host: HostSummary | undefined, agentId: string): AgentInfo | undefined {
  return host?.agents.find(agent => agent.id === agentId);
}

export function chatAgentsOf(host: HostSummary | undefined): AgentInfo[] {
  return (host?.agents || []).filter(agent => agent.capabilities?.chat);
}

export function execAgentsOf(host: HostSummary | undefined): AgentInfo[] {
  // `kind: "exec"` alone is not enough: MultiTool is an exec-kind harness that
  // only exposes the chat API and must not be started through `task.create`.
  return (host?.agents || []).filter(agent => agent.capabilities?.exec === true);
}

export function flattenMessages(result: ChatOpenResult): ChatItem[] {
  const items: ChatItem[] = [];
  for (const message of result.messages || []) {
    if (message.thinking) items.push({ role: "thinking", text: message.thinking });
    for (const tool of message.tools || []) {
      items.push({
        role: "tool",
        toolId: tool.id,
        title: tool.title || tool.name || "Инструмент",
        status: tool.status || "",
        detail: [tool.input, tool.output].filter(Boolean).join("\n"),
      });
    }
    if (message.text || (message.images && message.images.length)) {
      items.push({
        role: message.role === "assistant" ? "assistant" : message.role === "user" ? "user" : message.role === "system" ? "system" : "assistant",
        text: message.text || "",
        ...(message.images?.length ? { images: message.images } : {}),
      });
    }
  }
  return items;
}

export function syncApprovals(result: unknown): void {
  const record = result && typeof result === "object" ? result as Record<string, unknown> : {};
  if (!Array.isArray(record.permissions)) return;
  S.approvals = record.permissions.map(entry => {
    const item = entry && typeof entry === "object" ? entry as Record<string, unknown> : {};
    return {
      id: item.id,
      params: (item.params && typeof item.params === "object" ? item.params : {}) as ApprovalRequest["params"],
    };
  });
}
