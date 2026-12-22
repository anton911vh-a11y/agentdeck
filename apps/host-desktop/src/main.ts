import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeImage, shell, Tray } from "electron";
import { autoUpdater } from "electron-updater";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { findDeepLink, linuxAutostartEntry, parseDeepLink, tunnelLabel } from "./desktop-utils.ts";
import { HostController, resolveAgentDeckHome } from "./host.ts";
import type { ActionResult, DesktopState, PairInput, SettingsInput } from "./shared.ts";

const PROTOCOL = "agentdeck";
const APP_NAME = "AgentDeck Host";
const launchedInBackground = process.argv.includes("--background");

app.setName(APP_NAME);
const agentHome = resolveAgentDeckHome();
try {
  mkdirSync(agentHome, { recursive: true, mode: 0o700 });
  app.setPath("userData", join(agentHome, "desktop"));
} catch {
  // The default userData path is still usable if the custom path cannot be set.
}

let controller: HostController;
let win: BrowserWindow | null = null;
let tray: Tray | null = null;
let isQuitting = false;
let lastStateSignature = "";
let lastTraySignature = "";
let pendingDeepLinks: string[] = [];
let windowLoaded = false;
let startInTray = false;

function setupAutoUpdater(): void {
  if (!app.isPackaged) return;
  try {
    autoUpdater.channel = "host";
    autoUpdater.autoDownload = true;
    autoUpdater.autoInstallOnAppQuit = true;
    autoUpdater.on("error", () => {});
    void autoUpdater.checkForUpdatesAndNotify().catch(() => {});
  } catch {
    // Auto-update is best-effort; the app remains usable without it.
  }
}

function assetPath(name: string): string {
  return app.isPackaged
    ? join(process.resourcesPath, "assets", name)
    : resolve(__dirname, "..", "assets", name);
}

function hostEntrypoint(): string {
  return app.isPackaged
    ? join(process.resourcesPath, "host-agent", "bin", "agentdeck-host.mjs")
    : resolve(__dirname, "..", "..", "host-agent", "bin", "agentdeck-host.mjs");
}

function tunnelIcon(tunnel: string): Electron.NativeImage {
  const file = tunnel === "online"
    ? "tray-online.png"
    : tunnel === "connecting" || tunnel === "starting"
      ? "tray-connecting.png"
      : "tray-offline.png";
  const image = nativeImage.createFromPath(assetPath(file));
  return image.isEmpty() ? nativeImage.createEmpty() : image;
}

function showWindow(): void {
  if (!win || win.isDestroyed()) {
    createWindow();
    return;
  }
  if (process.platform === "darwin") void app.dock?.show();
  if (!win.isVisible()) win.show();
  win.focus();
}

function hideWindow(): void {
  if (!win || win.isDestroyed()) return;
  win.hide();
  if (process.platform === "darwin") app.dock?.hide();
}

