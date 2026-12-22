import type { DesktopBridge } from "../shared.ts";

type Invoke = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;

declare global { interface Window { __TAURI__?: { core: { invoke: Invoke } } } }

export function tauriBridge(): DesktopBridge {
  if (!window.__TAURI__) throw new Error("Desktop bridge unavailable");
  const { invoke } = window.__TAURI__.core;
  const commands: Partial<DesktopBridge> = {
    bootstrap: () => invoke("app_bootstrap"),
    serverHealth: origin => invoke("server_health", { origin }),
    login: input => invoke("auth_login", { input }),
    logout: () => invoke("auth_logout"),
    switchProfile: origin => invoke("profiles_switch", { origin }),
    removeProfile: origin => invoke("profiles_remove", { origin }),
    listHosts: () => invoke("hosts_list"),
    listAdminUsers: () => invoke("admin_users"),
    createPairingCode: () => invoke("hosts_pairing_code"),
    renameHost: (hostId, name) => invoke("hosts_rename", { hostId, name }),
    deleteHost: hostId => invoke("hosts_delete", { hostId }),
    getHostLogs: (hostId, lines) => invoke("hosts_logs", { hostId, lines }),
    getWorkspaces: hostId => invoke("hosts_workspaces", { hostId }),
    rescanAgents: hostId => invoke("hosts_rescan", { hostId }),
    listRooms: () => invoke("rooms_list"),
    listRoomInvitations: () => invoke("rooms_invitations"),
    createRoom: room => invoke("rooms_create", { room }),
    getRoom: roomId => invoke("rooms_get", { roomId }),
    inviteRoomMember: (roomId, userId) => invoke("rooms_invite", { roomId, userId }),
    joinRoom: roomId => invoke("rooms_join", { roomId }),
    listRoomMessages: (roomId, limit) => invoke("rooms_messages_list", { roomId, limit }),
    postRoomMessage: (roomId, input) => invoke("rooms_messages_post", { roomId, input }),
    listRoomEvents: (roomId, limit) => invoke("rooms_events_list", { roomId, limit }),
    openExternal: url => invoke("app_open_external", { url }),
    onEvent: () => () => {},
  };
  return new Proxy(commands, {
    get(target, key) {
      return Reflect.get(target, key) ?? (() => Promise.reject(new Error(`Команда ${String(key)} пока недоступна в Tauri`)));
    },
  }) as DesktopBridge;
}
