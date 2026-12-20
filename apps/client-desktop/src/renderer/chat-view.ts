import { agentKindLabel } from "../utils.ts";
import { attachmentPreview } from "./chat.ts";
import { chatAgentsOf, currentHost, esc, fmtDateTime, fmtTime, renderMarkdown, S, type ConfigOption } from "./state.ts";
import { renderChatTokenEstimate } from "./tokens.ts";

function chatTokenEstimateHtml(): string {
  return renderChatTokenEstimate(S.promptText, S.quota);
}

/** Live-update the token estimate under the composer. */
export function updateChatTokenEstimate(): void {
  const el = document.getElementById("chat-token-estimate");
  if (el) el.innerHTML = chatTokenEstimateHtml();
}

function quotaBadgeHtml(): string {
  const quota = S.quota;
  if (!quota) return "";
  const windows = quota.windows || [];
  const label = windows.length
    ? (quota.exhausted ? "Лимит 0%" : `${windows[0].label} ${windows[0].usedPercent}%`)
    : (quota.creditsBalance || quota.summary || "");
  if (!label) return "";
  const tone = quota.exhausted ? "err" : quota.warning ? "warn" : "ok";
  return `<span class="pill ${tone}" title="${esc(quota.summary || quota.warningMessage || "")}">${esc(label)}</span>`;
}

function modelSelectHtml(): string {
  const option = S.options.find(item => item.category === "model" || item.id === "model");
  if (!option) return "";
  const choices: Array<{ value?: string; name?: string }> = [];
  for (const group of option.options || []) {
    if (group.options) choices.push(...group.options);
    else choices.push(group);
  }
  return `<select id="model-select" data-change="model-select" data-config-id="${esc(option.id)}" style="width:auto;max-width:230px;padding:6px 9px;font-size:12px">
    ${choices.map(choice => `<option value="${esc(choice.value ?? "")}" ${choice.value === option.currentValue ? "selected" : ""}>${esc(choice.name || choice.value || "")}</option>`).join("")}
  </select>`;
}

function messageHtml(index: number): string {
  const item = S.items[index];
  if (item.role === "tool") {
    return `<details class="msg tool" ${item._expanded ? "open" : ""}>
      <summary>${esc(item.title || "Инструмент")}${item.status ? ` <span class="muted">· ${esc(item.status)}</span>` : ""}</summary>
      ${item.detail ? `<pre>${esc(item.detail)}</pre>` : ""}
    </details>`;
  }
  const images = (item.images || []).map(image => (
    `<img class="msg-img" src="data:${esc(image.mimeType || "image/jpeg")};base64,${esc(image.data)}" alt="${esc(image.name || "Изображение")}">`
  )).join("");
  const actions = item.role === "assistant" && item.text
    ? `<div class="msg-actions">
        <button class="btn tiny" type="button" data-action="quote-msg" data-idx="${index}">В контекст</button>
        <button class="btn tiny" type="button" data-action="branch-msg" data-idx="${index}">Форк</button>
      </div>`
    : "";
  const body = `<div>${renderMarkdown(item.text || "")}</div>${actions}`;
  if (item.role === "thinking") {
    const open = item._expanded;
    return `<div class="msg thinking">
      <button class="thinking-toggle" type="button" data-action="toggle-thinking" data-idx="${index}" title="${open ? "Свернуть рассуждение" : "Показать рассуждение"}">
        <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="transform:rotate(${open ? 180 : 0}deg)"><path d="M6 9l6 6 6-6"/></svg>
        <span>${open ? "Свернуть рассуждение" : "Рассуждение"}</span>
      </button>
      ${open ? `<div class="thinking-body">${renderMarkdown(item.text || "")}</div>` : ""}
    </div>`;
  }
  return `<div class="msg ${esc(item.role)}">${images}${body}</div>`;
}

function isAgentTurnItem(item: import("./state.ts").ChatItem): boolean {
  // Like Android: only reasoning steps and tool calls fold into the collapsible
  // activity card; assistant text stays visible as a normal message.
  return item.role === "thinking" || item.role === "tool";
}

