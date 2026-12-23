import { agentKindLabel } from "../utils.ts";
import { attachmentPreview } from "./chat.ts";
import { chatAgentsOf, currentHost, esc, fmtDateTime, fmtTime, renderMarkdown, S } from "./state.ts";
import { renderChatTokenEstimate } from "./tokens.ts";

function chatTokenEstimateHtml(): string {
  return renderChatTokenEstimate(S.promptText, S.quota);
}

/** Live-update the token estimate under the composer. */
export function updateChatTokenEstimate(): void {
  const el = document.getElementById("chat-token-estimate");
  if (el) el.innerHTML = chatTokenEstimateHtml();
}

export function projectBaseName(pathOrName?: string | null): string {
  if (!pathOrName) return "";
  const clean = pathOrName.replace(/[\\/]+$/, "");
  const parts = clean.split(/[\\/]/);
  return parts[parts.length - 1] || clean;
}

export function projectMonogram(name?: string | null): string {
  const base = projectBaseName(name).trim();
  if (!base) return "AD";
  const tokens = base.split(/[-_.\s]+/).filter(Boolean);
  if (tokens.length >= 2) {
    return ((tokens[0][0] || "") + (tokens[1][0] || "")).toUpperCase();
  }
  return base.slice(0, 2).toUpperCase();
}

function fmtRelativeShort(iso?: string | null): string {
  if (!iso) return "";
  const ts = new Date(iso).getTime();
  if (Number.isNaN(ts)) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return "сейчас";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}м`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}ч`;
  const days = Math.floor(hours / 24);
  if (days < 14) return `${days}д`;
  return fmtDateTime(iso);
}

