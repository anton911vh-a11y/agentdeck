import type { ActionResult, AgentDeckBridge, AgentView, DesktopState } from "../shared.ts";

interface TauriGlobal {
  core?: { invoke: <T = unknown>(cmd: string, args?: Record<string, unknown>) => Promise<T> };
  event?: { listen: <T = unknown>(event: string, cb: (e: { payload: T }) => void) => Promise<() => void> };
}

declare global {
  interface Window { agentdeck?: AgentDeckBridge; __TAURI__?: TauriGlobal }
}

function createBridge(): AgentDeckBridge {
  if (window.agentdeck) return window.agentdeck;
  const tauri = window.__TAURI__;
  if (tauri?.core?.invoke) {
    const invoke = tauri.core.invoke;
    const listen = <T>(name: string, cb: (payload: T) => void) => {
      let unlisten: (() => void) | undefined;
      void tauri.event?.listen<T>(name, e => cb(e.payload)).then(fn => { unlisten = fn; });
      return () => { unlisten?.(); };
    };
    return {
      getState: () => invoke<DesktopState>("state_get"),
      onState: cb => listen<DesktopState>("state", cb),
      onNavigate: cb => listen<string>("navigate", cb),
      pair: input => invoke<ActionResult>("host_pair", { input }),
      unpair: () => invoke<ActionResult>("host_unpair"),
      rescan: () => invoke<ActionResult>("host_rescan"),
      updateHostName: name => invoke<ActionResult>("host_rename", { name }),
      addWorkspace: () => Promise.resolve({ ok: false, error: "Добавление папки через диалог пока доступно в Electron-версии" }),
      removeWorkspace: path => invoke<ActionResult>("workspace_remove", { path }),
      updateSettings: settings => invoke<ActionResult>("settings_update", { settings }),
      clearDeepLink: () => Promise.resolve({ ok: true }),
      openLogsFolder: () => invoke<ActionResult>("logs_open_folder"),
      copyText: text => navigator.clipboard?.writeText(text).then(() => ({ ok: true }), () => ({ ok: false, error: "Clipboard unavailable" })) ?? Promise.resolve({ ok: false }),
      openExternal: url => invoke<ActionResult>("app_open_external", { url }),
      quit: () => invoke<void>("app_quit"),
    };
  }
  throw new Error("AgentDeck desktop bridge is unavailable");
}

const api = createBridge();
const byId = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

let state: DesktopState | null = null;
let currentView: "dashboard" | "logs" | "settings" = "dashboard";
let localPairing = false;
let pairError = "";
let confirmUnpair = false;
let autoPairKey = "";
let toastTimer: number | undefined;
const htmlCache = new WeakMap<HTMLElement, string>();

function esc(value: unknown): string {
  return String(value ?? "").replace(/[&<>"']/g, char => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char]!
  ));
}

function setHtml(element: HTMLElement, html: string): void {
  if (htmlCache.get(element) === html) return;
  htmlCache.set(element, html);
  element.innerHTML = html;
}

function setText(element: HTMLElement, text: string): void {
  if (element.textContent !== text) element.textContent = text;
}

function platformLabel(platform: string): string {
  if (platform === "darwin") return "macOS";
  if (platform === "win32") return "Windows";
  if (platform === "linux") return "Linux";
  return platform;
}

function relayHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

function formatDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString("ru-RU", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}

