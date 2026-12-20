import type { AttachedFile, ChatOpenResult, ClientEvent } from "../shared.ts";
import {
  api, chatAgentsOf, esc, flattenMessages, friendlyError, hooks, S, showToast, syncApprovals, type ChatItem,
  type ConfigOption,
} from "./state.ts";

let initToken = 0;

export function rpc<T = any>(method: string, params: Record<string, unknown> = {}): Promise<T> {
  return api.acpRequest(method, params) as Promise<T>;
}

export function resetChatData(): void {
  S.chats = [];
  S.chatsLoading = false;
  S.room = null;
  S.roomLoading = false;
  S.items = [];
  S.approvals = [];
  S.options = [];
  S.quota = null;
  S.notes = [];
  S.attachments = [];
  S.promptText = "";
  S.prompting = false;
  S.chatError = "";
}

export function clearChatSelection(): void {
  S.acpState = "idle";
  S.acpHostId = "";
  S.acpAgentId = "";
  S.acpError = "";
  resetChatData();
}

export function openChatView(hostId?: string, agentId?: string): void {
  S.view = "chat";
  if (hostId) {
    const host = S.hosts.find(item => item.id === hostId);
    S.chatHostId = hostId;
    if (agentId) S.chatAgentId = agentId;
    if (!chatAgentsOf(host).some(agent => agent.id === S.chatAgentId)) {
      S.chatAgentId = chatAgentsOf(host)[0]?.id || "";
    }
  }
  if (S.chatHostId && S.chatAgentId) {
    void connectChat(S.chatHostId, S.chatAgentId);
  } else {
    if (S.acpHostId || S.acpAgentId) void api.acpDisconnect().catch(() => {});
    clearChatSelection();
  }
  hooks.render();
}

export function selectChatHost(hostId: string): void {
  const host = S.hosts.find(item => item.id === hostId);
  S.chatHostId = hostId;
  S.chatAgentId = chatAgentsOf(host)[0]?.id || "";
  if (S.chatAgentId) void connectChat(S.chatHostId, S.chatAgentId);
  else {
    void api.acpDisconnect().catch(() => {});
    clearChatSelection();
    hooks.render();
  }
}

export function selectChatAgent(agentId: string): void {
  S.chatAgentId = agentId;
  if (S.chatHostId && agentId) void connectChat(S.chatHostId, agentId);
  else hooks.render();
}

export async function reconnectChat(): Promise<void> {
  if (S.chatHostId && S.chatAgentId) {
    await connectChat(S.chatHostId, S.chatAgentId);
  }
}

export async function connectChat(hostId: string, agentId: string): Promise<void> {
  if (!hostId || !agentId) {
    clearChatSelection();
    hooks.render();
    return;
  }
  if (S.acpHostId === hostId && S.acpAgentId === agentId && (S.acpState === "open" || S.acpState === "connecting")) return;
  resetChatData();
  initToken += 1;
  S.acpHostId = hostId;
  S.acpAgentId = agentId;
  S.acpState = "connecting";
  S.acpError = "";
  hooks.render();
  try {
    await api.acpConnect(hostId, agentId);
  } catch (error) {
    if (S.acpHostId === hostId && S.acpAgentId === agentId) {
      S.acpState = "error";
      S.acpError = friendlyError(error);
      hooks.render();
    }
  }
}

export function onAcpState(event: Extract<ClientEvent, { type: "acp-state" }>): void {
  if (event.hostId !== S.acpHostId || event.agentId !== S.acpAgentId) return;
  if (event.state === "connecting") {
    S.acpState = "connecting";
    S.acpError = "";
    hooks.render();
  } else if (event.state === "open") {
    S.acpState = "open";
    S.acpError = "";
    void initializeAcp();
  } else if (event.state === "error") {
    S.acpState = "error";
    S.acpError = event.error || "Ошибка подключения";
    hooks.render();
  } else {
    S.acpState = "closed";
    S.acpError = event.error || "";
    hooks.render();
  }
}