function createWindow(): void {
  windowLoaded = false;
  win = new BrowserWindow({
    width: 1040,
    height: 760,
    minWidth: 900,
    minHeight: 640,
    show: false,
    title: APP_NAME,
    backgroundColor: "#0b1220",
    autoHideMenuBar: process.platform !== "darwin",
    ...(process.platform === "linux" ? { icon: assetPath("icon.png") } : {}),
    webPreferences: {
      preload: join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith("https://") || url.startsWith("http://")) void shell.openExternal(url);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", event => event.preventDefault());
  win.webContents.on("did-finish-load", () => {
    windowLoaded = true;
    pushState(true);
    void flushDeepLinks();
  });
  win.once("ready-to-show", () => {
    if (!startInTray) {
      showWindow();
    } else if (process.platform === "darwin") {
      void app.dock?.hide();
    }
  });
  win.on("close", event => {
    if (isQuitting) return;
    if (controller.getPrefs().minimizeToTray) {
      event.preventDefault();
      hideWindow();
    } else {
      event.preventDefault();
      app.quit();
    }
  });
  win.on("closed", () => {
    win = null;
    windowLoaded = false;
  });
  void win.loadFile(join(__dirname, "renderer", "index.html"));
}

function updateTray(state: DesktopState): void {
  if (!tray) return;
  const agentsKey = state.agents.map(agent => `${agent.id}:${agent.status}`).join(",");
  const signature = [
    state.paired, state.daemon.tunnel, state.config?.relayUrl ?? "", state.config?.hostName ?? "",
    state.prefs.autoStart, state.busy ?? "", state.lastError ?? "", agentsKey,
  ].join("|");
  if (signature === lastTraySignature) return;
  lastTraySignature = signature;
  const label = state.paired ? tunnelLabel(state.daemon.tunnel) : "Не привязан";
  tray.setImage(tunnelIcon(state.paired ? state.daemon.tunnel : "offline"));
  tray.setToolTip(`${APP_NAME} — ${label}${state.config ? ` · ${state.config.hostName}` : ""}`);
  const template: Electron.MenuItemConstructorOptions[] = [
    { label: `${APP_NAME} — ${label}`, enabled: false },
  ];
  if (state.config) {
    template.push({ label: `Relay: ${state.config.relayUrl}`, enabled: false });
    template.push({ label: `Агентов найдено: ${state.agents.length}`, enabled: false });
  }
  template.push({ type: "separator" }, { label: "Открыть AgentDeck Host", click: () => showWindow() });
  if (state.paired) {
    template.push({ type: "separator" });
    if (state.agents.length) {
      template.push({
        label: "Агенты",
        submenu: state.agents.map(agent => ({
          label: `${agent.name} — ${agent.status === "running" ? "работает" : agent.status === "error" ? "ошибка" : "остановлен"}`,
          enabled: false,
        })),
      });
    }
    template.push({
      label: "Пересканировать агентов",
      enabled: !state.busy,
      click: () => void runAction(() => controller.rescan()),
    });
    template.push({
      label: "Журнал",
      click: () => {
        showWindow();
        win?.webContents.send("navigate", "logs");
      },
    });
  }
  template.push(
    { type: "separator" },
    {
      label: "Запускать при входе",
      type: "checkbox",
      checked: state.prefs.autoStart,
      click: () => {
        const next = !controller.getPrefs().autoStart;
        setAutoStart(next);
        controller.setPrefs({ autoStart: next });
        pushState(true);
      },
    },
    { type: "separator" },
    { label: "Выйти из AgentDeck Host", click: () => app.quit() },
  );
  tray.setContextMenu(Menu.buildFromTemplate(template));
}

function pushState(force = false): void {
  if (!controller) return;
  const state = controller.getState();
  const signature = JSON.stringify(state);
  if (!force && signature === lastStateSignature) return;
  lastStateSignature = signature;
  updateTray(state);
  if (win && !win.isDestroyed() && windowLoaded) win.webContents.send("state", state);
}

function setupTray(): void {
  if (tray) return;
  tray = new Tray(assetPath("tray-offline.png"));
  tray.setToolTip(APP_NAME);
  tray.on("click", () => showWindow());
  if (process.platform === "win32") tray.on("double-click", () => showWindow());
}

function linuxAutostartPath(): string {
  return join(homedir(), ".config", "autostart", "agentdeck-host.desktop");
}

function getAutoStartEnabled(): boolean {
  if (process.platform === "linux") return existsSync(linuxAutostartPath());
  if (!app.isPackaged) return controller?.getPrefs().autoStart ?? false;
  try {
    return app.getLoginItemSettings().openAtLogin;
  } catch {
    return false;
  }
}

function setAutoStart(enabled: boolean): void {
  if (process.platform === "linux") {
    const file = linuxAutostartPath();
    if (enabled) {
      mkdirSync(join(homedir(), ".config", "autostart"), { recursive: true });
      const execPath = process.env.APPIMAGE || process.execPath;
      writeFileSync(file, linuxAutostartEntry(execPath, app.getAppPath(), app.isPackaged), { mode: 0o644 });
    } else {
      rmSync(file, { force: true });
    }
    return;
  }
  if (!app.isPackaged) return;
  if (process.platform === "darwin") {
    app.setLoginItemSettings({ openAtLogin: enabled });
  } else {
    app.setLoginItemSettings({
      openAtLogin: enabled,
      path: process.execPath,
      args: ["--background"],
    });
  }
}

async function handleDeepLink(raw: string): Promise<void> {
  const link = parseDeepLink(raw);
  if (!link) return;
  showWindow();
  const state = controller.getState();
  if (state.paired) {
    const result = await dialog.showMessageBox(win!, {
      type: "question",
      buttons: ["Перепривязать", "Отмена"],
      defaultId: 1,
      cancelId: 1,
      title: APP_NAME,
      message: "Перепривязать этот компьютер?",
      detail: `Текущее подключение будет заменено новым:\n${link.relay}\n\nНовый код привязки: ${link.code}`,
    });
    if (result.response !== 0) return;
    await controller.unpair();
  }
  controller.setDeepLink(link);
  controller.setLastError(null);
  pushState(true);
}

async function flushDeepLinks(): Promise<void> {
  if (!pendingDeepLinks.length || !controller || !win || !windowLoaded) return;
  const queue = pendingDeepLinks;
  pendingDeepLinks = [];
  for (const url of queue) await handleDeepLink(url);
}

function asPairInput(value: unknown): PairInput {
  const input = value && typeof value === "object" ? value as Record<string, unknown> : {};
  return {
    relay: typeof input.relay === "string" ? input.relay : "",
    code: typeof input.code === "string" ? input.code : "",
    name: typeof input.name === "string" ? input.name : "",
  };
}

function asSettingsInput(value: unknown): SettingsInput {
  const input = value && typeof value === "object" ? value as Record<string, unknown> : {};
  const out: SettingsInput = {};
  if (typeof input.autoStart === "boolean") out.autoStart = input.autoStart;
  if (typeof input.minimizeToTray === "boolean") out.minimizeToTray = input.minimizeToTray;
  return out;
}

async function runAction(operation: () => Promise<ActionResult>): Promise<ActionResult> {
  try {
    const result = await operation();
    pushState(true);
    return result;
  } catch (error) {
    const message = error instanceof Error ? error.message : "Неизвестная ошибка";
    controller.setLastError(message);
    pushState(true);
    return { ok: false, error: message };
  }
}

function registerIpc(): void {
  ipcMain.handle("state:get", () => controller.getState());
  ipcMain.handle("host:pair", (_event, value: unknown) => runAction(() => controller.pair(asPairInput(value))));
  ipcMain.handle("host:unpair", () => runAction(() => controller.unpair()));
  ipcMain.handle("host:rescan", () => runAction(() => controller.rescan()));
  ipcMain.handle("host:rename", (_event, value: unknown) =>
    runAction(() => controller.updateHostName(typeof value === "string" ? value : "")));
  ipcMain.handle("workspace:add", () => runAction(async () => {
    if (!win) return { ok: false, error: "Окно приложения недоступно" };
    const result = await dialog.showOpenDialog(win, {
      title: "Выберите папку, доступную для агентов",
      properties: ["openDirectory", "createDirectory"],
    });
    if (result.canceled || !result.filePaths[0]) return { ok: true };
    return controller.addWorkspace(result.filePaths[0]);
  }));
  ipcMain.handle("workspace:remove", (_event, value: unknown) =>
    runAction(() => controller.removeWorkspace(typeof value === "string" ? value : "")));
  ipcMain.handle("settings:update", (_event, value: unknown) => runAction(async () => {
    const settings = asSettingsInput(value);
    if (settings.autoStart !== undefined) {
      setAutoStart(settings.autoStart);
      controller.setPrefs({ autoStart: settings.autoStart });
    }
    if (settings.minimizeToTray !== undefined) {
      controller.setPrefs({ minimizeToTray: settings.minimizeToTray });
    }
    return { ok: true };
  }));
  ipcMain.handle("deeplink:clear", () => {
    controller.clearDeepLink();
    pushState(true);
    return { ok: true };
  });
  ipcMain.handle("logs:open-folder", async () => {
    const logsDir = join(controller.home, "logs");
    mkdirSync(logsDir, { recursive: true, mode: 0o700 });
    const error = await shell.openPath(logsDir);
    return error ? { ok: false, error } : { ok: true };
  });
  ipcMain.handle("clipboard:write", (_event, value: unknown) => {
    if (typeof value === "string") clipboard.writeText(value.slice(0, 200_000));
    return { ok: true };
  });
  ipcMain.handle("app:open-external", async (_event, value: unknown) => {
    if (typeof value !== "string") return { ok: false, error: "Некорректная ссылка" };
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      return { ok: false, error: "Некорректная ссылка" };
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") return { ok: false, error: "Некорректная ссылка" };
    await shell.openExternal(url.toString());
    return { ok: true };
  });
  ipcMain.handle("app:quit", () => {
    app.quit();
  });
}

function buildMenu(): void {
  if (process.platform !== "darwin") {
    Menu.setApplicationMenu(null);
    return;
  }
  const template: Electron.MenuItemConstructorOptions[] = [
    {
      label: APP_NAME,
      submenu: [
        { role: "about", label: `О ${APP_NAME}` },
        { type: "separator" },
        { role: "hide", label: "Скрыть" },
        { role: "hideOthers", label: "Скрыть остальные" },
        { role: "unhide", label: "Показать все" },
        { type: "separator" },
        { role: "quit", label: `Завершить ${APP_NAME}` },
      ],
    },
    {
      label: "Правка",
      submenu: [
        { role: "undo", label: "Отменить" },
        { role: "redo", label: "Повторить" },
        { type: "separator" },
        { role: "cut", label: "Вырезать" },
        { role: "copy", label: "Копировать" },
        { role: "paste", label: "Вставить" },
        { role: "selectAll", label: "Выделить всё" },
      ],
    },
    {
      label: "Окно",
      submenu: [
        { role: "minimize", label: "Свернуть" },
        { role: "zoom", label: "Масштаб" },
        { role: "front", label: "Все окна на передний план" },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on("second-instance", (_event, argv) => {
    const url = findDeepLink(argv);
    if (url) void handleDeepLink(url);
    else showWindow();
  });

  app.on("open-url", (event, url) => {
    event.preventDefault();
    if (!controller) {
      pendingDeepLinks.push(url);
      return;
    }
    void handleDeepLink(url);
  });

  app.whenReady().then(() => {
    const earlyUrl = findDeepLink(process.argv);
    if (earlyUrl) pendingDeepLinks.push(earlyUrl);
    if (process.platform !== "darwin" && app.isPackaged) app.setAsDefaultProtocolClient(PROTOCOL);

    controller = new HostController({
      home: agentHome,
      entrypoint: hostEntrypoint(),
      execPath: process.execPath,
      appVersion: app.getVersion(),
      platform: process.platform,
    });
    const stateBefore = controller.getState();
    const actualAutoStart = getAutoStartEnabled();
    if (actualAutoStart !== controller.getPrefs().autoStart) {
      controller.setPrefs({ autoStart: actualAutoStart });
    }
    let openedAtLogin = false;
    if (process.platform === "darwin" && app.isPackaged) {
      try {
        openedAtLogin = app.getLoginItemSettings().wasOpenedAtLogin;
      } catch {
        openedAtLogin = false;
      }
    }
    startInTray = (launchedInBackground || openedAtLogin) && stateBefore.paired && pendingDeepLinks.length === 0;
    buildMenu();
    registerIpc();
    setupTray();
    controller.tick();
    pushState(true);
    createWindow();
    setupAutoUpdater();
    setInterval(() => {
      controller.tick();
      pushState();
    }, 1_000).unref();
  });

  app.on("activate", () => {
    showWindow();
  });

  app.on("window-all-closed", () => {
    // AgentDeck Host stays alive in the tray until the user quits it explicitly.
  });

  app.on("before-quit", event => {
    if (isQuitting || !controller) return;
    event.preventDefault();
    isQuitting = true;
    void controller.shutdown().finally(() => {
      app.quit();
    });
  });

  process.on("SIGTERM", () => app.quit());
  process.on("SIGINT", () => app.quit());
}

export {};