function statusInfo(current: DesktopState): { label: string; sub: string; tone: "ok" | "warn" | "bad" | "idle" } {
  const tunnel = current.daemon.tunnel;
  const relay = current.config?.relayUrl ?? "";
  const service = current.daemon.running && !current.daemon.owned ? " (системная служба)" : "";
  if (tunnel === "online") {
    return {
      label: "Компьютер в сети",
      sub: `Туннель активен: ${relay}${service}. Телефон и Web-интерфейс могут управлять агентами.`,
      tone: "ok",
    };
  }
  if (tunnel === "connecting" || tunnel === "starting") {
    return {
      label: "Подключение к Relay…",
      sub: `Устанавливаем исходящий WSS-туннель к ${relay}${service}`,
      tone: "warn",
    };
  }
  if (tunnel === "offline") {
    return {
      label: "Нет связи с Relay",
      sub: "Проверьте интернет и доступность Relay-сервера. Переподключение выполняется автоматически.",
      tone: "bad",
    };
  }
  return {
    label: "Демон остановлен",
    sub: current.daemon.error || "Фоновый процесс не запущен. Нажмите «Пересканировать» или перезапустите приложение.",
    tone: "bad",
  };
}

function agentStatusLabel(status: string): string {
  if (status === "running") return "работает";
  if (status === "starting") return "запускается";
  if (status === "error") return "ошибка";
  return "остановлен";
}

function capabilityLabels(agent: AgentView): string[] {
  const caps = agent.capabilities ?? {};
  const labels: string[] = [];
  if (caps.acp) labels.push("ACP");
  if (caps.chat) labels.push("Чат");
  if (caps.webUi) labels.push("Web UI");
  if (caps.exec) labels.push("Задачи");
  if (caps.remoteControl) labels.push("Remote");
  return labels;
}

function logLineClass(line: string): string {
  if (/\sERROR\s/.test(line)) return "error";
  if (/\sWARN\s/.test(line)) return "warn";
  return "info";
}

function logHtml(lines: string[], max: number): string {
  if (!lines.length) return '<div class="log-empty">Событий пока нет. Они появятся после подключения к Relay.</div>';
  const sliced = lines.slice(-max);
  return sliced.map(line => `<div class="log-line ${logLineClass(line)}">${esc(line)}</div>`).join("");
}

function workspacesHtml(current: DesktopState, removable: boolean): string {
  const roots = current.config?.allowedWorkspaces ?? [];
  if (!roots.length) {
    return '<div class="empty-state"><b>Нет разрешённых папок</b>Добавьте хотя бы одну папку, чтобы агенты могли работать с файлами.</div>';
  }
  return roots.map(root => `
    <div class="ws-row">
      <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>
      <span class="ws-path" title="${esc(root)}">${esc(root)}</span>
      ${removable ? `<button class="ws-remove" type="button" data-action="remove-workspace" data-path="${esc(root)}" title="Удалить папку">×</button>` : ""}
    </div>`).join("");
}

function renderOnboarding(current: DesktopState): void {
  byId("onboarding").classList.remove("hidden");
  byId("app-shell").classList.add("hidden");
  document.title = "AgentDeck Host — Подключение";
  const relay = byId<HTMLInputElement>("ob-relay");
  const code = byId<HTMLInputElement>("ob-code");
  const name = byId<HTMLInputElement>("ob-name");
  setText(byId("ob-version"), current.appVersion);
  if (!name.value) name.value = current.machineName;

  const banner = byId("deeplink-banner");
  if (current.deepLink) {
    banner.classList.remove("hidden");
    setText(byId("deeplink-text"), `${current.deepLink.relay} · код ${current.deepLink.code}`);
    relay.value = current.deepLink.relay;
    code.value = current.deepLink.code;
    if (current.deepLink.name) name.value = current.deepLink.name;
    const key = `${current.deepLink.relay}|${current.deepLink.code}|${current.deepLink.name ?? ""}`;
    if (autoPairKey !== key && !localPairing) {
      autoPairKey = key;
      void submitPair();
      return;
    }
  } else {
    banner.classList.add("hidden");
  }

  const busy = localPairing || current.busy === "pair";
  byId<HTMLButtonElement>("ob-submit").disabled = busy;
  byId("ob-spinner").classList.toggle("hidden", !busy);
  setText(byId("ob-submit-label"), busy ? "Подключаем…" : "Подключить компьютер");
  const error = pairError || (!busy ? current.lastError ?? "" : "");
  const errorEl = byId("ob-error");
  if (error) {
    errorEl.classList.remove("hidden");
    setText(errorEl, error);
  } else {
    errorEl.classList.add("hidden");
  }
}

