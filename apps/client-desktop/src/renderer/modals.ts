import { esc, fmtDateTime, S } from "./state.ts";
import { gitModalHtml, guestModalHtml, handoffModalHtml, portsModalHtml } from "./devtools.ts";
import {
  createRoomModalHtml, roomInviteModalHtml, roomKnowledgeModalHtml, roomRenameModalHtml, roomTaskModalHtml, roomTeamModalHtml,
} from "./rooms.ts";

function pairingCommand(tab: string): { hint: string; value: string } {
  const modal = S.pairingModal;
  if (!modal) return { hint: "", value: "" };
  const origin = modal.origin;
  const code = modal.code;
  if (tab === "linux") {
    return {
      hint: "Выполните команду в терминале Debian/Ubuntu (Node.js и systemd настроятся автоматически):",
      value: `curl -fsSL ${origin}/download/install-linux.sh | bash -s -- --code ${code} --relay ${origin}`,
    };
  }
  if (tab === "windows") {
    return {
      hint: "Выполните команду в PowerShell на Windows (права администратора не нужны):",
      value: `irm ${origin}/download/install-windows.ps1 -OutFile $env:TEMP\\install-agentdeck.ps1; powershell -ExecutionPolicy Bypass -File $env:TEMP\\install-agentdeck.ps1 -Code ${code} -Relay ${origin}`,
    };
  }
  if (tab === "macoscli") {
    return {
      hint: "Если нужен CLI-режим на macOS из репозитория:",
      value: modal.hostCommandHint || `agentdeck-host pair ${code} --relay ${origin}`,
    };
  }
  const deepLink = `agentdeck://pair?relay=${encodeURIComponent(origin)}&code=${encodeURIComponent(code)}`;
  return {
    hint: "Скачайте AgentDeck Host для macOS, Windows или Linux из GitHub Releases. Введите код в окне привязки или откройте ссылку ниже — приложение подставит Relay и код автоматически.",
    value: deepLink,
  };
}

function pairingModalHtml(): string {
  const modal = S.pairingModal;
  if (!modal) return "";
  const { hint, value } = pairingCommand(modal.tab);
  const tabs: Array<[string, string]> = [
    ["app", "Приложение"], ["linux", "Linux"], ["windows", "Windows"], ["macoscli", "macOS CLI"],
  ];
  return `
    <div class="modal-backdrop">
      <div class="modal">
        <div class="modal-head">
          <div>
            <h2>Подключение компьютера</h2>
            <p>Введите код в AgentDeck Host или выполните команду на компьютере, где установлены харнесы.</p>
          </div>
          <button class="icon-btn" type="button" data-action="close-modal" title="Закрыть">×</button>
        </div>
        <div class="code-big">${esc(modal.code)}</div>
        <div class="row" style="justify-content:center;margin-bottom:12px">
          <span class="muted small">Действует до ${esc(fmtDateTime(modal.expiresAt))}</span>
          <button class="btn tiny" type="button" data-action="copy-text" data-copy-id="pairing-value">Копировать</button>
        </div>
        <div class="tabs" style="margin:0 auto 12px">
          ${tabs.map(([id, label]) => `<button type="button" class="${modal.tab === id ? "active" : ""}" data-action="pairing-tab" data-tab="${id}">${label}</button>`).join("")}
        </div>
        <div class="info-box" style="margin-bottom:10px">${esc(hint)}</div>
        <pre class="code-block" id="pairing-value">${esc(value)}</pre>
        <div class="modal-actions">
          <button class="btn small" type="button" data-action="open-releases">Скачать AgentDeck Host</button>
          <button class="btn small primary" type="button" data-action="close-modal">Готово</button>
        </div>
      </div>
    </div>`;
}

