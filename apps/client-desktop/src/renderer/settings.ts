import { esc, fmtDateTime, originLabel, S } from "./state.ts";

export function renderSettingsView(): string {
  const auth = S.auth;
  const user = auth?.user;
  const profiles = auth?.profiles ?? [];
  const profileRows = profiles.length
    ? profiles.map(profile => `
      <div class="ws-item">
        <span class="dot ${profile.authenticated ? "ok" : ""}"></span>
        <div class="grow">
          <b style="display:block;font-size:12.5px">${esc(profile.displayName || profile.email)}</b>
          <span class="muted small">${esc(profile.email)} · ${esc(originLabel(profile.origin))}${profile.lastUsedAt ? ` · ${esc(fmtDateTime(profile.lastUsedAt))}` : ""}</span>
        </div>
        ${profile.authenticated && (profile.id ?? profile.origin) !== (auth?.activeId ?? auth?.origin) ? `<button class="btn tiny" type="button" data-action="switch-profile" data-origin="${esc(profile.id ?? profile.origin)}">Переключить</button>` : ""}
        <button class="btn tiny danger" type="button" data-action="remove-profile" data-origin="${esc(profile.id ?? profile.origin)}">Удалить</button>
      </div>`).join("")
    : '<div class="muted small">Сохранённых профилей нет.</div>';
  return `
    <div class="card">
      <div class="card-head">
        <div>
          <h2>Аккаунт</h2>
          <p>Подключение к Relay-серверу и сохранённые профили.</p>
        </div>
        <div class="row">
          <button class="btn small" type="button" data-action="guest-modal-open">Гостевые ссылки (24ч)</button>
          <button class="btn small primary" type="button" data-action="open-pairing">+ Добавить компьютер</button>
          <button class="btn small danger" type="button" data-action="logout">Выйти</button>
        </div>
      </div>
      <div class="kv">
        <div class="kv-row"><span>Пользователь</span><span>${esc(user?.displayName || "—")} &lt;${esc(user?.email || "—")}&gt;</span></div>
        <div class="kv-row"><span>Роль</span><span>${esc(user?.role === "admin" ? "Администратор" : "Пользователь")}</span></div>
        <div class="kv-row"><span>Relay-сервер</span><span>${esc(auth?.origin || "—")}</span></div>
        <div class="kv-row"><span>Компьютеров в аккаунте</span><span>${S.hosts.length}</span></div>
      </div>
    </div>

    <div class="card">
      <div class="card-head">
        <div>
          <h2>Сохранённые серверы</h2>
          <p>Сессии хранятся локально в зашифрованном виде (системное хранилище ОС, если доступно).</p>
        </div>
      </div>
      <div class="workspaces-list">${profileRows}</div>
    </div>

    <div class="card">
      <div class="card-head">
        <div>
          <h2>О приложении</h2>
          <p>AgentDeck Desktop — настольный клиент для управления удалёнными агентами через ваш Relay.</p>
        </div>
      </div>
      <div class="kv">
        <div class="kv-row"><span>Версия</span><span>AgentDeck Desktop ${esc(S.boot?.appVersion || "—")}</span></div>
        <div class="kv-row"><span>Платформа</span><span>${esc(S.boot?.platform || "—")}</span></div>
      </div>
      <div class="row" style="margin-top:12px">
        <button class="btn small" type="button" data-action="open-github">GitHub репозиторий</button>
        <button class="btn small" type="button" data-action="open-releases">Установщики AgentDeck Host</button>
      </div>
    </div>`;
}
