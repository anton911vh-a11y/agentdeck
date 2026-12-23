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

    listHostPorts: hostId => invoke("hosts_ports_list", { hostId }),
    openHostPort: (hostId, port) => invoke("hosts_port_open", { hostId, port }),
    closeHostPort: (hostId, port) => invoke("hosts_port_close", { hostId, port }),

    listWorktrees: (hostId, cwd) => invoke("hosts_worktree_list", { hostId, input: { cwd } }),
    createWorktree: (hostId, input) => invoke("hosts_worktree_create", { hostId, input }),

    listCheckpoints: (hostId, cwd, sessionId) => invoke("hosts_checkpoint_list", { hostId, input: { cwd, sessionId } }),
    createCheckpoint: (hostId, input) => invoke("hosts_checkpoint_create", { hostId, input }),
    diffCheckpoint: (hostId, input) => invoke("hosts_checkpoint_diff", { hostId, input }),
    rollbackCheckpoint: (hostId, input) => invoke("hosts_checkpoint_rollback", { hostId, input }),

    gitCommit: (hostId, input) => invoke("hosts_git_commit", { hostId, input }),
    gitPush: (hostId, input) => invoke("hosts_git_push", { hostId, input }),
    createPullRequest: (hostId, input) => invoke("hosts_pr_create", { hostId, input }),
    getPrStatus: (hostId, input) => invoke("hosts_pr_status", { hostId, input }),
    listPrWatches: hostId => invoke("hosts_pr_watch_list", { hostId }),
    startPrWatch: (hostId, input) => invoke("hosts_pr_watch_start", { hostId, input }),
    stopPrWatch: (hostId, watchId) => invoke("hosts_pr_watch_stop", { hostId, watchId }),

    handoffChat: (hostId, input) => invoke("hosts_chat_handoff", { hostId, input }),

    listGuestLinks: () => invoke("guest_links_list"),
    createGuestLink: input => invoke("guest_links_create", { input }),
    revokeGuestLink: linkId => invoke("guest_links_revoke", { linkId }),
    listGuestRequests: linkId => invoke("guest_requests_list", { linkId }),
    approveGuestRequest: (linkId, reqId) => invoke("guest_request_approve", { linkId, reqId }),
    dismissGuestRequest: (linkId, reqId) => invoke("guest_request_dismiss", { linkId, reqId }),

    copyText: async text => {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
      }
    },
    openExternal: url => invoke("app_open_external", { url }),
    onEvent: () => () => {},
  };
  return new Proxy(commands, {
    get(target, key) {
      return Reflect.get(target, key) ?? (() => Promise.reject(new Error(`Команда ${String(key)} пока недоступна в Tauri`)));
    },
  }) as DesktopBridge;
}
