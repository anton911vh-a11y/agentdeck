import { tmpdir } from "node:os";
import type { AcpSessionUpdate } from "@agentdeck/protocol";
import type {
  AgentQuotaInfo, ChatMessage, ChatNewRequest, ChatNewResult, ChatOpenResult, ChatSummary, PermissionMode,
  SubagentSettings,
} from "@agentdeck/protocol";

export const PERMISSION_MODE_OPTIONS = [
  { value: "plan", name: "По плану", description: "Только анализ и составление плана без изменений" },
  { value: "ask_all", name: "Всегда спрашивать", description: "Подтверждать каждое действие и команду" },
  { value: "ask_major", name: "Основные разрешения", description: "Авто для чтения и правок, спрашивать команды и удаление" },
  { value: "project", name: "В рамках проекта", description: "Автоматически разрешать правки и команды внутри папки проекта" },
  { value: "full", name: "Разрешать полностью", description: "Разрешать любые действия автоматически" },
] as const;

export const PLAN_MODE_PROMPT_PREFIX =
  "[Режим плана: сначала исследуй проект и составь подробный пошаговый план. Не изменяй файлы и не выполняй модифицирующие команды без явного подтверждения пользователя.]\n\n";

export interface ChatProvider {
  list(): Promise<ChatSummary[]>;
  open(chatId: string): Promise<ChatOpenResult>;
  "new"(request: ChatNewRequest): Promise<ChatNewResult>;
  fork?(chatId: string): Promise<ChatOpenResult>;
  takeover?(chatId: string): Promise<ChatOpenResult>;
  options?(): Promise<{ configOptions?: unknown[]; models?: unknown; subagentSettings?: SubagentSettings; quota?: AgentQuotaInfo }>;
  setConfigOption?(sessionId: string, configId: string, value: string): Promise<{ configOptions: unknown[] }>;
  setSyntheticOption?(sessionId: string, configId: string, value: string): Promise<{ configOptions: unknown[] } | undefined>;
  setPermissionMode?(sessionId: string | undefined, mode: PermissionMode, all?: boolean): Promise<void> | void;
  promptPrefix?(sessionId: string): string | undefined;
}

export interface CustomChatBackend extends ChatProvider {
  initialize(): Promise<unknown>;
  stop(): Promise<void>;
  prompt(sessionId: string, blocks: unknown[]): Promise<{ stopReason: "end_turn" | "cancelled" | "error"; error?: string; quota?: AgentQuotaInfo }>;
  cancel(sessionId: string): Promise<void>;
  closeSession?(sessionId: string): Promise<void>;
  hasActiveWork?(): boolean;
  setAutoApprove?(sessionId: string, enabled: boolean): void;
  setPermissionMode?(sessionId: string | undefined, mode: PermissionMode, all?: boolean): void;
  answerPermission?(rpcId: string, response: unknown): boolean;
  pendingPermissions?(sessionId?: string): Array<{ id: string; sessionId: string; params: Record<string, unknown> }>;
}

export type UpdateCallback = (sessionId: string, update: AcpSessionUpdate["update"]) => void;

export function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
}

export function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export function asText(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export function textBlocks(value: unknown, type = "text"): string {
  return asArray(value).map(asRecord).filter(block => block.type === type).map(block => asText(block.text) ?? "").join("");
}

export function toolText(value: unknown): string | undefined {
  if (value == null) return undefined;
  const text = asText(value) ?? JSON.stringify(value);
  return text.length > 2000 ? text.slice(0, 1999) + "…" : text;
}

export function isoDate(value: unknown): string | undefined {
  if (typeof value !== "string" && typeof value !== "number") return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

export function newestFirst(chats: ChatSummary[]): ChatSummary[] {
  return chats.sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "") || a.id.localeCompare(b.id));
}

export function recentHistory(messages: ChatMessage[]): Pick<ChatOpenResult, "messages" | "truncated"> {
  // Drop empty placeholders (e.g. assistant rows created only to anchor a tool call).
  const visible = messages.filter(message =>
    message.text.length > 0 || Boolean(message.thinking?.length) || Boolean(message.tools?.length));
  return { messages: visible.slice(-300), truncated: visible.length > 300 };
}

export function sessionOptions(value: unknown): Pick<ChatNewResult, "models" | "configOptions"> {
  const { models, configOptions } = asRecord(value);
  return { models, configOptions: Array.isArray(configOptions) ? configOptions : undefined };
}

export function newAcpSession(result: unknown, cwd: string): ChatNewResult {
  const sessionId = asText(asRecord(result).sessionId);
  if (!sessionId) throw new Error("Agent did not return a session ID");
  return { sessionId, cwd, ...sessionOptions(result) };
}
/** Test/temporary workspaces should never appear in the main chat catalog. */
export function isTemporaryCwd(cwd: string): boolean {
  const osTmp = tmpdir().replace(/[\\/]+$/, "");
  if (osTmp && (cwd === osTmp || cwd.startsWith(osTmp + "/") || cwd.startsWith(osTmp + "\\"))) return true;
  return /^(\/tmp|\/var\/folders\/|\/private\/var\/folders\/)/.test(cwd)
    || /[\\/]AppData[\\/]Local[\\/]Temp([\\/]|$)/i.test(cwd)
    || /^[a-z]:[\\/]Windows[\\/]Temp([\\/]|$)/i.test(cwd)
    || /agentdeck-(e2e|chats|android|host)/i.test(cwd)
    || cwd === "/"
    || /^[a-z]:[\\/]?$/i.test(cwd);
}