function renderShell(current: DesktopState): void {
  const info = statusInfo(current);
  const hostName = current.config?.hostName ?? "Компьютер";
  setText(byId("side-host-name"), hostName);
  setText(byId("side-host-relay"), current.config ? relayHost(current.config.relayUrl) : "—");
  const dot = byId("side-dot");
  dot.className = `status-dot ${info.tone}`;
  setText(byId("side-status-text"), info.label);
  setText(byId("side-version"), `v${current.appVersion} · ${platformLabel(current.platform)}`);

  setHtml(byId("top-status"), `<span class="badge ${info.tone}"><span class="dot"></span>${esc(info.label)}</span>`);

  const titles: Record<typeof currentView, [string, string]> = {
    dashboard: ["Обзор", `${hostName} · ${platformLabel(current.platform)}`],
    logs: ["Журнал", "События хоста, туннеля и агентов"],
    settings: ["Настройки", "Имя компьютера, автозапуск, папки и привязка"],
  };
  const [title, subtitle] = titles[currentView];
  setText(byId("page-title"), title);
  setText(byId("page-subtitle"), subtitle);

  document.querySelectorAll<HTMLButtonElement>(".nav-item").forEach(button => {
    button.classList.toggle("active", button.dataset.nav === currentView);
  });
  document.querySelectorAll<HTMLElement>(".view").forEach(section => {
    section.classList.toggle("active", section.id === `view-${currentView}`);
  });
}

