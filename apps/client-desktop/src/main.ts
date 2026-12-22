import {
  app, BrowserWindow, clipboard, dialog, ipcMain, Menu, Notification, safeStorage, shell,
} from "electron";
import { autoUpdater } from "electron-updater";
import { mkdirSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { RelayClient, RelayError } from "./relay.ts";
import type { AgentDraft, AttachedFile, ClientEvent, LoginInput } from "./shared.ts";
import { ProfileStore, type StoreCrypto } from "./store.ts";
import { isAllowedWebUiNavigation, isImageMime, mimeForPath } from "./utils.ts";
import { clearWebUiSession } from "./webSession.ts";

const APP_NAME = "AgentDeck Desktop";
const clientHome = resolve(process.env.AGENTDECK_CLIENT_HOME || join(homedir(), ".agentdeck-desktop"));
try {
  mkdirSync(clientHome, { recursive: true, mode: 0o700 });
} catch {
  // The default userData path remains usable if the custom directory cannot be created.
}
app.setName(APP_NAME);
try {
  app.setPath("userData", join(clientHome, "electron"));
} catch {
  // Fall back to Electron's default userData directory.
}

let mainWindow: BrowserWindow | null = null;
let client: RelayClient;
let store: ProfileStore;

function buildCrypto(): StoreCrypto {
  return {
    isSecure(): boolean {
      try {
        return safeStorage.isEncryptionAvailable();
      } catch {
        return false;
      }
    },
    seal(plain: string): string {
      try {
        if (safeStorage.isEncryptionAvailable()) {
          return "enc:" + safeStorage.encryptString(plain).toString("base64");
        }
      } catch {
        // Fall through to in-memory-only storage below; ProfileStore won't persist it.
      }
      return "b64:" + Buffer.from(plain, "utf8").toString("base64");
    },
    unseal(sealed: string): string {
      if (sealed.startsWith("enc:")) {
        if (!safeStorage.isEncryptionAvailable()) throw new Error("Encryption unavailable");
        return safeStorage.decryptString(Buffer.from(sealed.slice(4), "base64"));
      }
      if (sealed.startsWith("b64:")) {
        // Legacy/in-memory fallback only; never written to disk while encryption is unavailable.
        return Buffer.from(sealed.slice(4), "base64").toString("utf8");
      }
      throw new Error("Unknown secret format");
    },
  };
}

function assetPath(name: string): string {
  return app.isPackaged
    ? join(process.resourcesPath, "assets", name)
    : resolve(__dirname, "..", "assets", name);
}

function emitEvent(event: ClientEvent): void {
  if (event.type === "session-expired") clearWebUiSession();
  if (event.type === "acp-message") {
    const message = event.message as { method?: string; params?: { toolCall?: { title?: string } } } | null;
    if (message?.method === "session/request_permission" && Notification.isSupported()) {
      try {
        new Notification({
          title: "AgentDeck — требуется разрешение",
          body: message.params?.toolCall?.title || "Агент запрашивает разрешение",
        }).show();
      } catch {
        // Notifications are best-effort.
      }
    }
  }
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("client:event", event);
  }
}

function createMainWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1240,
    height: 840,
    minWidth: 1000,
    minHeight: 680,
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
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith("https://") || url.startsWith("http://")) void shell.openExternal(url);
    return { action: "deny" };
  });
  mainWindow.webContents.on("will-navigate", event => event.preventDefault());
  mainWindow.once("ready-to-show", () => mainWindow?.show());
  mainWindow.on("closed", () => { mainWindow = null; });
  void mainWindow.loadFile(join(__dirname, "renderer", "index.html"));
}

function setupAutoUpdater(): void {
  if (!app.isPackaged) return;
  try {
    autoUpdater.channel = "desktop";
    autoUpdater.autoDownload = true;
    autoUpdater.autoInstallOnAppQuit = true;
    autoUpdater.on("error", () => {});
    void autoUpdater.checkForUpdatesAndNotify().catch(() => {});
  } catch {
    // Auto-update is best-effort; the app remains usable without it.
  }
}

function setupMenu(): void {
  if (process.platform !== "darwin") {
    Menu.setApplicationMenu(null);
    return;
  }
  Menu.setApplicationMenu(Menu.buildFromTemplate([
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
  ]));
}

