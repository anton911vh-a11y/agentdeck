import type { AuthState, ProfileSummary } from "../shared.ts";
import { api, esc, fmtDateTime, friendlyError, hooks, originLabel, S, showToast } from "./state.ts";

export function resetClientData(): void {
  S.hosts = [];
  S.hostsLoading = false;
  S.hostsError = "";
  S.chatHostId = "";
  S.chatAgentId = "";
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
  S.acpState = "idle";
  S.acpHostId = "";
  S.acpAgentId = "";
  S.acpError = "";
  S.chatError = "";
  S.task = null;
  S.taskLog = "";
  S.taskPrompt = "";
  S.taskCwd = "";
  S.taskError = "";
  S.taskConnectionError = "";
  S.taskStreaming = false;
  S.taskCreating = false;
  S.taskHistory = [];
  S.pairingModal = null;
  S.workspacesModal = null;
  S.logsModal = null;
  S.renameModal = null;
  S.deleteModal = null;
  S.deleteAgentModal = null;
  S.newChatModal = null;
  S.addAgentModal = null;
  S.portsModal = null;
  S.gitModal = null;
  S.handoffModal = null;
  S.guestModal = null;
}

export function applyAuthState(next: AuthState): void {
  S.auth = next;
  if (next.origin) {
    S.authOrigin = next.origin;
    const profile = next.profiles.find(item => (item.id ?? item.origin) === (next.activeId ?? next.origin));
    if (profile?.email) S.authEmail = profile.email;
  }
}

function profilesHtml(profiles: ProfileSummary[]): string {
  if (!profiles.length) return "";
  return `
    <div class="auth-profiles">
      ${profiles.map(profile => `
        <div class="auth-profile-row">
          <span class="dot ${profile.authenticated ? "ok" : ""}"></span>
          <div class="grow">
            <b>${esc(profile.displayName || profile.email)}</b>
            <small>${esc(profile.email)} · ${esc(originLabel(profile.origin))}</small>
          </div>
          ${profile.authenticated ? `<button class="btn tiny" type="button" data-action="switch-profile" data-origin="${esc(profile.id ?? profile.origin)}">Войти</button>` : `<button class="btn tiny" type="button" data-action="prefill-profile" data-origin="${esc(profile.id ?? profile.origin)}">Выбрать</button>`}
          <button class="icon-btn" type="button" data-action="remove-profile" data-origin="${esc(profile.id ?? profile.origin)}" title="Удалить профиль">×</button>
        </div>`).join("")}
    </div>`;
}

export function renderAuth(): string {
  const auth = S.auth;
  const profiles = auth?.profiles ?? [];
  const register = S.authMode === "register";
  const healthHtml = S.authHealth
    ? `<div class="ok-box">Relay доступен: ${esc(S.authHealth.name)} · версия ${esc(S.authHealth.appVersion || S.authHealth.version)}</div>`
    : S.authHealthError
      ? `<div class="error-box">${esc(S.authHealthError)}</div>`
      : "";
  return `
    <div class="auth-wrap">
      <div class="auth-card">
        <div class="auth-side">
          <div class="brand">
            <span class="logo">
              <svg viewBox="0 0 32 32" width="20" height="20"><circle cx="16" cy="9.5" r="2.8" fill="#fff"/><circle cx="9" cy="21.5" r="2.8" fill="#fff"/><circle cx="23" cy="21.5" r="2.8" fill="#fff"/><path d="M15 11.6 10 19.4M17 11.6l5 7.8M11.6 21.5h8.8" stroke="#fff" stroke-width="1.8" stroke-linecap="round"/></svg>
            </span>
            <span>AgentDeck <b>Desktop</b></span>
          </div>
          <h1>Управляйте своими агентами с любого компьютера</h1>
          <p>Настольный клиент подключается к вашему Relay-серверу и работает с хостами так же, как Android-приложение: чаты с харнесами, разрешения, вложения, задачи и Web UI — всё с большого экрана.</p>
          <ul>
            <li>Все компьютеры и их агенты в одном окне</li>
            <li>Потоковые чаты с DeepSeek Harness, Codex, Claude Code и Antigravity</li>
            <li>Запросы разрешений, модели, вложения и форк диалогов</li>
            <li>Полноценный Web UI хоста в отдельном окне</li>
          </ul>
          <div class="muted small" style="margin-top:auto;padding-top:20px">Версия приложения: ${esc(S.boot?.appVersion ?? "—")}</div>
        </div>
        <form class="auth-form" data-form="auth">
          <h2>${register ? "Создать аккаунт" : "Вход в AgentDeck"}</h2>
          <div class="sub">Укажите адрес своего Relay-сервера и данные аккаунта.</div>
          ${profilesHtml(profiles)}
          <div class="tabs">
            <button type="button" class="${!register ? "active" : ""}" data-action="auth-mode" data-mode="login">Вход</button>
            <button type="button" class="${register ? "active" : ""}" data-action="auth-mode" data-mode="register">Регистрация</button>
          </div>
          <label class="field">
            <span>Адрес Relay-сервера</span>
            <input id="auth-origin" type="url" placeholder="https://relay.example.com:8444" spellcheck="false" value="${esc(S.authOrigin)}">
          </label>
          <div class="row" style="margin:-6px 0 14px">
            <button type="button" class="btn small" data-action="auth-health" ${S.authHealthBusy ? "disabled" : ""}>
              ${S.authHealthBusy ? '<span class="spin"></span>' : ""} Проверить сервер
            </button>
          </div>
          <label class="field">
            <span>Email</span>
            <input id="auth-email" type="email" placeholder="you@example.com" spellcheck="false" autocomplete="username" value="${esc(S.authEmail)}">
          </label>
          <label class="field">
            <span>Пароль</span>
            <input id="auth-password" type="password" placeholder="Минимум 8 символов" autocomplete="${register ? "new-password" : "current-password"}" value="${esc(S.authPassword)}">
          </label>
          ${register ? `
          <label class="field">
            <span>Имя (необязательно)</span>
            <input id="auth-name" type="text" placeholder="Как к вам обращаться" value="${esc(S.authDisplayName)}">
          </label>` : ""}
          ${healthHtml}
          ${S.authError ? `<div class="error-box">${esc(S.authError)}</div>` : ""}
          <button class="btn primary" type="submit" style="padding:11px 16px" ${S.authBusy ? "disabled" : ""}>
            ${S.authBusy ? '<span class="spin"></span>' : ""} ${register ? "Зарегистрироваться" : "Войти"}
          </button>
        </form>
      </div>
    </div>`;
}