function renderDashboard(current: DesktopState): void {
  const info = statusInfo(current);
  setText(byId("hero-status"), info.label);
  setText(byId("hero-sub"), info.sub);

  const config = current.config!;
  const relayName = relayHost(config.relayUrl);
  const tunnel = current.daemon.tunnel;
  const hostActive = tunnel === "online" || tunnel === "connecting" || tunnel === "starting";
  const online = tunnel === "online";
  const agentsCount = current.agents.length;
  const diagram = `
    <div class="diagram-node active">
      <div class="node-top">
        <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/></svg>
        Этот компьютер
      </div>
      <div class="node-title">${esc(config.hostName)}</div>
      <div class="node-sub">${esc(platformLabel(current.platform))} · ID ${esc(config.hostId.slice(0, 8))}</div>
    </div>
    <div class="diagram-link ${online ? "on" : tunnel === "connecting" || tunnel === "starting" ? "wait" : ""}">
      <span class="link-track"></span>
      <span>${online ? "WSS активен" : tunnel === "connecting" || tunnel === "starting" ? "подключение" : "нет связи"}</span>
    </div>
    <div class="diagram-node ${hostActive ? "active" : ""}">
      <div class="node-top">
        <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="7" rx="2"/><rect x="3" y="13" width="18" height="7" rx="2"/><path d="M7 7.5h.01M7 16.5h.01"/></svg>
        Relay
      </div>
      <div class="node-title">${esc(relayName)}</div>
      <div class="node-sub">${esc(config.relayUrl)}</div>
    </div>
    <div class="diagram-link ${online ? "on" : ""}">
      <span class="link-track"></span>
      <span>${online ? "ACP и задачи" : "туннель"}</span>
    </div>
    <div class="diagram-node ${online && agentsCount > 0 ? "active" : ""}">
      <div class="node-top">
        <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v4M12 17v4M3 12h4M17 12h4"/><circle cx="12" cy="12" r="3.5"/><circle cx="12" cy="5" r="1.5"/><circle cx="12" cy="19" r="1.5"/><circle cx="5" cy="12" r="1.5"/><circle cx="19" cy="12" r="1.5"/></svg>
        Агенты
      </div>
      <div class="node-title">${agentsCount ? `${agentsCount} ${plural(agentsCount, "харнес", "харнеса", "харнесов")}` : "пока не найдены"}</div>
      <div class="node-sub">${current.agents.filter(agent => agent.status === "running").length} запущено</div>
    </div>`;
  setHtml(byId("diagram"), diagram);

  const meta = `
    <span class="meta-chip mono clickable" data-action="copy-id" title="Скопировать ID хоста"><span>ID</span><b>${esc(config.hostId)}</b></span>
    <span class="meta-chip"><span>Версия хоста</span><b>v${esc(config.version)}</b></span>
    <span class="meta-chip"><span>Привязан</span><b>${esc(formatDate(config.pairedAt))}</b></span>
    <span class="meta-chip"><span>Демон</span><b>${current.daemon.running ? (current.daemon.owned ? "приложение" : "системная служба") : "не запущен"}</b></span>`;
  setHtml(byId("host-meta"), meta);

  const running = current.agents.filter(agent => agent.status === "running").length;
  setText(byId("agents-count"), String(agentsCount));
  setText(byId("agents-sub"), agentsCount
    ? `${agentsCount} найдено · ${running} работает · обновляются автоматически`
    : "DeepSeek Harness, Antigravity, Codex, Claude Code и другие CLI-агенты");
  const rescan = byId<HTMLButtonElement>("btn-rescan");
  rescan.disabled = Boolean(current.busy);
  setHtml(byId("agents-list"), agentsCount ? current.agents.map(agent => {
    const caps = capabilityLabels(agent);
    return `
      <div class="agent-row">
        <div class="agent-avatar">${esc((agent.name || "A").trim().charAt(0).toUpperCase())}</div>
        <div class="agent-main">
          <div class="agent-name">${esc(agent.name)} <span class="agent-kind">${esc(agent.kind === "acp" ? "ACP" : "CLI")}</span></div>
          <div class="agent-sub">${esc(agent.version ? `v${agent.version}` : "версия не определена")}${agent.lastError ? ` · ${esc(agent.lastError)}` : ""}</div>
          ${caps.length ? `<div class="agent-chips">${caps.map(cap => `<span class="chip">${esc(cap)}</span>`).join("")}</div>` : ""}
        </div>
        <span class="agent-state ${esc(agent.status)}">${esc(agentStatusLabel(agent.status))}</span>
      </div>`;
  }).join("") : `
    <div class="empty-state">
      <b>Харнесы пока не найдены</b>
      Установите DeepSeek Harness, Antigravity, Codex или Claude Code на этот компьютер и нажмите «Пересканировать».
    </div>`);

  setHtml(byId("workspaces-list"), workspacesHtml(current, true));
  setHtml(byId("recent-logs"), logHtml(current.logs, 9));
}

function renderLogs(current: DesktopState): void {
  const output = byId("logs-output");
  const text = current.logs.length ? current.logs.join("\n") : "Журнал пока пуст";
  if (output.textContent !== text) {
    const atBottom = output.scrollHeight - output.scrollTop - output.clientHeight < 48;
    output.textContent = text;
    if (atBottom) output.scrollTop = output.scrollHeight;
  }
}