export function quotaBadgeHtml(): string {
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
  return `<select id="model-select" class="composer-select" data-change="model-select" data-config-id="${esc(option.id)}" title="Модель агента">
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
        <button class="btn tiny ghost" type="button" data-action="quote-msg" data-idx="${index}">В контекст</button>
        <button class="btn tiny ghost" type="button" data-action="branch-msg" data-idx="${index}">Форк отсюда</button>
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
      <span class="turn-label">${esc(label)}</span>
      <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="transform:rotate(${open ? 90 : 0}deg);transition:transform .15s"><path d="M9 6l6 6-6 6"/></svg>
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

function chatListHtml(hostName: string): string {
  if (S.chatsLoading && !S.chats.length) {
    return '<div class="muted small" style="padding:14px 10px;text-align:center">Загружаем чаты…</div>';
  }
  if (!S.chats.length) {
    return `<div class="empty" style="padding:20px 12px;margin:6px 2px">
      <b>Диалогов пока нет</b>
      ${S.acpState === "open" ? "Нажмите «+», чтобы начать новый диалог в папке проекта." : "Подключение к агенту…"}
    </div>`;
  }
  const q = S.chatSearch.trim().toLowerCase();
  const list = q
    ? S.chats.filter(chat =>
        (chat.title || "").toLowerCase().includes(q)
        || (chat.project || "").toLowerCase().includes(q)
        || (chat.cwd || "").toLowerCase().includes(q)
        || (chat.model || "").toLowerCase().includes(q))
    : S.chats;
  if (!list.length) {
    return '<div class="muted small" style="padding:14px 10px;text-align:center">Ничего не найдено по запросу.</div>';
  }
  return list.map(chat => {
    const projLabel = chat.project || projectBaseName(chat.cwd) || "workspace";
    const monogram = projectMonogram(projLabel);
    const active = S.room?.sessionId === chat.id;
    const badgeModel = chat.model || agentKindLabel(chat.source || "");
    return `
      <div class="chat-item ${active ? "active" : ""}" data-action="open-chat" data-id="${esc(chat.id)}">
        <div class="chat-item-top">
          <span class="proj-badge">${esc(monogram)}</span>
          <span class="chat-item-proj" title="${esc(chat.cwd || projLabel)}">${esc(projLabel)}</span>
          ${chat.updatedAt ? `<span class="chat-item-time" title="${esc(fmtDateTime(chat.updatedAt))}">${esc(fmtRelativeShort(chat.updatedAt))}</span>` : ""}
        </div>
        <div class="chat-item-title-row">
          <span class="chat-item-title">${esc(chat.title || "Без названия")}</span>
          <span class="chat-item-actions">
            <button class="icon-btn sm" type="button" data-action="rename-chat-open" data-id="${esc(chat.id)}" data-title="${esc(chat.title || "")}" title="Переименовать чат">✎</button>
            ${chat.cwd ? `<button class="icon-btn sm" type="button" data-action="rename-project-open" data-path="${esc(chat.cwd)}" data-title="${esc(chat.project || "")}" title="Переименовать проект">⌂</button>` : ""}
          </span>
        </div>
        <div class="chat-item-foot">
          <span class="chat-item-host" title="${esc(hostName)}">
            <svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/></svg>
            ${esc(hostName)}
          </span>
          ${badgeModel ? `<span class="chat-item-model" title="${esc(badgeModel)}">${esc(badgeModel)}</span>` : ""}
        </div>
      </div>`;
  }).join("");
}

function composerHtml(room: import("./state.ts").RoomState): string {
  if (room.readOnly) return "";
  const hasChips = S.notes.length > 0 || S.attachments.length > 0;
  const chipsHtml = hasChips ? `
    <div class="composer-chips">
      ${S.notes.map((note, index) => `
        <span class="note-chip">
          <span>${esc(note.replace(/\s+/g, " ").slice(0, 140))}</span>
          <button class="icon-btn sm" type="button" data-action="remove-note" data-idx="${index}" title="Убрать цитату">×</button>
        </span>`).join("")}
      ${S.attachments.map((file, index) => file.isImage
        ? `<span class="row nowrap" style="gap:3px">${attachmentPreview(file)}<button class="icon-btn sm" type="button" data-action="remove-att" data-idx="${index}">×</button></span>`
        : `<span class="attach-chip">${esc(file.name)} <button class="icon-btn sm" type="button" data-action="remove-att" data-idx="${index}">×</button></span>`).join("")}
    </div>` : "";

  const sendOrStop = S.prompting
    ? `<button class="send-circle stop" type="button" data-action="stop-prompt" title="Остановить генерацию">
        <svg viewBox="0 0 24 24" width="12" height="12" fill="currentColor"><rect x="6" y="6" width="12" height="12" rx="2"/></svg>
      </button>`
    : `<button class="send-circle" type="button" data-action="send-prompt" title="Отправить (Enter)">
        <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5"/><path d="m5 12 7-7 7 7"/></svg>
      </button>`;

  const permLabel = room.autoApprove
    ? "Полный доступ"
    : (room.permissionMode ? room.permissionMode : "С подтверждением");

  return `
    <div class="composer-wrap">
      <div class="composer">
        ${chipsHtml}
        <textarea id="msg-box" rows="2" placeholder="Спросите что угодно… вложения, контекст и команды (Enter — отправить, Shift+Enter — перенос)" ${S.prompting ? "disabled" : ""}>${esc(S.promptText)}</textarea>
        <div class="composer-bar">
          <div class="composer-bar-left">
            <button class="icon-btn" type="button" data-action="attach-files" title="Прикрепить файлы">
              <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48"/></svg>
            </button>
          </div>
          <div class="composer-bar-right">
            ${modelSelectHtml()}
            ${sendOrStop}
          </div>
        </div>
      </div>
      <div class="composer-foot">
        <div class="composer-foot-left">
          ${room.cwd ? `
            <span class="composer-cwd" title="${esc(room.cwd)}">
              <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/></svg>
              <span class="mono">${esc(room.cwd)}</span>
            </span>` : ""}
          <span class="muted" id="chat-token-estimate">${chatTokenEstimateHtml()}</span>
        </div>
        <div class="composer-foot-right">
          ${room.cwd ? `<button class="btn tiny ghost" type="button" data-action="git-modal-open" title="Скрытые чекпоинты, Turn Diff, Worktrees и Pull Request">⑂ Чекпоинты & Git</button>` : ""}
          <button class="btn tiny ghost" type="button" data-action="toggle-auto" title="Переключить автоподтверждение действий агента">
            <span class="dot ${room.autoApprove ? "ok" : ""}"></span>
            ${esc(permLabel)}
          </button>
        </div>
      </div>
    </div>`;
}

function roomHtml(_hostId: string): string {
  const host = currentHost();
  const agent = host?.agents.find(item => item.id === S.chatAgentId);
  if (!S.room) {
    let heroHtml = "";
    if (S.acpState === "connecting") {
      heroHtml = `
        <div class="chat-hero">
          <span class="spin" style="width:20px;height:20px;margin-bottom:12px"></span>
          <h2>Подключаемся к ${esc(agent?.name || "агенту")}…</h2>
          <p>Устанавливаем защищённый ACP-канал через Relay к компьютеру «${esc(host?.name || "")}».</p>
        </div>`;
    } else if (S.acpState === "error" || S.acpState === "closed") {
      heroHtml = `
        <div class="chat-hero">
          <h2>${S.acpState === "error" ? "Не удалось подключиться" : "Соединение закрыто"}</h2>
          <p>${esc(S.acpError || "Проверьте, что компьютер в сети, и переподключитесь.")}</p>
          <div class="chat-hero-chips">
            <button class="btn small primary" type="button" data-action="reconnect-chat">Переподключить</button>
          </div>
        </div>`;
    } else {
      const recentChips = S.chats.slice(0, 3).map(chat => `
        <button class="btn small" type="button" data-action="open-chat" data-id="${esc(chat.id)}">
          <span class="proj-badge">${esc(projectMonogram(chat.project || chat.cwd))}</span>
          ${esc((chat.title || "Диалог").slice(0, 34))}
        </button>`).join("");
      heroHtml = `
        <div class="chat-hero">
          <h2>Что построим с ${esc(agent?.name || "агентом")}?</h2>
          <p>Выберите существующий поток слева или откройте новый диалог в рабочей папке.</p>
          <div class="chat-hero-chips">
            <button class="btn small primary" type="button" data-action="new-chat-open" ${!host || !S.chatAgentId ? "disabled" : ""}>+ Новый чат</button>
            ${recentChips}
          </div>
        </div>`;
    }
    return `<div class="chat-main">
      ${S.chatError ? `<div class="chat-banners"><div class="error-box" style="margin-top:12px">${esc(S.chatError)}</div></div>` : ""}
      <div class="chat-messages is-empty" id="chat-messages">${heroHtml}</div>
    </div>`;
  }

  const room = S.room;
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

  const banners = [
    S.chatError ? `<div class="error-box" style="margin-top:10px;margin-bottom:0">${esc(S.chatError)}</div>` : "",
    readOnly,
    quotaWarning,
    autoContinueHtml(),
    approvalsHtml(),
  ].filter(Boolean).join("");

  const projName = projectBaseName(room.cwd) || room.title || "проекте";
  const isEmpty = S.items.length === 0;
  const messages = isEmpty
    ? `<div class="chat-hero">
        <h2>Что создадим в ${esc(projName)}?</h2>
        <p>${esc(agent?.name || "Агент")} на компьютере «${esc(host?.name || "")}» готов к работе${S.roomLoading ? " · обновляем…" : ""}.</p>
      </div>`
    : `${S.roomLoading ? '<div class="muted small">Обновляем диалог…</div>' : ""}${groupsHtml(S.items, 0)}`;

  return `<div class="chat-main">
    ${banners ? `<div class="chat-banners">${banners}</div>` : ""}
    <div class="chat-messages ${isEmpty ? "is-empty" : ""}" id="chat-messages">${messages}</div>
    ${composerHtml(room)}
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
    return `<div style="padding:28px"><div class="empty"><b>Нет компьютеров</b>Сначала добавьте компьютер на вкладке «Компьютеры».<div style="margin-top:14px"><button class="btn small primary" type="button" data-action="open-pairing">+ Добавить компьютер</button></div></div></div>`;
  }
  const host = currentHost();
  const hostsOptions = S.hosts.map(item => (
    `<option value="${esc(item.id)}" ${item.id === S.chatHostId ? "selected" : ""}>${esc(item.name)}${item.online ? "" : " (офлайн)"}</option>`
  )).join("");
  const agents = chatAgentsOf(host);
  const agentOptions = agents.map(agent => (
    `<option value="${esc(agent.id)}" ${agent.id === S.chatAgentId ? "selected" : ""}>${esc(agent.name)}${agent.status === "running" ? " · активен" : ""}</option>`
  )).join("");

  const side = `
    <div class="chat-side">
      <div class="chat-side-head">
        <div class="chat-search-row">
          <div class="chat-search-wrap">
            <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg>
            <input id="chat-search" type="search" placeholder="Поиск диалогов…" value="${esc(S.chatSearch)}" spellcheck="false" autocomplete="off">
          </div>
          <button class="icon-btn" type="button" data-action="refresh-chats" ${S.acpState === "open" ? "" : "disabled"} title="Обновить список чатов">
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/></svg>
          </button>
          <button class="icon-btn" type="button" data-action="new-chat-open" ${!host || !S.chatAgentId ? "disabled" : ""} title="Новый чат">
            <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>
          </button>
        </div>
        <div class="chat-selectors">
          <select data-change="chat-host" title="Компьютер">${hostsOptions}</select>
          <select data-change="chat-agent" title="Агент (харнес)" ${agents.length ? "" : "disabled"}>${agentOptions || '<option value="">Нет чат-агентов</option>'}</select>
        </div>
      </div>
      <div class="chat-side-list">
        ${!agents.length && host ? '<div class="empty" style="padding:16px 10px"><b>Нет чат-агентов</b>На этом компьютере не найдены харнесы с поддержкой чата.</div>' : chatListHtml(host?.name || "")}
      </div>
    </div>`;

  const main = !host
    ? '<div class="chat-main"><div class="chat-messages is-empty"><div class="empty" style="max-width:440px"><b>Выберите компьютер</b>Список компьютеров пуст или не загружен.</div></div></div>'
    : !agents.length
      ? '<div class="chat-main"><div class="chat-messages is-empty"><div class="empty" style="max-width:480px"><b>Чат недоступен</b>На компьютере «' + esc(host.name) + '» нет агентов с поддержкой чата. Установите DeepSeek Harness, Antigravity, Codex, Claude Code, OpenCode или MultiTool и нажмите «Пересканить» на вкладке «Компьютеры».</div></div></div>'
      : roomHtml(host.id);
  return `<div class="chat-layout">${side}${main}</div>`;
}