function workspacesModalHtml(): string {
  const modal = S.workspacesModal;
  if (!modal) return "";
  const items = modal.list.length
    ? modal.list.map(path => `
      <div class="ws-item">
        <span class="path" title="${esc(path)}">${esc(path)}</span>
        <button class="icon-btn" type="button" data-action="ws-remove" data-path="${esc(path)}" title="Убрать папку" ${modal.list.length <= 1 || modal.busy ? "disabled" : ""}>×</button>
      </div>`).join("")
    : '<div class="muted small">Нет разрешённых папок.</div>';
  const browse = modal.browse;
  const entries = browse?.entries?.length
    ? browse.entries.map(entry => `
      <div class="browse-item">
        <span style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(entry.name)}</span>
        <div class="row" style="gap:4px">
          <button class="btn tiny" type="button" data-action="ws-browse" data-path="${esc(entry.path)}">Открыть</button>
          <button class="btn tiny" type="button" data-action="ws-add-path" data-path="${esc(entry.path)}" ${modal.busy ? "disabled" : ""}>+</button>
        </div>
      </div>`).join("")
    : '<div class="muted small">Папок нет.</div>';
  return `
    <div class="modal-backdrop">
      <div class="modal wide">
        <div class="modal-head">
          <div>
            <h2>Разрешённые папки · ${esc(modal.hostName)}</h2>
            <p>Агенты на этом компьютере могут открывать только перечисленные каталоги.</p>
          </div>
          <button class="icon-btn" type="button" data-action="close-modal" title="Закрыть">×</button>
        </div>
        ${modal.error ? `<div class="error-box">${esc(modal.error)}</div>` : ""}
        ${modal.loading ? '<div class="muted small" style="padding:8px 0">Загружаем папки…</div>' : `
          <div class="card-head" style="margin-bottom:8px">
            <div><h2 style="font-size:13px">Текущие папки</h2></div>
            <button class="btn tiny" type="button" data-action="ws-refresh" ${modal.busy ? "disabled" : ""}>Обновить</button>
          </div>
          <div class="workspaces-list">${items}</div>
          <div class="row" style="margin-top:10px">
            <input id="ws-manual" class="grow" type="text" placeholder="/абсолютный/путь/на/компьютере" value="${esc(modal.manual)}" spellcheck="false">
            <button class="btn small" type="button" data-action="ws-add-manual" ${modal.busy ? "disabled" : ""}>Добавить</button>
          </div>
          <div style="margin-top:16px;padding-top:14px;border-top:1px solid var(--border)">
            <div class="row between" style="margin-bottom:8px">
              <b style="font-size:13px">Папки на компьютере</b>
              <div class="row">
                ${browse?.parent ? `<button class="btn tiny" type="button" data-action="ws-browse" data-path="${esc(browse.parent)}">↑ Наверх</button>` : ""}
                <button class="btn tiny" type="button" data-action="ws-browse" data-path="${esc(browse?.path || "")}" ${!browse ? "disabled" : ""}>↻</button>
              </div>
            </div>
            <div class="info-box mono" style="margin-bottom:8px;word-break:break-all">${esc(browse?.path || modal.list[0] || "—")}</div>
            ${browse ? `<button class="btn small" type="button" data-action="ws-add-current" ${modal.busy ? "disabled" : ""}>+ Добавить эту папку</button>` : ""}
            <div class="browse-list">${browse ? entries : '<div class="muted small">Не удалось загрузить список папок.</div>'}</div>
          </div>`}
        <div class="modal-actions"><button class="btn small primary" type="button" data-action="close-modal">Готово</button></div>
      </div>
    </div>`;
}

function logsModalHtml(): string {
  const modal = S.logsModal;
  if (!modal) return "";
  const text = modal.data?.lines?.length ? modal.data.lines.join("\n") : "Журнал пуст или ещё не создан.";
  return `
    <div class="modal-backdrop">
      <div class="modal wide">
        <div class="modal-head">
          <div>
            <h2>Журнал · ${esc(modal.hostName)}</h2>
            <p>${modal.data?.path ? esc(modal.data.path) : "Файл logs/host.log на компьютере"}</p>
          </div>
          <button class="icon-btn" type="button" data-action="close-modal" title="Закрыть">×</button>
        </div>
        ${modal.error ? `<div class="error-box">${esc(modal.error)}</div>` : ""}
        ${modal.loading ? '<div class="muted small" style="padding:8px 0">Загружаем журнал…</div>' : `<pre class="task-log" id="logs-modal-text">${esc(text)}</pre>`}
        <div class="modal-actions">
          <button class="btn small" type="button" data-action="logs-copy" ${!modal.data ? "disabled" : ""}>Копировать</button>
          <button class="btn small" type="button" data-action="logs-refresh" ${modal.loading ? "disabled" : ""}>Обновить</button>
          <button class="btn small primary" type="button" data-action="close-modal">Закрыть</button>
        </div>
      </div>
    </div>`;
}

function renameModalHtml(): string {
  const modal = S.renameModal;
  if (!modal) return "";
  return `
    <div class="modal-backdrop">
      <form class="modal" data-form="rename">
        <div class="modal-head">
          <div><h2>Переименовать компьютер</h2><p>Новое имя появится в списке хостов на всех устройствах.</p></div>
          <button class="icon-btn" type="button" data-action="close-modal" title="Закрыть">×</button>
        </div>
        <label class="field">
          <span>Имя компьютера</span>
          <input id="rename-input" type="text" maxlength="120" value="${esc(modal.name)}" spellcheck="false">
        </label>
        ${modal.error ? `<div class="error-box">${esc(modal.error)}</div>` : ""}
        <div class="modal-actions">
          <button class="btn small" type="button" data-action="close-modal">Отмена</button>
          <button class="btn small primary" type="submit" ${modal.busy ? "disabled" : ""}>${modal.busy ? "Сохраняем…" : "Сохранить"}</button>
        </div>
      </form>
    </div>`;
}