async function initializeAcp(): Promise<void> {
  const token = ++initToken;
  const hostId = S.acpHostId;
  const agentId = S.acpAgentId;
  try {
    await rpc("initialize", {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: "agentdeck-desktop", version: S.boot?.appVersion || "1.0" },
    });
    if (token !== initToken || S.acpHostId !== hostId || S.acpAgentId !== agentId) return;
    const [listRes, optionsRes, permsRes] = await Promise.all([
      rpc("x/chats/list", {}).catch(() => ({ chats: [] })),
      rpc("x/chats/options", {}).catch(() => null),
      rpc("x/permissions", {}).catch(() => null),
    ]);
    if (token !== initToken || S.acpHostId !== hostId || S.acpAgentId !== agentId) return;
    S.chats = Array.isArray(listRes?.chats) ? listRes.chats : [];
    if (Array.isArray(optionsRes?.configOptions)) S.options = optionsRes.configOptions as ConfigOption[];
    if (optionsRes?.quota) S.quota = optionsRes.quota;
    syncApprovals(permsRes);
    S.chatError = "";
    if (S.room?.sessionId) {
      try {
        const opened = await rpc("x/chats/open", { chatId: S.room.sessionId });
        if (token === initToken && S.room?.sessionId === opened.sessionId) applyOpenedRoom(opened);
      } catch {
        // Keep the previous room snapshot if it cannot be reopened.
      }
    }
    hooks.render();
  } catch (error) {
    if (token === initToken && S.acpHostId === hostId && S.acpAgentId === agentId) {
      S.chatError = friendlyError(error);
      hooks.render();
    }
  }
}

export function onAcpMessage(raw: unknown): void {
  const message = raw && typeof raw === "object" ? raw as Record<string, any> : null;
  if (!message || typeof message.method !== "string") return;
  if (message.method === "session/update" && S.room && message.params?.sessionId === S.room.sessionId) {
    const update = message.params.update || {};
    const kind = update.sessionUpdate;
    if (kind === "agent_message_chunk" || kind === "agent_thought_chunk") {
      const role = kind === "agent_thought_chunk" ? "thinking" : "assistant";
      const text = update.content?.text || "";
      if (text) {
        const last = S.items[S.items.length - 1];
        if (last && last.role === role) last.text += text;
        else S.items.push({ role, text });
        hooks.scheduleRender(35);
      }
    } else if (kind === "tool_call" || kind === "tool_call_update") {
      const idx = S.items.findIndex(item => item.toolId === update.toolCallId);
      const current: ChatItem = idx >= 0 ? S.items[idx] : {
        role: "tool", toolId: update.toolCallId, title: update.title || "Инструмент", status: "", detail: "",
      };
      if (update.title) current.title = update.title;
      if (update.status) current.status = update.status;
      if (update.rawInput && typeof update.rawInput === "object") {
        try { current.detail = JSON.stringify(update.rawInput, null, 2); } catch { /* ignore */ }
      }
      if (idx < 0) S.items.push(current);
      hooks.scheduleRender(35);
    } else if (kind === "quota_update" && update.quota) {
      S.quota = update.quota;
      hooks.scheduleRender(35);
    }
    return;
  }
  if (message.method === "session/request_permission") {
    if (!S.approvals.some(item => item.id === message.id)) {
      S.approvals.push({
        id: message.id,
        params: (message.params && typeof message.params === "object" ? message.params : {}) as any,
      });
      hooks.scheduleRender(20);
    }
    return;
  }
  if (message.method === "x/permission/resolved") {
    const resolvedId = message.params?.id;
    if (resolvedId !== undefined) {
      S.approvals = S.approvals.filter(item => item.id !== resolvedId);
      hooks.scheduleRender(20);
    }
  }
}

export async function refreshChats(showSpinner = true): Promise<void> {
  if (!S.acpHostId || !S.acpAgentId) return;
  if (showSpinner) {
    S.chatsLoading = true;
    hooks.render();
  }
  try {
    const result = await rpc("x/chats/list", {});
    S.chats = Array.isArray(result?.chats) ? result.chats : [];
    S.chatError = "";
  } catch (error) {
    S.chatError = friendlyError(error);
  } finally {
    S.chatsLoading = false;
    hooks.render();
  }
}

function applyOpenedRoom(result: ChatOpenResult): void {
  S.room = {
    sessionId: result.sessionId,
    title: result.title,
    cwd: result.cwd || "",
    readOnly: Boolean(result.readOnly),
    canTakeover: Boolean(result.canTakeover),
    canFork: Boolean(result.canFork),
    autoApprove: Boolean(result.autoApprove),
    notice: result.notice,
    permissionMode: result.permissionMode,
  };
  if (Array.isArray(result.configOptions)) S.options = result.configOptions as ConfigOption[];
  if (result.quota) S.quota = result.quota;
  S.notes = result.seedQuote ? [result.seedQuote] : [];
  S.attachments = [];
  S.promptText = "";
  S.prompting = false;
  S.chatError = "";
  S.items = flattenMessages(result);
}