function pluralRu(count: number, one: string, few: string, many: string): string {
  const mod10 = count % 10;
  const mod100 = count % 100;
  if (mod10 === 1 && mod100 !== 11) return `${count} ${one}`;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return `${count} ${few}`;
  return `${count} ${many}`;
}

function turnLabel(items: import("./state.ts").ChatItem[]): string {
  const tools = items.filter(item => item.role === "tool");
  const thinking = items.filter(item => item.role === "thinking");
  const failed = tools.filter(item => item.status === "failed").length;
  const running = tools.some(item => item.status === "pending" || item.status === "in_progress" || item.status === "running");
  const parts: string[] = [];
  if (thinking.length) parts.push(pluralRu(thinking.length, "рассуждение", "рассуждения", "рассуждений"));
  if (tools.length) parts.push(pluralRu(tools.length, "команда", "команды", "команд"));
  if (failed) parts.push(pluralRu(failed, "ошибка", "ошибки", "ошибок"));
  const title = running ? (tools[tools.length - 1]?.title || "Выполняет шаги…") : "Шаги агента";
  return parts.length ? `${title} · ${parts.join(" · ")}` : title;
}

function turnHeaderHtml(groupIdx: number, label: string, open: boolean): string {
  return `
    <div class="turn-head" data-action="toggle-turn" data-group="${groupIdx}" role="button" tabindex="0" aria-expanded="${open}">
      <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="transform:rotate(${open ? 180 : 0}deg);transition:transform .15s"><path d="M6 9l6 6 6-6"/></svg>
      <span class="turn-label">${esc(label)}</span>
    </div>`;
}

export function groupsHtml(items: import("./state.ts").ChatItem[], startIndex: number): string {
  const out: string[] = [];
  let i = 0;
  while (i < items.length) {
    const item = items[i];
    if (!isAgentTurnItem(item)) {
      out.push(messageHtml(startIndex + i));
      i++;
      continue;
    }
    // Consecutive reasoning/tool steps form one collapsible activity card.
    let j = i;
    while (j < items.length && isAgentTurnItem(items[j])) j++;
    const group = items.slice(i, j);
    // Collapsed by default (like Android); expanded only when the user opened it.
    const open = (group[0] as { _collapsed?: boolean })._collapsed === false;
    out.push(`<div class="turn">${turnHeaderHtml(startIndex + i, turnLabel(group), open)}<div class="turn-body ${open ? "" : "hidden"}">`);
    for (let k = i; k < j; k++) out.push(messageHtml(startIndex + k));
    out.push("</div></div>");
    i = j;
  }
  return out.join("");
}

function approvalsHtml(): string {
  return S.approvals.map((request, index) => {
    const tool = request.params?.toolCall;
    const title = tool?.title || tool?.name || "Действие агента";
    let detail = "";
    if (tool?.content !== undefined) {
      const raw = typeof tool.content === "string" ? tool.content : (() => { try { return JSON.stringify(tool.content); } catch { return ""; } })();
      detail = raw ? `<div class="muted small" style="margin-bottom:8px;white-space:pre-wrap">${esc(raw.slice(0, 500))}</div>` : "";
    } else if (tool?.rawInput !== undefined) {
      const raw = (() => { try { return JSON.stringify(tool.rawInput, null, 2); } catch { return ""; } })();
      detail = raw ? `<pre class="code-block" style="margin-bottom:8px">${esc(raw.slice(0, 1200))}</pre>` : "";
    }
    const options = (request.params?.options || []).map(option => (
      `<button class="btn small" type="button" data-action="answer-perm" data-idx="${index}" data-opt="${esc(option.optionId)}">${esc(option.name || option.optionId)}</button>`
    )).join("");
    return `<div class="approval-card">
      <b>Требуется разрешение: ${esc(title)}</b>
      ${detail}
      <div class="row">
        ${options}
        <button class="btn small ok" type="button" data-action="allow-all-perm" data-idx="${index}">Разрешать полностью</button>
        <button class="btn small danger" type="button" data-action="answer-perm" data-idx="${index}">Отклонить</button>
      </div>
    </div>`;
  }).join("");
}

