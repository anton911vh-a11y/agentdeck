import { tmpdir } from "node:os";
import type { AcpSessionUpdate } from "@agentdeck/protocol";
import type {
  AgentQuotaInfo, ChatBranchRequest, ChatImageAttachment, ChatMessage, ChatNewRequest, ChatNewResult, ChatOpenResult,
  ChatSummary, PermissionMode, SubagentSettings,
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
  branch?(request: ChatBranchRequest): Promise<ChatOpenResult>;
  takeover?(chatId: string): Promise<ChatOpenResult>;
  options?(forceQuota?: boolean): Promise<{ configOptions?: unknown[]; models?: unknown; subagentSettings?: SubagentSettings; quota?: AgentQuotaInfo }>;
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

const MAX_HISTORY_IMAGES = 8;
const MAX_HISTORY_IMAGE_CHARS = 900_000;
const MAX_HISTORY_IMAGES_TOTAL_CHARS = 2_500_000;

export function recentHistory(messages: ChatMessage[]): Pick<ChatOpenResult, "messages" | "truncated"> {
  // Drop empty placeholders (e.g. assistant rows created only to anchor a tool call).
  const visible = messages.filter(message =>
    message.text.length > 0 || Boolean(message.thinking?.length) || Boolean(message.tools?.length) || Boolean(message.images?.length));
  const slice = visible.slice(-300).map(message => (message.images?.length ? { ...message, images: [...message.images] } : message));
  let keptCount = 0;
  let keptChars = 0;
  for (let i = slice.length - 1; i >= 0; i--) {
    const imgs = slice[i].images;
    if (!imgs?.length) continue;
    const kept: ChatImageAttachment[] = [];
    for (let j = imgs.length - 1; j >= 0; j--) {
      const img = imgs[j];
      if (!img?.data || img.data.length > MAX_HISTORY_IMAGE_CHARS) continue;
      if (keptCount >= MAX_HISTORY_IMAGES || keptChars + img.data.length > MAX_HISTORY_IMAGES_TOTAL_CHARS) continue;
      kept.unshift(img);
      keptCount++;
      keptChars += img.data.length;
    }
    if (kept.length > 0) {
      slice[i].images = kept;
    } else {
      delete slice[i].images;
      if (!slice[i].text.length && !slice[i].thinking?.length && !slice[i].tools?.length) {
        slice[i].text = "[Изображение]";
      }
    }
  }
  return { messages: slice, truncated: visible.length > 300 };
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
export function sliceMessagesForBranch(messages: ChatMessage[], messageText?: string): ChatMessage[] {
  const needle = messageText?.trim();
  if (!needle) return messages;
  const snippet = needle.slice(0, 120);
  for (let i = messages.length - 1; i >= 0; i--) {
    const text = messages[i].text.trim();
    if (text && (text === needle || text.includes(snippet))) {
      return messages.slice(0, i + 1);
    }
  }
  return messages;
}

export function formatBranchContext(
  messages: ChatMessage[],
  title?: string,
  quote?: string,
  messageText?: string,
): string {
  const sliced = sliceMessagesForBranch(messages, messageText);
  const recent = sliced.filter(m => m.text.trim().length > 0).slice(-24);
  const lines: string[] = [];
  if (recent.length > 0) {
    lines.push(
      `[Ветка чата «${title || "Чат"}». Ниже история диалога до точки ответвления — продолжай работу именно в этой ветке:]`,
    );
    let total = 0;
    for (const msg of recent) {
      const who = msg.role === "user" ? "Пользователь" : "Ассистент";
      const snippet = msg.text.trim().slice(0, 1200);
      if (total + snippet.length > 7_500) break;
      total += snippet.length;
      lines.push(`${who}: ${snippet}`);
    }
  }
  const cleanQuote = quote?.trim();
  if (cleanQuote) {
    lines.push("", "[Фокус этой ветки — выделенный фрагмент:]", ...cleanQuote.slice(0, 2_000).split("\n").map(l => `> ${l}`));
  }
  if (!lines.length) return "";
  lines.push("[Конец контекста ветки. Ответь на следующее сообщение пользователя.]\n\n");
  return lines.join("\n");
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