function renderSettings(current: DesktopState): void {
  const config = current.config!;
  const nameInput = byId<HTMLInputElement>("settings-name");
  if (document.activeElement !== nameInput && nameInput.value !== config.hostName && !nameInput.dataset.dirty) {
    nameInput.value = config.hostName;
  }
  nameInput.oninput = () => { nameInput.dataset.dirty = "1"; };
  setHtml(byId("settings-host-info"), `
    <div class="kv-row"><span>ID хоста</span><span><code>${esc(config.hostId)}</code></span></div>
    <div class="kv-row"><span>Relay-сервер</span><span>${esc(config.relayUrl)}</span></div>
    <div class="kv-row"><span>Версия хоста</span><span>v${esc(config.version)}</span></div>
    <div class="kv-row"><span>Платформа</span><span>${esc(platformLabel(current.platform))}</span></div>
    <div class="kv-row"><span>Дата привязки</span><span>${esc(formatDate(config.pairedAt))}</span></div>`);

  const auto = byId<HTMLInputElement>("pref-autostart");
  if (document.activeElement !== auto) auto.checked = current.prefs.autoStart;
  const minimize = byId<HTMLInputElement>("pref-minimize");
  if (document.activeElement !== minimize) minimize.checked = current.prefs.minimizeToTray;

  setHtml(byId("settings-workspaces"), workspacesHtml(current, true));

  setHtml(byId("unpair-area"), confirmUnpair
    ? `<div class="unpair-confirm">
        <span>Точно отвязать «${esc(config.hostName)}»? Туннель будет остановлен, локальный токен удалён.</span>
        <div class="confirm-actions">
          <button class="btn btn-small" type="button" data-action="cancel-unpair">Отмена</button>
          <button class="btn btn-danger btn-small" type="button" data-action="confirm-unpair">Отвязать</button>
        </div>
      </div>`
    : '<button class="btn btn-ghost" type="button" data-action="ask-unpair">Отвязать компьютер</button>');

  setText(byId("about-version"), `AgentDeck Host ${current.appVersion}`);
  setText(byId("about-platform"), `${platformLabel(current.platform)} · хост v${current.hostVersion}`);
  setText(byId("about-home"), `Каталог данных: ${current.home}`);
}

function plural(n: number, one: string, few: string, many: string): string {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return one;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return few;
  return many;
}

function applyState(next: DesktopState): void {
  state = next;
  setText(byId("ob-version"), next.appVersion);
  if (!next.paired) {
    localPairing = false;
    confirmUnpair = false;
    renderOnboarding(next);
    return;
  }
  pairError = "";
  localPairing = false;
  byId("onboarding").classList.add("hidden");
  byId("app-shell").classList.remove("hidden");
  document.title = `AgentDeck Host — ${next.config?.hostName ?? "компьютер"}`;
  renderShell(next);
  renderDashboard(next);
  renderLogs(next);
  renderSettings(next);
}

async function submitPair(): Promise<void> {
  if (localPairing) return;
  const relay = byId<HTMLInputElement>("ob-relay").value.trim();
  const code = byId<HTMLInputElement>("ob-code").value.trim();
  const name = byId<HTMLInputElement>("ob-name").value.trim();
  pairError = "";
  if (!relay || !code) {
    pairError = "Укажите адрес Relay-сервера и код привязки";
    if (state) renderOnboarding(state);
    return;
  }
  localPairing = true;
  if (state) renderOnboarding(state);
  try {
    const result = await api.pair({ relay, code, name });
    if (!result.ok) pairError = result.error || "Не удалось подключиться";
  } catch (error) {
    pairError = error instanceof Error ? error.message : "Не удалось подключиться";
  } finally {
    localPairing = false;
    const fresh = await api.getState();
    applyState(fresh);
  }
}

function showToast(message: string, isError = false): void {
  const toast = byId("toast");
  toast.textContent = message;
  toast.classList.toggle("error", isError);
  toast.classList.remove("hidden");
  if (toastTimer) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => toast.classList.add("hidden"), 3200);
}

async function runMutation(operation: () => Promise<ActionResult>, successMessage?: string): Promise<boolean> {
  try {
    const result = await operation();
    if (!result.ok) {
      showToast(result.error || "Не удалось выполнить действие", true);
      return false;
    }
    if (successMessage) showToast(successMessage);
    return true;
  } catch (error) {
    showToast(error instanceof Error ? error.message : "Не удалось выполнить действие", true);
    return false;
  }
}

function switchView(view: string): void {
  if (view !== "dashboard" && view !== "logs" && view !== "settings") return;
  currentView = view;
  if (state) renderShell(state);
  const content = document.querySelector<HTMLElement>(".content");
  if (content) content.scrollTop = 0;
}