function chatListHtml(): string {
  if (S.chatsLoading && !S.chats.length) return '<div class="muted small" style="padding:10px">Загружаем чаты…</div>';
  if (!S.chats.length) {
    return `<div class="empty" style="padding:18px 12px"><b>Чатов пока нет</b>${S.acpState === "open" ? "Создайте новый чат или продолжите существующий." : "Подключение к агенту…"}</div>`;
  }
  return S.chats.map(chat => `
    <div class="chat-item ${S.room?.sessionId === chat.id ? "active" : ""}" data-action="open-chat" data-id="${esc(chat.id)}">
      <div class="row between" style="gap:6px;flex-wrap:nowrap">
        <b style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(chat.title || "Без названия")}</b>
        <button class="icon-btn" type="button" data-action="rename-chat-open" data-id="${esc(chat.id)}" data-title="${esc(chat.title || "")}" title="Переименовать чат" style="font-size:12px;padding:0 4px">✎</button>
      </div>
      <div class="row between" style="gap:6px;flex-wrap:nowrap">
        <small style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(chat.project || chat.cwd || "")}</small>
        ${chat.cwd ? `<button class="icon-btn" type="button" data-action="rename-project-open" data-path="${esc(chat.cwd)}" data-title="${esc(chat.project || "")}" title="Переименовать проект" style="font-size:11px;padding:0 4px">✎</button>` : ""}
      </div>
      <div class="meta">
        ${chat.model ? `<span class="pill blue">${esc(chat.model)}</span>` : ""}
        <span class="pill">${esc(agentKindLabel(chat.source || ""))}</span>
        ${chat.updatedAt ? `<span class="muted small">${esc(fmtDateTime(chat.updatedAt))}</span>` : ""}
      </div>
    </div>`).join("");
}