function deleteModalHtml(): string {
  const modal = S.deleteModal;
  if (!modal) return "";
  return `
    <div class="modal-backdrop">
      <div class="modal">
        <div class="modal-head">
          <div><h2>Удалить компьютер?</h2><p>Хост «${esc(modal.name)}» будет отвязан от аккаунта, туннель закроется.</p></div>
          <button class="icon-btn" type="button" data-action="close-modal" title="Закрыть">×</button>
        </div>
        <div class="info-box">Чтобы снова подключить этот компьютер, понадобится новый код привязки. Локальные данные на компьютере не удаляются.</div>
        ${modal.error ? `<div class="error-box" style="margin-top:10px">${esc(modal.error)}</div>` : ""}
        <div class="modal-actions">
          <button class="btn small" type="button" data-action="close-modal">Отмена</button>
          <button class="btn small danger" type="button" data-action="delete-confirm" ${modal.busy ? "disabled" : ""}>${modal.busy ? "Удаляем…" : "Удалить"}</button>
        </div>
      </div>
    </div>`;
}

function deleteAgentModalHtml(): string {
  const modal = S.deleteAgentModal;
  if (!modal) return "";
  return `
    <div class="modal-backdrop">
      <div class="modal">
        <div class="modal-head">
          <div><h2>Удалить агента?</h2><p>Агент «${esc(modal.name)}» будет удалён с компьютера в конфигурации AgentDeck.</p></div>
          <button class="icon-btn" type="button" data-action="close-modal" title="Закрыть">×</button>
        </div>
        ${modal.error ? `<div class="error-box">${esc(modal.error)}</div>` : ""}
        <div class="modal-actions">
          <button class="btn small" type="button" data-action="close-modal">Отмена</button>
          <button class="btn small danger" type="button" data-action="delete-agent-confirm" ${modal.busy ? "disabled" : ""}>${modal.busy ? "Удаляем…" : "Удалить"}</button>
        </div>
      </div>
    </div>`;
}

function newChatModalHtml(): string {
  const modal = S.newChatModal;
  if (!modal) return "";
  return `
    <div class="modal-backdrop">
      <form class="modal" data-form="newchat">
        <div class="modal-head">
          <div><h2>Новый чат</h2><p>Выберите рабочую папку на удалённом компьютере.</p></div>
          <button class="icon-btn" type="button" data-action="close-modal" title="Закрыть">×</button>
        </div>
        <label class="field">
          <span>Папка проекта</span>
          <input id="newchat-cwd" type="text" list="newchat-cwd-list" placeholder="/путь/на/компьютере" value="${esc(modal.cwd)}" spellcheck="false">
          <datalist id="newchat-cwd-list">${modal.options.map(path => `<option value="${esc(path)}"></option>`).join("")}</datalist>
        </label>
        ${modal.options.length ? `<div class="row" style="margin-bottom:12px">${modal.options.slice(0, 8).map(path => `<button class="btn tiny" type="button" data-action="newchat-pick-cwd" data-path="${esc(path)}">${esc(path.length > 38 ? "…" + path.slice(-36) : path)}</button>`).join("")}</div>` : ""}
        ${modal.error ? `<div class="error-box">${esc(modal.error)}</div>` : ""}
        <div class="modal-actions">
          <button class="btn small" type="button" data-action="close-modal">Отмена</button>
          <button class="btn small primary" type="submit" ${modal.busy ? "disabled" : ""}>${modal.busy ? "Создаём…" : "Создать чат"}</button>
        </div>
      </form>
    </div>`;
}