export async function openChat(chatId: string): Promise<void> {
  if (!S.acpHostId || !S.acpAgentId) return;
  S.roomLoading = true;
  S.chatError = "";
  hooks.render();
  try {
    const result = await rpc("x/chats/open", { chatId });
    applyOpenedRoom(result);
    const perms = await rpc("x/permissions", {}).catch(() => null);
    syncApprovals(perms);
  } catch (error) {
    S.chatError = friendlyError(error);
  } finally {
    S.roomLoading = false;
    hooks.render();
  }
}

export function openRenameChatModal(chatId: string, currentTitle: string): void {
  if (!chatId) return;
  S.labelRenameModal = { targetType: "chat", targetId: chatId, title: currentTitle, busy: false, error: "" };
  hooks.renderModal();
}

export function openRenameProjectModal(projectPath: string, currentName: string): void {
  if (!projectPath) return;
  S.labelRenameModal = { targetType: "project", targetId: projectPath, title: currentName, busy: false, error: "" };
  hooks.renderModal();
}

export async function saveLabelRenameModal(): Promise<void> {
  const modal = S.labelRenameModal;
  if (!modal || modal.busy) return;
  modal.busy = true;
  modal.error = "";
  hooks.renderModal();
  try {
    const clean = modal.title.trim();
    if (modal.targetType === "chat") {
      await rpc("x/chats/rename", { chatId: modal.targetId, title: clean });
      if (S.room && S.room.sessionId === modal.targetId && clean) {
        S.room.title = clean;
      }
      S.chats = S.chats.map(c => (c.id === modal.targetId && clean ? { ...c, title: clean } : c));
    } else {
      await rpc("x/projects/rename", { projectPath: modal.targetId, title: clean });
    }
    S.labelRenameModal = null;
    hooks.renderModal();
    await refreshChats(false);
  } catch (error) {
    modal.busy = false;
    modal.error = friendlyError(error);
    hooks.renderModal();
  }
}

export async function refreshCurrentRoom(): Promise<void> {
  if (!S.room) return;
  const sessionId = S.room.sessionId;
  S.roomLoading = true;
  hooks.render();
  try {
    const result = await rpc("x/chats/open", { chatId: sessionId });
    if (S.room?.sessionId === sessionId) applyOpenedRoom(result);
  } catch (error) {
    S.chatError = friendlyError(error);
  } finally {
    S.roomLoading = false;
    hooks.render();
  }
}

export async function backToList(): Promise<void> {
  if (S.room && !S.prompting) {
    const sessionId = S.room.sessionId;
    void rpc("session/close", { sessionId }).catch(() => {});
  }
  S.room = null;
  S.items = [];
  S.notes = [];
  S.attachments = [];
  S.promptText = "";
  S.prompting = false;
  S.chatError = "";
  hooks.render();
  void refreshChats(false);
}

export async function takeoverChat(): Promise<void> {
  if (!S.room) return;
  S.roomLoading = true;
  hooks.render();
  try {
    const result = await rpc("x/chats/takeover", { chatId: S.room.sessionId });
    applyOpenedRoom(result);
  } catch (error) {
    S.chatError = friendlyError(error);
  } finally {
    S.roomLoading = false;
    hooks.render();
  }
}

export async function forkChat(): Promise<void> {
  if (!S.room) return;
  S.roomLoading = true;
  hooks.render();
  try {
    const result = await rpc("x/chats/fork", { chatId: S.room.sessionId });
    applyOpenedRoom(result);
  } catch (error) {
    S.chatError = friendlyError(error);
  } finally {
    S.roomLoading = false;
    hooks.render();
  }
}

export async function branchMessage(index: number): Promise<void> {
  const item = S.items[index];
  if (!item || !S.room) return;
  const quote = window.getSelection()?.toString().trim() || "";
  S.roomLoading = true;
  hooks.render();
  try {
    const result = await rpc("x/chats/branch", {
      chatId: S.room.sessionId,
      ...(quote ? { quote } : {}),
      ...(item.text ? { messageText: item.text.slice(0, 4000) } : {}),
      ...(item.role ? { messageRole: item.role } : {}),
    });
    applyOpenedRoom(result);
  } catch (error) {
    S.chatError = friendlyError(error);
  } finally {
    S.roomLoading = false;
    hooks.render();
  }
}