function roomHtml(hostId: string): string {
  const host = currentHost();
  const agent = host?.agents.find(item => item.id === S.chatAgentId);
  if (!S.room) {
    let body = "";
    if (S.acpState === "connecting") {
      body = `<div class="empty" style="margin:20px"><b>Подключаемся к агенту…</b>Устанавливаем ACP-канал через Relay.</div>`;
    } else if (S.acpState === "error" || S.acpState === "closed") {
      body = `<div class="empty" style="margin:20px"><b>${S.acpState === "error" ? "Ошибка подключения" : "Соединение закрыто"}</b>${esc(S.acpError || "Проверьте, что компьютер в сети, и попробуйте снова.")}
        <div style="margin-top:12px"><button class="btn small primary" type="button" data-action="reconnect-chat">Переподключить</button></div></div>`;
    } else {
      body = `<div class="empty" style="margin:20px"><b>Выберите чат слева</b>Или создайте новый чат, чтобы начать работать с агентом ${esc(agent?.name || "")}.</div>`;
    }
    return `<div class="chat-main">
      <div class="chat-main-head">
        <div class="title">${esc(agent?.name || "Чат")}</div>
        ${agent ? `<span class="pill">${esc(agentKindLabel(agent.kind))}</span>` : ""}
        ${quotaBadgeHtml()}
      </div>
      <div class="chat-messages" id="chat-messages">${S.chatError ? `<div class="error-box">${esc(S.chatError)}</div>` : ""}${body}</div>
    </div>`;
  }

  const room = S.room;
  const headerButtons = `
    <button class="btn tiny" type="button" data-action="refresh-room" title="Обновить" ${S.roomLoading ? "disabled" : ""}>↻</button>
    ${agent?.capabilities?.webUi ? `<button class="btn tiny" type="button" data-action="agent-webui" data-host="${esc(hostId)}" data-agent="${esc(S.chatAgentId)}">Web UI</button>` : ""}
    <button class="btn tiny ${room.autoApprove ? "ok" : ""}" type="button" data-action="toggle-auto">${room.autoApprove ? "Авто вкл" : "Авто выкл"}</button>
  `;
  const readOnly = room.readOnly
    ? `<div class="chat-notice">
        <span class="grow">${esc(room.notice || "Диалог доступен только для чтения — он открыт на другом устройстве.")}</span>
        ${room.canTakeover ? `<button class="btn small primary" type="button" data-action="takeover-chat">Продолжить здесь (закрыть на ПК)</button>` : ""}
        ${room.canFork ? `<button class="btn small" type="button" data-action="fork-chat">Продолжить в копии</button>` : ""}
      </div>`
    : "";
  const quotaWarning = S.quota?.exhausted
    ? `<div class="chat-notice"><span class="grow">Лимит использования исчерпан${S.quota.resetsAt ? ` — обновится ${esc(fmtTime(S.quota.resetsAt))}` : ""}. ${esc(S.quota.summary || S.quota.warningMessage || "")}</span></div>`
    : S.quota?.warning
      ? `<div class="chat-notice"><span class="grow">${esc(S.quota.warningMessage || "Использовано больше 85% лимита")}</span></div>`
      : "";
  const messages = S.items.length
    ? groupsHtml(S.items, 0)
    : `<div class="empty"><b>Начало диалога</b>Напишите сообщение ниже${room.cwd ? ` · проект <span class="mono">${esc(room.cwd)}</span>` : ""}.</div>`;

  const composer = room.readOnly ? "" : `
    <div class="composer">
      ${S.notes.map((note, index) => `
        <div class="row">
          <div class="note-chip"><span>${esc(note.replace(/\s+/g, " ").slice(0, 160))}</span></div>
          <button class="icon-btn" type="button" data-action="remove-note" data-idx="${index}" title="Убрать цитату">×</button>
        </div>`).join("")}
      <div class="row">
        ${modelSelectHtml()}
        <button class="btn small" type="button" data-action="attach-files">+ Файл</button>
        ${S.attachments.map((file, index) => file.isImage
          ? `<span class="row" style="gap:3px;flex-wrap:nowrap">${attachmentPreview(file)}<button class="icon-btn" type="button" data-action="remove-att" data-idx="${index}">×</button></span>`
          : `<span class="attach-chip">${esc(file.name)} <button class="icon-btn" type="button" data-action="remove-att" data-idx="${index}" style="font-size:13px">×</button></span>`).join("")}
      </div>
      <textarea id="msg-box" rows="2" placeholder="Сообщение агенту… (Enter — отправить, Shift+Enter — новая строка)" ${S.prompting ? "disabled" : ""}>${esc(S.promptText)}</textarea>
      <div class="row between">
        <span class="muted small" id="chat-token-estimate">${chatTokenEstimateHtml()}</span>
        ${S.prompting
          ? '<button class="btn small danger" type="button" data-action="stop-prompt">Остановить</button>'
          : '<button class="btn small primary" type="button" data-action="send-prompt">Отправить (Enter)</button>'}
      </div>
    </div>`;

  return `<div class="chat-main">
    <div class="chat-main-head">
      <button class="btn tiny" type="button" data-action="back-list" title="К списку чатов">‹</button>
      <div class="title">${esc(room.title || "Чат")}</div>
      <button class="btn tiny" type="button" data-action="rename-chat-open" data-id="${esc(room.sessionId)}" data-title="${esc(room.title || "")}" title="Переименовать чат">✎</button>
      ${room.cwd ? `<span class="muted small mono" title="${esc(room.cwd)}" style="max-width:280px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(room.cwd)}</span><button class="btn tiny" type="button" data-action="rename-project-open" data-path="${esc(room.cwd)}" data-title="" title="Переименовать проект">✎</button>` : ""}
      ${room.permissionMode ? `<span class="pill">${esc(room.permissionMode)}</span>` : ""}
      ${quotaBadgeHtml()}
      <span class="grow"></span>
      ${headerButtons}
    </div>
    ${readOnly}
    ${quotaWarning}
    ${autoContinueHtml()}
    ${approvalsHtml()}
    <div class="chat-messages" id="chat-messages">
      ${S.chatError ? `<div class="error-box">${esc(S.chatError)}</div>` : ""}
      ${S.roomLoading ? '<div class="muted small">Обновляем диалог…</div>' : ""}
      ${messages}
    </div>
    ${composer}
  </div>`;
}

function autoContinueHtml(): string {
  const auto = S.quota?.autoContinue;
  if (!auto) return "";
  const when = auto.scheduledAt ? fmtTime(auto.scheduledAt) : "";
  const status = auto.status === "resuming"
    ? "Автопродолжение выполняется…"
    : auto.scheduledAt
      ? `Автопродолжение запланировано${when ? ` на ${when}` : ""}${auto.reason ? ` · ${auto.reason}` : ""}`
      : (auto.enabled ? "Автопродолжение при лимите включено" : "Автопродолжение при лимите выключено");
  const buttons = [
    `<button class="btn small" type="button" data-action="auto-continue-toggle" data-enabled="${auto.enabled ? "0" : "1"}">${auto.enabled ? "Выключить автопродолжение" : "Включить автопродолжение"}</button>`,
    ...(auto.scheduledAt && auto.status !== "resuming"
      ? [`<button class="btn small primary" type="button" data-action="auto-continue-now">Продолжить сейчас</button>`]
      : []),
    ...(auto.scheduledAt || auto.status === "resuming"
      ? [`<button class="btn small" type="button" data-action="auto-continue-cancel">Отменить</button>`]
      : []),
  ].join("");
  return `<div class="chat-notice"><span class="grow">${esc(status)}</span>${buttons}</div>`;
}

export function renderChatView(): string {
  if (!S.hosts.length) {
    return '<div class="empty"><b>Нет компьютеров</b>Сначала добавьте компьютер на вкладке «Компьютеры».<div style="margin-top:14px"><button class="btn small primary" type="button" data-action="open-pairing">+ Добавить компьютер</button></div></div>';
  }
  const host = currentHost();
  const hostsOptions = S.hosts.map(item => (
    `<option value="${esc(item.id)}" ${item.id === S.chatHostId ? "selected" : ""}>${esc(item.name)}${item.online ? "" : " (не в сети)"}</option>`
  )).join("");
  const agents = chatAgentsOf(host);
  const agentOptions = agents.map(agent => (
    `<option value="${esc(agent.id)}" ${agent.id === S.chatAgentId ? "selected" : ""}>${esc(agent.name)}${agent.status === "running" ? " · работает" : ""}</option>`
  )).join("");
  const side = `
    <div class="chat-side">
      <div class="chat-side-head">
        <div class="row">
          <select data-change="chat-host" title="Компьютер">${hostsOptions}</select>
          <select data-change="chat-agent" title="Агент" ${agents.length ? "" : "disabled"}>${agentOptions || '<option value="">Нет чат-агентов</option>'}</select>
        </div>
        <div class="row">
          <button class="btn small primary grow" type="button" data-action="new-chat-open" ${!host || !S.chatAgentId ? "disabled" : ""}>+ Новый чат</button>
          <button class="btn small" type="button" data-action="refresh-chats" ${S.acpState === "open" ? "" : "disabled"} title="Обновить список чатов">↻</button>
        </div>
        <div class="row">
          <span class="pill ${S.acpState === "open" ? "ok" : S.acpState === "connecting" ? "warn" : S.acpState === "error" ? "err" : ""}">
            <span class="dot ${S.acpState === "open" ? "ok" : S.acpState === "error" ? "err" : ""}"></span>
            ${S.acpState === "open" ? "Агент на связи" : S.acpState === "connecting" ? "Подключение…" : S.acpState === "error" ? "Ошибка связи" : S.acpState === "closed" ? "Соединение закрыто" : "Не подключён"}
          </span>
        </div>
      </div>
      <div class="chat-side-list">
        ${!agents.length && host ? '<div class="empty" style="padding:16px 10px"><b>Нет чат-агентов</b>На этом компьютере не найдены харнесы с поддержкой чата.</div>' : chatListHtml()}
      </div>
    </div>`;
  const main = !host
    ? '<div class="empty"><b>Выберите компьютер</b>Список компьютеров пуст или не загружен.</div>'
    : !agents.length
      ? '<div class="empty"><b>Чат недоступен</b>На компьютере «' + esc(host.name) + '» нет агентов с поддержкой чата. Установите DeepSeek Harness, Antigravity, Codex, Claude Code, OpenCode или MultiTool и нажмите «Пересканить» на вкладке «Компьютеры».</div>'
      : roomHtml(host.id);
  return `<div class="chat-layout">${side}${main}</div>`;
}