async function pickFiles(): Promise<AttachedFile[]> {
  if (!mainWindow) return [];
  const result = await dialog.showOpenDialog(mainWindow, {
    title: "Прикрепить файлы",
    properties: ["openFile", "multiSelections"],
  });
  if (result.canceled) return [];
  const files: AttachedFile[] = [];
  let total = 0;
  for (const filePath of result.filePaths) {
    const stats = await stat(filePath);
    if (stats.size > 20 * 1024 * 1024) throw new Error(`Файл ${basename(filePath)} больше 20 МБ`);
    total += stats.size;
    if (total > 60 * 1024 * 1024) throw new Error("Суммарный размер вложений больше 60 МБ");
    const data = await readFile(filePath);
    const mime = mimeForPath(filePath);
    files.push({
      name: basename(filePath),
      mime,
      size: stats.size,
      base64: data.toString("base64"),
      isImage: isImageMime(mime),
    });
  }
  return files;
}

async function openWebUi(hostId: string, agentId: string): Promise<void> {
  const url = await client.bootstrapUi(hostId, agentId);
  const origin = client.getOrigin();
  const cookie = client.getCookie();
  const webWindow = new BrowserWindow({
    width: 1200,
    height: 820,
    title: "AgentDeck Web UI",
    backgroundColor: "#0b1220",
    webPreferences: {
      partition: "persist:agentdeck-ui",
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  if (cookie && origin) {
    const parsed = new URL(origin);
    await webWindow.webContents.session.cookies.set({
      url: origin,
      name: "ad_sess",
      value: cookie,
      httpOnly: true,
      secure: parsed.protocol === "https:",
      sameSite: "lax",
    });
  }
  const guardNavigation = (event: { preventDefault(): void }, target: string) => {
    if (origin && isAllowedWebUiNavigation(target, origin, hostId)) return;
    event.preventDefault();
    if (target.startsWith("https://") || target.startsWith("http://")) void shell.openExternal(target);
  };
  webWindow.webContents.on("will-navigate", guardNavigation);
  webWindow.webContents.on("will-redirect", guardNavigation);
  webWindow.webContents.setWindowOpenHandler(({ url: target }) => {
    if (target.startsWith("https://") || target.startsWith("http://")) void shell.openExternal(target);
    return { action: "deny" };
  });
  await webWindow.loadURL(url);
}

function registerIpc(): void {
  ipcMain.handle("app:bootstrap", async () => ({
    appVersion: app.getVersion(),
    platform: process.platform,
    auth: await client.restore(),
  }));
  ipcMain.handle("server:health", (_event, origin: unknown) =>
    client.serverHealth(typeof origin === "string" ? origin : ""));
  ipcMain.handle("auth:login", (_event, input: unknown) => {
    const value = input && typeof input === "object" ? input as Partial<LoginInput> : {};
    return client.login({
      origin: typeof value.origin === "string" ? value.origin : "",
      email: typeof value.email === "string" ? value.email : "",
      password: typeof value.password === "string" ? value.password : "",
      displayName: typeof value.displayName === "string" ? value.displayName : undefined,
      register: value.register === true,
    });
  });
  ipcMain.handle("auth:logout", async () => {
    const state = await client.logout();
    clearWebUiSession();
    return state;
  });
  ipcMain.handle("profiles:switch", (_event, origin: unknown) =>
    client.switchProfile(typeof origin === "string" ? origin : ""));
  ipcMain.handle("profiles:remove", (_event, origin: unknown) =>
    client.removeProfile(typeof origin === "string" ? origin : ""));

  ipcMain.handle("hosts:list", () => client.listHosts());
  ipcMain.handle("admin:users", () => client.listAdminUsers());
  ipcMain.handle("hosts:pairingCode", () => client.createPairingCode());
  ipcMain.handle("hosts:rename", (_event, hostId: unknown, name: unknown) =>
    client.renameHost(String(hostId ?? ""), String(name ?? "")));
  ipcMain.handle("hosts:delete", (_event, hostId: unknown) => client.deleteHost(String(hostId ?? "")));
  ipcMain.handle("hosts:workspaces", (_event, hostId: unknown) => client.getWorkspaces(String(hostId ?? "")));
  ipcMain.handle("hosts:updateWorkspaces", (_event, hostId: unknown, list: unknown) =>
    client.updateWorkspaces(String(hostId ?? ""), Array.isArray(list) ? list.filter((x): x is string => typeof x === "string") : []));
  ipcMain.handle("hosts:browseWorkspaces", (_event, hostId: unknown, path: unknown) =>
    client.browseWorkspaces(String(hostId ?? ""), typeof path === "string" && path.trim() ? path : undefined));
  ipcMain.handle("hosts:logs", (_event, hostId: unknown, lines: unknown) =>
    client.getHostLogs(String(hostId ?? ""), typeof lines === "number" ? lines : 300));
  ipcMain.handle("hosts:rescan", (_event, hostId: unknown) => client.rescanAgents(String(hostId ?? "")));
  ipcMain.handle("agents:control", (_event, hostId: unknown, agentId: unknown, action: unknown) =>
    client.agentControl(String(hostId ?? ""), String(agentId ?? ""), action === "stop" ? "stop" : "start"));
  ipcMain.handle("agents:add", (_event, hostId: unknown, draft: unknown) =>
    client.addAgent(String(hostId ?? ""), (draft ?? {}) as AgentDraft));
  ipcMain.handle("agents:update", (_event, hostId: unknown, agentId: unknown, patch: unknown) =>
    client.updateAgent(String(hostId ?? ""), String(agentId ?? ""), (patch ?? {}) as Partial<AgentDraft> & { enabled?: boolean }));
  ipcMain.handle("agents:remove", (_event, hostId: unknown, agentId: unknown) =>
    client.removeAgent(String(hostId ?? ""), String(agentId ?? "")));

  ipcMain.handle("tasks:create", (_event, hostId: unknown, agentId: unknown, prompt: unknown, cwd: unknown) =>
    client.createTask(String(hostId ?? ""), String(agentId ?? ""), String(prompt ?? ""), typeof cwd === "string" ? cwd : undefined));
  ipcMain.handle("tasks:get", (_event, taskId: unknown) => client.getTask(String(taskId ?? "")));
  ipcMain.handle("tasks:cancel", (_event, taskId: unknown) => client.cancelTask(String(taskId ?? "")));
  ipcMain.handle("tasks:stream", (_event, taskId: unknown) => {
    client.startTaskStream(String(taskId ?? ""));
  });
  ipcMain.handle("tasks:stopStream", () => { client.stopTaskStream(); });

  ipcMain.handle("rooms:list", () => client.listRooms());
  ipcMain.handle("rooms:invitations", () => client.listRoomInvitations());
  ipcMain.handle("rooms:declineInvitation", (_event, roomId: unknown) =>
    client.declineRoomInvitation(String(roomId ?? "")));
  ipcMain.handle("rooms:enableHost", (_event, roomId: unknown, hostId: unknown) =>
    client.enableRoomHost(String(roomId ?? ""), String(hostId ?? "")));
  ipcMain.handle("rooms:disableHost", (_event, roomId: unknown, hostId: unknown) =>
    client.disableRoomHost(String(roomId ?? ""), String(hostId ?? "")));
  ipcMain.handle("rooms:create", (_event, input: unknown) => {
    const value = input && typeof input === "object" ? input as { name?: unknown; projectPath?: unknown; hostIds?: unknown } : {};
    return client.createRoom({
      name: typeof value.name === "string" ? value.name : "",
      projectPath: typeof value.projectPath === "string" ? value.projectPath : "",
      hostIds: Array.isArray(value.hostIds) ? value.hostIds.filter((x): x is string => typeof x === "string") : undefined,
    });
  });
  ipcMain.handle("rooms:get", (_event, roomId: unknown) => client.getRoom(String(roomId ?? "")));
  ipcMain.handle("rooms:rename", (_event, roomId: unknown, name: unknown) =>
    client.renameRoom(String(roomId ?? ""), String(name ?? "")));
  ipcMain.handle("rooms:update", (_event, roomId: unknown, patch: unknown) => {
    const value = patch && typeof patch === "object" ? patch as { name?: unknown; projectPath?: unknown } : {};
    return client.updateRoom(String(roomId ?? ""), {
      ...(typeof value.name === "string" ? { name: value.name } : {}),
      ...(typeof value.projectPath === "string" ? { projectPath: value.projectPath } : {}),
    });
  });
  ipcMain.handle("rooms:delete", (_event, roomId: unknown) => client.deleteRoom(String(roomId ?? "")));
  ipcMain.handle("rooms:invite", (_event, roomId: unknown, userId: unknown) =>
    client.inviteRoomMember(String(roomId ?? ""), String(userId ?? "")));
  ipcMain.handle("rooms:setMemberRole", (_event, roomId: unknown, userId: unknown, role: unknown) =>
    client.setRoomMemberRole(String(roomId ?? ""), String(userId ?? ""), role === "admin" ? "admin" : "member"));
  ipcMain.handle("rooms:join", (_event, roomId: unknown) => client.joinRoom(String(roomId ?? "")));
  ipcMain.handle("rooms:leave", (_event, roomId: unknown) => client.leaveRoom(String(roomId ?? "")));
  ipcMain.handle("rooms:removeMember", (_event, roomId: unknown, userId: unknown) =>
    client.removeRoomMember(String(roomId ?? ""), String(userId ?? "")));
  ipcMain.handle("rooms:getTeam", (_event, roomId: unknown) => client.getRoomTeam(String(roomId ?? "")));
  ipcMain.handle("rooms:setTeam", (_event, roomId: unknown, team: unknown) =>
    client.setRoomTeam(String(roomId ?? ""), (team ?? {}) as import("./shared.ts").RoomTeam));
  ipcMain.handle("rooms:catalog", (_event, roomId: unknown) => client.getRoomCatalog(String(roomId ?? "")));
  ipcMain.handle("rooms:command", (_event, roomId: unknown, cmd: unknown, payload: unknown) => {
    const value = payload && typeof payload === "object" && !Array.isArray(payload)
      ? payload as Record<string, unknown>
      : {};
    return client.roomCommand(String(roomId ?? ""), String(cmd ?? ""), value);
  });
  ipcMain.handle("rooms:knowledgeRead", (_event, roomId: unknown, filename: unknown) =>
    client.readRoomKnowledge(String(roomId ?? ""), String(filename ?? "")));
  ipcMain.handle("rooms:knowledgePublish", (_event, roomId: unknown, input: unknown) => {
    const value = input && typeof input === "object" ? input as { title?: unknown; filename?: unknown; content?: unknown } : {};
    return client.publishRoomKnowledge(String(roomId ?? ""), {
      ...(typeof value.title === "string" ? { title: value.title } : {}),
      ...(typeof value.filename === "string" ? { filename: value.filename } : {}),
      content: typeof value.content === "string" ? value.content : "",
    });
  });
  ipcMain.handle("rooms:knowledgeDelete", (_event, roomId: unknown, filename: unknown) =>
    client.deleteRoomKnowledge(String(roomId ?? ""), String(filename ?? "")));
  ipcMain.handle("rooms:messagesList", (_event, roomId: unknown, limit: unknown) =>
    client.listRoomMessages(String(roomId ?? ""), typeof limit === "number" ? limit : 100));
  ipcMain.handle("rooms:messagesPost", (_event, roomId: unknown, input: unknown) => {
    const value = input && typeof input === "object" ? input as { text?: unknown; triggerLeader?: unknown; taskId?: unknown } : {};
    return client.postRoomMessage(String(roomId ?? ""), {
      text: typeof value.text === "string" ? value.text : "",
      ...(value.triggerLeader === true ? { triggerLeader: true } : {}),
      ...(typeof value.taskId === "string" ? { taskId: value.taskId } : {}),
    });
  });
  ipcMain.handle("rooms:eventsList", (_event, roomId: unknown, limit: unknown) =>
    client.listRoomEvents(String(roomId ?? ""), typeof limit === "number" ? limit : 100));
  ipcMain.handle("rooms:streamConnect", (_event, roomId: unknown) => {
    client.connectRoomStream(String(roomId ?? ""));
  });
  ipcMain.handle("rooms:streamDisconnect", () => {
    client.disconnectRoomStream();
  });

  ipcMain.handle("acp:connect", (_event, hostId: unknown, agentId: unknown) => {
    client.connectAcp(String(hostId ?? ""), String(agentId ?? ""));
  });
  ipcMain.handle("acp:disconnect", () => { client.disconnectAcp(); });
  ipcMain.handle("acp:request", (_event, method: unknown, params: unknown) => {
    if (typeof method !== "string" || !method) throw new Error("Некорректный метод ACP");
    const value = params && typeof params === "object" && !Array.isArray(params)
      ? params as Record<string, unknown>
      : {};
    return client.acpRequest(method, value);
  });
  ipcMain.handle("acp:permission", (_event, requestId: unknown, optionId: unknown) => {
    client.acpPermissionResponse(requestId, typeof optionId === "string" && optionId ? optionId : null);
  });

  ipcMain.handle("webui:open", (_event, hostId: unknown, agentId: unknown) =>
    openWebUi(String(hostId ?? ""), String(agentId ?? "")));
  ipcMain.handle("files:pick", () => pickFiles());
  ipcMain.handle("copy:text", (_event, value: unknown) => {
    clipboard.writeText(typeof value === "string" ? value.slice(0, 100_000) : "");
  });
  ipcMain.handle("app:openExternal", async (_event, value: unknown) => {
    if (typeof value !== "string") throw new Error("Некорректная ссылка");
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      throw new Error("Некорректная ссылка");
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("Некорректная ссылка");
    await shell.openExternal(url.toString());
  });
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  });

  app.whenReady().then(() => {
    store = new ProfileStore(join(clientHome, "profiles.json"), buildCrypto());
    client = new RelayClient(store, emitEvent);
    setupMenu();
    registerIpc();
    createMainWindow();
    setupAutoUpdater();
  });

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createMainWindow();
    else if (mainWindow) mainWindow.show();
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") app.quit();
  });

  app.on("before-quit", () => {
    try {
      client?.disconnectAcp();
      client?.stopTaskStream();
    } catch {
      // Ignore cleanup errors during shutdown.
    }
  });
}

export { RelayError };