export async function openNewChatModal(): Promise<void> {
  const host = S.hosts.find(item => item.id === S.chatHostId);
  if (!host) return;
  const agent = host.agents.find(item => item.id === S.chatAgentId);
  const options = Array.from(new Set([
    ...(agent?.allowedWorkspaces || []),
    ...host.agents.flatMap(item => item.allowedWorkspaces || []),
    ...S.chats.map(chat => chat.cwd).filter(Boolean),
  ]));
  S.newChatModal = {
    hostId: host.id, agentId: S.chatAgentId, cwd: options[0] || S.chats[0]?.cwd || "",
    options, busy: false, error: "",
  };
  hooks.renderModal();
  try {
    const workspaces = await api.getWorkspaces(host.id);
    if (S.newChatModal && S.newChatModal.hostId === host.id) {
      for (const path of workspaces) if (!S.newChatModal.options.includes(path)) S.newChatModal.options.push(path);
      if (!S.newChatModal.cwd && workspaces[0]) S.newChatModal.cwd = workspaces[0];
      hooks.renderModal();
    }
  } catch {
    // Fall back to workspaces reported by the host summary.
  }
}

export async function submitNewChat(): Promise<void> {
  const modal = S.newChatModal;
  if (!modal || modal.busy) return;
  const cwd = modal.cwd.trim();
  if (!cwd) {
    modal.error = "Укажите папку проекта";
    hooks.renderModal();
    return;
  }
  modal.busy = true;
  modal.error = "";
  hooks.renderModal();
  try {
    const result = await rpc("x/chats/new", { cwd });
    applyOpenedRoom({ ...result, title: result.title || "Новый чат" });
    S.newChatModal = null;
    hooks.renderModal();
    hooks.render();
    void refreshChats(false);
  } catch (error) {
    if (S.newChatModal === modal) {
      modal.busy = false;
      modal.error = friendlyError(error);
    }
    hooks.renderModal();
  }
}

export async function sendPrompt(): Promise<void> {
  if (!S.room || S.room.readOnly || S.prompting) return;
  const rawText = S.promptText.trim();
  if (!rawText && !S.attachments.length && !S.notes.length) return;
  const noteBlock = S.notes.map((note, index) => (
    (S.notes.length > 1 ? `Выделенный фрагмент #${index + 1}:\n` : "Выделенный фрагмент:\n")
    + String(note).split("\n").map(line => `> ${line}`).join("\n")
  )).join("\n\n");
  const text = [noteBlock, rawText].filter(Boolean).join("\n\n");
  const blocks: Array<Record<string, unknown>> = [];
  if (text) blocks.push({ type: "text", text });
  for (const file of S.attachments) {
    if (file.isImage) blocks.push({ type: "image", data: file.base64, mimeType: file.mime });
    else blocks.push({
      type: "resource",
      resource: { uri: "file:///" + encodeURIComponent(file.name), name: file.name, mimeType: file.mime, blob: file.base64 },
    });
  }
  const images = S.attachments.filter(file => file.isImage).map(file => ({
    data: file.base64, mimeType: file.mime || "image/jpeg", name: file.name,
  }));
  const fileLabels = S.attachments.filter(file => !file.isImage).map(file => `[Файл: ${file.name}]`).join(" ");
  const userText = [text, fileLabels].filter(Boolean).join("\n");
  S.items.push({ role: "user", text: userText, ...(images.length ? { images } : {}) });
  S.promptText = "";
  S.attachments = [];
  S.notes = [];
  S.prompting = true;
  S.chatError = "";
  hooks.render();
  try {
    const result = await rpc("session/prompt", { sessionId: S.room.sessionId, prompt: blocks });
    if (result?.quota) S.quota = result.quota;
    if (result?.stopReason === "error" && result.error) S.chatError = String(result.error);
    rpc("x/chats/options", {}).then(options => {
      if (options?.quota) {
        S.quota = options.quota;
        hooks.scheduleRender(20);
      }
    }).catch(() => {});
  } catch (error) {
    S.chatError = friendlyError(error);
  } finally {
    S.prompting = false;
    hooks.render();
  }
}

export async function stopPrompt(): Promise<void> {
  if (!S.room) return;
  try {
    await rpc("session/cancel", { sessionId: S.room.sessionId });
  } catch (error) {
    showToast(friendlyError(error), true);
  }
}

export async function toggleAuto(): Promise<void> {
  if (!S.room) return;
  const next = !S.room.autoApprove;
  try {
    await rpc("x/session/auto_approve", { sessionId: S.room.sessionId, enabled: next, all: true });
    if (S.room) S.room.autoApprove = next;
  } catch (error) {
    showToast(friendlyError(error), true);
  }
  hooks.render();
}

async function refreshQuota(): Promise<void> {
  try {
    const options = await rpc("x/chats/options", {});
    if (options?.quota) S.quota = options.quota;
  } catch { /* non-fatal */ }
}