export async function submitAuth(register: boolean): Promise<void> {
  if (S.authBusy) return;
  S.authBusy = true;
  S.authError = "";
  hooks.render();
  try {
    const auth = await api.login({
      origin: S.authOrigin,
      email: S.authEmail,
      password: S.authPassword,
      displayName: S.authDisplayName || undefined,
      register,
    });
    applyAuthState(auth);
    S.authBusy = false;
    S.authPassword = "";
    S.authError = "";
    if (auth.authenticated) await hooks.enterApp();
    else hooks.render();
  } catch (error) {
    S.authBusy = false;
    S.authError = friendlyError(error);
    hooks.render();
  }
}

export async function checkServerHealth(): Promise<void> {
  if (S.authHealthBusy) return;
  S.authHealthBusy = true;
  S.authHealth = null;
  S.authHealthError = "";
  hooks.render();
  try {
    S.authHealth = await api.serverHealth(S.authOrigin);
  } catch (error) {
    S.authHealthError = friendlyError(error);
  } finally {
    S.authHealthBusy = false;
    hooks.render();
  }
}

export async function switchProfile(origin: string): Promise<void> {
  if (S.authBusy) return;
  S.authBusy = true;
  S.authError = "";
  hooks.render();
  try {
    const auth = await api.switchProfile(origin);
    applyAuthState(auth);
    S.authBusy = false;
    if (auth.authenticated) {
      await hooks.enterApp();
    } else {
      S.authMode = "login";
      hooks.render();
    }
  } catch (error) {
    S.authBusy = false;
    S.authError = friendlyError(error);
    hooks.render();
  }
}

export function prefillProfile(origin: string): void {
  const profile = S.auth?.profiles.find(item => (item.id ?? item.origin) === origin);
  if (!profile) return;
  S.authOrigin = profile.origin;
  S.authEmail = profile.email;
  S.authError = "";
  S.authMode = "login";
  hooks.render();
}

export async function removeProfile(origin: string): Promise<void> {
  try {
    const auth = await api.removeProfile(origin);
    applyAuthState(auth);
    if (S.authOrigin === origin) {
      S.authOrigin = auth.origin || "";
    }
    hooks.render();
  } catch (error) {
    showToast(friendlyError(error), true);
  }
}

export async function logout(): Promise<void> {
  try {
    const auth = await api.logout();
    resetClientData();
    applyAuthState(auth);
    S.view = "hosts";
    hooks.render();
  } catch (error) {
    showToast(friendlyError(error), true);
  }
}

export function sessionInfoLine(): string {
  const auth = S.auth;
  if (!auth?.user) return "";
  return `${auth.user.displayName || auth.user.email} · ${originLabel(auth.origin)}`;
}

export function profileLastUsed(profile: ProfileSummary): string {
  return fmtDateTime(profile.lastUsedAt);
}