function addAgentModalHtml(): string {
  const modal = S.addAgentModal;
  if (!modal) return "";
  return `
    <div class="modal-backdrop">
      <form class="modal" data-form="add-agent">
        <div class="modal-head">
          <div><h2>Свой агент · ${esc(modal.hostName)}</h2><p>Добавьте произвольную команду как CLI-агента на этом компьютере.</p></div>
          <button class="icon-btn" type="button" data-action="close-modal" title="Закрыть">×</button>
        </div>
        <label class="field"><span>Название</span><input id="agent-name" type="text" value="${esc(modal.name)}" placeholder="Например, Мой агент" spellcheck="false"></label>
        <div class="row" style="margin-bottom:14px">
          <label class="field grow" style="margin:0"><span>Тип</span>
            <select id="agent-kind">
              <option value="exec" ${modal.kind === "exec" ? "selected" : ""}>CLI-агент (задачи)</option>
              <option value="acp" ${modal.kind === "acp" ? "selected" : ""}>ACP-агент (чат)</option>
            </select>
          </label>
          <label class="field grow" style="margin:0"><span>Команда</span><input id="agent-command" type="text" value="${esc(modal.command)}" placeholder="например, codex" spellcheck="false"></label>
        </div>
        <label class="field"><span>Аргументы (по одному на строку)</span><textarea id="agent-args" rows="3" spellcheck="false">${esc(modal.args)}</textarea></label>
        <label class="field"><span>Рабочая папка (необязательно)</span><input id="agent-cwd" type="text" value="${esc(modal.cwd)}" placeholder="/путь/на/компьютере" spellcheck="false"></label>
        ${modal.error ? `<div class="error-box">${esc(modal.error)}</div>` : ""}
        <div class="modal-actions">
          <button class="btn small" type="button" data-action="close-modal">Отмена</button>
          <button class="btn small primary" type="submit" ${modal.busy ? "disabled" : ""}>${modal.busy ? "Добавляем…" : "Добавить агента"}</button>
        </div>
      </form>
    </div>`;
}

function labelRenameModalHtml(): string {
  const modal = S.labelRenameModal;
  if (!modal) return "";
  const heading = modal.targetType === "project" ? "Переименовать проект" : "Переименовать чат";
  const hint = modal.targetType === "project"
    ? "Оставьте поле пустым, чтобы сбросить название к имени папки."
    : "Оставьте поле пустым, чтобы вернуть исходное название из харнеса.";
  return `
    <div class="modal-backdrop">
      <form class="modal" data-form="label-rename">
        <div class="modal-head">
          <div>
            <h2>${heading}</h2>
            <p>${hint}</p>
          </div>
          <button class="icon-btn" type="button" data-action="close-modal" title="Закрыть">×</button>
        </div>
        <label class="field"><span>Название</span><input id="label-rename-input" data-input="label-rename-input" type="text" value="${esc(modal.title)}" placeholder="Новое название" spellcheck="false" autofocus></label>
        ${modal.error ? `<div class="error-box">${esc(modal.error)}</div>` : ""}
        <div class="modal-actions">
          <button class="btn small" type="button" data-action="close-modal">Отмена</button>
          <button class="btn small primary" type="submit" ${modal.busy ? "disabled" : ""}>${modal.busy ? "Сохраняем…" : "Сохранить"}</button>
        </div>
      </form>
    </div>`;
}

export function renderModal(): void {
  const root = document.getElementById("modal-root");
  if (!root) return;
  let html = "";
  if (S.pairingModal) html = pairingModalHtml();
  else if (S.workspacesModal) html = workspacesModalHtml();
  else if (S.logsModal) html = logsModalHtml();
  else if (S.renameModal) html = renameModalHtml();
  else if (S.deleteModal) html = deleteModalHtml();
  else if (S.deleteAgentModal) html = deleteAgentModalHtml();
  else if (S.newChatModal) html = newChatModalHtml();
  else if (S.addAgentModal) html = addAgentModalHtml();
  else if (S.labelRenameModal) html = labelRenameModalHtml();
  else if (S.createRoomModal) html = createRoomModalHtml();
  else if (S.roomInviteModal) html = roomInviteModalHtml();
  else if (S.roomTaskModal) html = roomTaskModalHtml();
  else if (S.roomRenameModal) html = roomRenameModalHtml();
  else if (S.roomKnowledgeModal) html = roomKnowledgeModalHtml();
  else if (S.roomTeamModal) html = roomTeamModalHtml();
  else if (S.portsModal) html = portsModalHtml();
  else if (S.gitModal) html = gitModalHtml();
  else if (S.handoffModal) html = handoffModalHtml();
  else if (S.guestModal) html = guestModalHtml();
  root.innerHTML = html;
}

export function closeModal(): void {
  S.pairingModal = null;
  S.workspacesModal = null;
  S.logsModal = null;
  S.renameModal = null;
  S.deleteModal = null;
  S.deleteAgentModal = null;
  S.newChatModal = null;
  S.addAgentModal = null;
  S.labelRenameModal = null;
  S.createRoomModal = null;
  S.roomInviteModal = null;
  S.roomTaskModal = null;
  S.roomRenameModal = null;
  S.roomKnowledgeModal = null;
  S.roomTeamModal = null;
  S.portsModal = null;
  S.gitModal = null;
  S.handoffModal = null;
  S.guestModal = null;
  renderModal();
}