export async function setAutoContinue(enabled: boolean): Promise<void> {
  if (!S.room) return;
  try {
    await rpc("x/chats/auto_continue", { enabled, sessionId: S.room.sessionId, cwd: S.room.cwd });
    await refreshQuota();
  } catch (error) {
    showToast(friendlyError(error), true);
  }
  hooks.render();
}

export async function resumeAutoContinue(): Promise<void> {
  if (!S.room) return;
  try {
    await rpc("x/chats/auto_continue", { action: "resume", sessionId: S.room.sessionId, cwd: S.room.cwd });
    await refreshQuota();
  } catch (error) {
    showToast(friendlyError(error), true);
  }
  hooks.render();
}

export async function cancelAutoContinue(): Promise<void> {
  if (!S.room) return;
  try {
    await rpc("x/chats/auto_continue", { action: "cancel", sessionId: S.room.sessionId });
    await refreshQuota();
  } catch (error) {
    showToast(friendlyError(error), true);
  }
  hooks.render();
}

export async function answerPermission(index: number, optionId: string | null): Promise<void> {
  const request = S.approvals[index];
  if (!request) return;
  S.approvals = S.approvals.filter((_, i) => i !== index);
  hooks.render();
  try {
    await api.acpPermissionResponse(request.id, optionId);
  } catch (error) {
    showToast(friendlyError(error), true);
  }
}

export async function allowAllPermissions(index: number): Promise<void> {
  const request = S.approvals[index];
  if (!request || !S.room) return;
  try {
    await rpc("x/session/auto_approve", { sessionId: S.room.sessionId, enabled: true, all: true });
    if (S.room) S.room.autoApprove = true;
    S.approvals = S.approvals.filter((_, i) => i !== index);
    const firstOption = request.params?.options?.[0]?.optionId ?? null;
    await api.acpPermissionResponse(request.id, firstOption);
  } catch (error) {
    showToast(friendlyError(error), true);
  }
  hooks.render();
}

export async function pickChatFiles(): Promise<void> {
  try {
    const files = await api.pickFiles();
    if (files.length) {
      S.attachments.push(...files);
      hooks.render();
    }
  } catch (error) {
    showToast(friendlyError(error), true);
  }
}

export function removeAttachment(index: number): void {
  S.attachments.splice(index, 1);
  hooks.render();
}

export function removeNote(index: number): void {
  S.notes.splice(index, 1);
  hooks.render();
}

export function quoteMessage(index: number): void {
  const item = S.items[index];
  if (!item) return;
  const selection = window.getSelection()?.toString().trim() || "";
  const text = (selection || item.text || "").slice(0, 1500);
  if (!text) return;
  S.notes.push(text);
  showToast("Фрагмент добавлен в контекст сообщения");
  hooks.render();
}

export function toggleTurn(groupIdx: number): void {
  // groupIdx is the index of the first activity step (thinking/tool) of the
  // collapsible "Шаги агента" card in S.items.
  if (groupIdx < 0 || groupIdx >= S.items.length) return;
  const isStep = (role: string) => role === "thinking" || role === "tool";
  const target = S.items[groupIdx];
  if (!isStep(target.role)) return;
  // Walk back to the first step of this activity group.
  let start = groupIdx;
  while (start > 0 && isStep(S.items[start - 1].role)) start--;
  // Activity groups are collapsed by default; only an explicit _collapsed=false is open.
  const isOpen = target._collapsed === false;
  const collapsed = isOpen;
  for (let k = start; k < S.items.length; k++) {
    if (!isStep(S.items[k].role)) break;
    S.items[k]._collapsed = collapsed;
  }
  hooks.render();
}

export function toggleThinking(index: number): void {
  const item = S.items[index];
  if (!item || item.role !== "thinking") return;
  item._expanded = !item._expanded;
  hooks.render();
}

export async function changeModel(configId: string, value: string): Promise<void> {
  if (!S.room || !configId) return;
  try {
    const result = await rpc("session/set_config_option", { sessionId: S.room.sessionId, configId, value });
    if (Array.isArray(result?.configOptions)) S.options = result.configOptions as ConfigOption[];
  } catch (error) {
    showToast(friendlyError(error), true);
  }
  hooks.render();
}

export function newChatOptionsHtml(): string {
  const modal = S.newChatModal;
  if (!modal) return "";
  return modal.options.map(path => `<option value="${esc(path)}"></option>`).join("");
}

export function attachmentPreview(file: AttachedFile): string {
  return file.isImage
    ? `<img class="thumb" src="data:${esc(file.mime || "image/jpeg")};base64,${esc(file.base64)}" alt="${esc(file.name)}">`
    : `<span class="attach-chip">${esc(file.name)}</span>`;
}