function bindEvents(): void {
  byId("pair-form").addEventListener("submit", event => {
    event.preventDefault();
    void submitPair();
  });
  for (const id of ["ob-relay", "ob-code", "ob-name"]) {
    byId<HTMLInputElement>(id).addEventListener("input", () => {
      if (pairError) {
        pairError = "";
        byId("ob-error").classList.add("hidden");
      }
    });
  }
  byId("ob-code").addEventListener("input", event => {
    const input = event.target as HTMLInputElement;
    input.value = input.value.toUpperCase();
  });
  byId("deeplink-dismiss").addEventListener("click", () => {
    autoPairKey = "";
    void api.clearDeepLink();
  });

  document.addEventListener("click", event => {
    const target = event.target as HTMLElement;
    const nav = target.closest<HTMLElement>("[data-nav]");
    if (nav?.dataset.nav) {
      switchView(nav.dataset.nav);
      return;
    }
    const jump = target.closest<HTMLElement>("[data-nav-jump]");
    if (jump?.dataset.navJump) {
      switchView(jump.dataset.navJump);
      return;
    }
    const actionEl = target.closest<HTMLElement>("[data-action]");
    if (!actionEl || !state) return;
    const action = actionEl.dataset.action;
    void handleAction(action, actionEl);
  });

  byId<HTMLInputElement>("pref-autostart").addEventListener("change", async event => {
    const input = event.target as HTMLInputElement;
    const ok = await runMutation(
      () => api.updateSettings({ autoStart: input.checked }),
      input.checked ? "Автозапуск включён" : "Автозапуск выключен",
    );
    if (!ok && state) input.checked = state.prefs.autoStart;
  });
  byId<HTMLInputElement>("pref-minimize").addEventListener("change", async event => {
    const input = event.target as HTMLInputElement;
    const ok = await runMutation(() => api.updateSettings({ minimizeToTray: input.checked }));
    if (!ok && state) input.checked = state.prefs.minimizeToTray;
  });
}

async function handleAction(action: string | undefined, element: HTMLElement): Promise<void> {
  if (!state) return;
  switch (action) {
    case "rescan": {
      const ok = await runMutation(() => api.rescan(), "Агенты пересканированы");
      if (!ok && state) renderDashboard(state);
      break;
    }
    case "copy-id":
      await api.copyText(state.config?.hostId ?? "");
      showToast("ID хоста скопирован");
      break;
    case "add-workspace": {
      await runMutation(() => api.addWorkspace(), "Папка добавлена");
      break;
    }
    case "remove-workspace": {
      const path = element.dataset.path ?? "";
      await runMutation(() => api.removeWorkspace(path), "Папка удалена");
      break;
    }
    case "copy-logs":
      await api.copyText(state.logs.join("\n"));
      showToast("Журнал скопирован");
      break;
    case "open-logs-folder": {
      const result = await api.openLogsFolder();
      if (!result.ok) showToast(result.error || "Не удалось открыть папку", true);
      break;
    }
    case "save-name": {
      const input = byId<HTMLInputElement>("settings-name");
      const ok = await runMutation(() => api.updateHostName(input.value), "Имя компьютера сохранено");
      if (ok) delete input.dataset.dirty;
      break;
    }
    case "ask-unpair":
      confirmUnpair = true;
      renderSettings(state);
      break;
    case "cancel-unpair":
      confirmUnpair = false;
      renderSettings(state);
      break;
    case "confirm-unpair": {
      confirmUnpair = false;
      const ok = await runMutation(() => api.unpair(), "Компьютер отвязан");
      if (!ok && state) renderSettings(state);
      break;
    }
    case "open-github":
      await api.openExternal("https://github.com/anton911vh-a11y/agentdeck");
      break;
  }
}

async function init(): Promise<void> {
  bindEvents();
  api.onState(applyState);
  api.onNavigate(view => switchView(view));
  applyState(await api.getState());
}

void init();
