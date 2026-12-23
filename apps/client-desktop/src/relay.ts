import WebSocket from "ws";
import type { ProfileStore, SessionTokens } from "./store.ts";
import type {
  AdminUserSummary,
  AgentDraft, AgentInfo, AuthState, ChatOpenResult, ChatSummary, ClientEvent, HealthInfo, HostLogs, HostSummary,
  PairingInfo, Room, RoomEvent, RoomInvitationView, RoomKnowledgeDocument, RoomMessage, RoomTeam, RoomTeamCatalog,
  TaskInfo, User, WorkspaceBrowseResult,
} from "./shared.ts";
import { normalizeOrigin } from "./utils.ts";

export class RelayError extends Error {
  constructor(readonly status: number, message: string, readonly code?: string) {
    super(message);
    this.name = "RelayError";
  }
}

interface RawResponse {
  status: number;
  body: Record<string, unknown>;
  cookie?: string;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

interface AcpTarget {
  hostId: string;
  agentId: string;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function parseCookieHeader(response: Response): string | undefined {
  const headers = response.headers as unknown as { getSetCookie?: () => string[] };
  const list = typeof headers.getSetCookie === "function"
    ? headers.getSetCookie()
    : (response.headers.get("set-cookie") ? [response.headers.get("set-cookie")!] : []);
  for (const header of list) {
    const match = /(?:^|,\s*)ad_sess=([^;]+)/.exec(header);
    if (match) return match[1];
  }
  return undefined;
}

function friendlyHttpMessage(status: number, raw: string, code?: string): string {
  if (status === 0) return raw || "Нет связи с Relay-сервером";
  if (status === 401) return "Неверный email или пароль";
  if (status === 403) return raw || "Доступ запрещён";
  if (status === 404) return raw || "Не найдено";
  if (status === 409) return raw || "Аккаунт с таким email уже существует";
  if (status === 429) return "Слишком много попыток. Попробуйте позже";
  if (status >= 500) return raw || "Ошибка Relay-сервера";
  if (code === "offline") return "Компьютер не в сети";
  return raw || `Ошибка HTTP ${status}`;
}

function errorFromResponse(response: RawResponse): RelayError {
  const error = asRecord(response.body.error);
  const rawMessage = typeof error.message === "string" ? error.message : "";
  const code = typeof error.code === "string" ? error.code : undefined;
  let message = friendlyHttpMessage(response.status, rawMessage, code);
  if (/email.*already/i.test(rawMessage)) message = "Аккаунт с таким email уже существует";
  if (/invalid.*credentials|invalid email or password/i.test(rawMessage)) message = "Неверный email или пароль";
  if (/password.*(short|8)/i.test(rawMessage)) message = "Пароль должен содержать минимум 8 символов";
  if (/invalid email/i.test(rawMessage)) message = "Некорректный email";
  return new RelayError(response.status, message, code);
}

export class RelayClient {
  private origin = "";
  private accessToken = "";
  private refreshToken = "";
  private cookie = "";
  private user: User | null = null;

  private acpTarget: AcpTarget | undefined;
  private acpSocket: WebSocket | undefined;
  private acpPending = new Map<string, PendingRequest>();
  private acpNextId = 0;
  private acpClosedByUser = false;
  private acpAttempts = 0;
  private acpReconnectTimer: NodeJS.Timeout | undefined;

  private taskSocket: WebSocket | undefined;
  private taskId: string | undefined;
  private taskClosedByUser = false;
  private taskTerminal = false;
  private taskAttempts = 0;
  private taskReconnectTimer: NodeJS.Timeout | undefined;

  private roomSocket: WebSocket | undefined;
  private streamRoomId: string | undefined;
  private roomStreamClosedByUser = false;
  private roomStreamAttempts = 0;
  private roomReconnectTimer: NodeJS.Timeout | undefined;

  constructor(private readonly store: ProfileStore, private readonly emitEvent: (event: ClientEvent) => void) {}

  authState(): AuthState {
    const origin = this.origin || this.store.activeOrigin() || "";
    const cachedProfile = origin ? this.store.list().find(item => item.origin === origin) : undefined;
    return {
      authenticated: Boolean(this.origin && this.accessToken && this.user),
      origin,
      user: this.user,
      profiles: this.store.list(),
      error: null,
      ...(cachedProfile ? {} : { origin }),
    };
  }

  getOrigin(): string {
    return this.origin;
  }

  getCookie(): string {
    return this.cookie;
  }

  private setSession(origin: string, tokens: SessionTokens, user: User | null): void {
    this.origin = origin;
    this.accessToken = tokens.accessToken;
    this.refreshToken = tokens.refreshToken;
    this.cookie = tokens.cookie ?? "";
    this.user = user;
  }

  private clearCurrent(): void {
    this.disconnectAcp();
    this.stopTaskStream();
    this.disconnectRoomStream();
    this.origin = "";
    this.accessToken = "";
    this.refreshToken = "";
    this.cookie = "";
    this.user = null;
  }

  private loadCached(origin: string): void {
    const session = this.store.getSession(origin);
    if (!session) {
      this.origin = origin;
      this.accessToken = "";
      this.refreshToken = "";
      this.cookie = "";
      this.user = this.store.list().find(item => item.origin === origin)?.user ?? null;
      return;
    }
    this.setSession(origin, session.tokens, session.profile.user ?? null);
  }

  async restore(): Promise<AuthState> {
    const origin = this.store.activeOrigin() ?? this.store.list()[0]?.origin;
    if (!origin) return this.authState();
    this.loadCached(origin);
    if (!this.accessToken) return this.authState();
    try {
      const me = await this.request("GET", "/v1/me");
      const user = asRecord(me.user) as unknown as User;
      if (user && typeof user.id === "string") {
        this.user = user;
        this.store.saveSession(this.origin, user.email, user.displayName || user.email, user, {
          accessToken: this.accessToken, refreshToken: this.refreshToken, cookie: this.cookie,
        });
      }
    } catch (error) {
      if (error instanceof RelayError && (error.status === 401 || error.status === 403)) {
        this.store.clearSession(this.origin);
        this.accessToken = "";
        this.refreshToken = "";
        this.cookie = "";
        this.user = null;
      }
      // Network errors keep the cached session; the UI will retry on demand.
    }
    return this.authState();
  }

  async serverHealth(inputOrigin: string): Promise<HealthInfo> {
    const origin = normalizeOrigin(inputOrigin);
    let response: RawResponse;
    try {
      response = await this.raw(origin, "GET", "/v1/healthz", undefined, undefined, 8_000);
    } catch (error) {
      throw new RelayError(0, error instanceof Error ? error.message : "Не удалось подключиться к Relay-серверу");
    }
    if (response.status >= 400) throw errorFromResponse(response);
    return {
      ok: response.body.ok === true,
      name: String(response.body.name ?? "AgentDeck Relay"),
      version: String(response.body.version ?? ""),
      appVersion: String(response.body.appVersion ?? ""),
      time: typeof response.body.time === "string" ? response.body.time : undefined,
    };
  }

  private async raw(
    origin: string,
    method: string,
    path: string,
    body?: unknown,
    token?: string,
    timeoutMs = 60_000,
  ): Promise<RawResponse> {
    const headers: Record<string, string> = {};
    if (body !== undefined) headers["content-type"] = "application/json";
    if (token) headers.authorization = `Bearer ${token}`;
    let response: Response;
    try {
      response = await fetch(new URL(path, origin), {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      const name = (error as { name?: string }).name;
      if (name === "TimeoutError" || name === "AbortError") throw new RelayError(0, "Relay-сервер не ответил вовремя");
      throw new RelayError(0, "Не удалось связаться с Relay-сервером. Проверьте адрес и подключение к интернету.");
    }
    const cookie = parseCookieHeader(response);
    if (response.status === 204) return { status: response.status, body: {}, cookie };
    let parsed: Record<string, unknown> = {};
    try {
      const text = await response.text();
      if (text) parsed = asRecord(JSON.parse(text));
    } catch {
      parsed = {};
    }
    return { status: response.status, body: parsed, cookie };
  }

  private refreshPromise?: Promise<void>;

  private refreshTokens(): Promise<void> {
    if (!this.refreshPromise) {
      this.refreshPromise = this.performRefresh().finally(() => {
        this.refreshPromise = undefined;
      });
    }
    return this.refreshPromise;
  }

  private async performRefresh(): Promise<void> {
    if (!this.origin || !this.refreshToken) throw new RelayError(401, "Сессия истекла. Войдите снова.");
    const response = await this.raw(this.origin, "POST", "/v1/auth/refresh", { refreshToken: this.refreshToken });
    if (response.status >= 400) throw errorFromResponse(response);
    const accessToken = response.body.accessToken;
    if (typeof accessToken !== "string" || !accessToken) throw new RelayError(401, "Сессия истекла. Войдите снова.");
    this.accessToken = accessToken;
    if (typeof response.body.refreshToken === "string" && response.body.refreshToken) {
      this.refreshToken = response.body.refreshToken;
    }
    if (response.cookie) this.cookie = response.cookie;
    const user = response.body.user as User | undefined;
    if (user && typeof user.id === "string") this.user = user;
    this.store.updateTokens(this.origin, {
      accessToken: this.accessToken, refreshToken: this.refreshToken, cookie: this.cookie,
    });
  }

  private expireSession(): void {
    if (this.origin) this.store.clearSession(this.origin);
    this.accessToken = "";
    this.refreshToken = "";
    this.cookie = "";
    this.user = null;
    this.disconnectAcp();
    this.stopTaskStream();
    this.disconnectRoomStream();
    this.emitEvent({ type: "session-expired" });
  }

  private async request(method: string, path: string, body?: unknown, timeoutMs = 60_000): Promise<Record<string, unknown>> {
    if (!this.origin || !this.accessToken) throw new RelayError(401, "Требуется вход в аккаунт");
    let response: RawResponse;
    try {
      response = await this.raw(this.origin, method, path, body, this.accessToken, timeoutMs);
    } catch (error) {
      if (error instanceof RelayError) throw error;
      throw new RelayError(0, "Не удалось связаться с Relay-сервером");
    }
    if (response.status === 401) {
      try {
        await this.refreshTokens();
      } catch (error) {
        const authFailure = error instanceof RelayError
          && (error.status === 401 || error.status === 403 || error.status === 400);
        if (authFailure) this.expireSession();
        throw error;
      }
      response = await this.raw(this.origin, method, path, body, this.accessToken, timeoutMs);
      if (response.status === 401) {
        this.expireSession();
        throw new RelayError(401, "Сессия истекла. Войдите снова.");
      }
    }
    if (response.status >= 400) throw errorFromResponse(response);
    if (response.cookie) this.cookie = response.cookie;
    return response.body;
  }

  async login(input: { origin: string; email: string; password: string; displayName?: string; register?: boolean }): Promise<AuthState> {
    const origin = normalizeOrigin(input.origin);
    const email = input.email.trim();
    const password = input.password;
    if (!email) throw new RelayError(400, "Укажите email");
    if (!password) throw new RelayError(400, "Укажите пароль");
    if (input.register && password.length < 8) throw new RelayError(400, "Пароль должен содержать минимум 8 символов");
    const body: Record<string, unknown> = { email, password };
    if (input.register && input.displayName?.trim()) body.displayName = input.displayName.trim();
    const response = await this.raw(origin, "POST", `/v1/auth/${input.register ? "register" : "login"}`, body);
    if (response.status >= 400) throw errorFromResponse(response);
    const accessToken = response.body.accessToken;
    const refreshToken = response.body.refreshToken;
    const user = response.body.user as User | undefined;
    if (typeof accessToken !== "string" || typeof refreshToken !== "string" || !user?.id) {
      throw new RelayError(500, "Relay вернул некорректный ответ авторизации");
    }
    this.clearCurrent();
    const tokens: SessionTokens = { accessToken, refreshToken, ...(response.cookie ? { cookie: response.cookie } : {}) };
    this.setSession(origin, tokens, user);
    this.store.saveSession(origin, user.email || email, user.displayName || email, user, tokens);
    return this.authState();
  }

  async switchProfile(originInput: string): Promise<AuthState> {
    const origin = normalizeOrigin(originInput);
    this.clearCurrent();
    this.loadCached(origin);
    this.store.setActive(origin);
    if (!this.accessToken) return this.authState();
    try {
      const me = await this.request("GET", "/v1/me");
      const user = asRecord(me.user) as unknown as User;
      if (user && typeof user.id === "string") {
        this.user = user;
        this.store.saveSession(origin, user.email, user.displayName || user.email, user, {
          accessToken: this.accessToken, refreshToken: this.refreshToken, cookie: this.cookie,
        });
      }
    } catch (error) {
      if (error instanceof RelayError && (error.status === 401 || error.status === 403)) {
        this.store.clearSession(origin);
        this.accessToken = "";
        this.refreshToken = "";
        this.cookie = "";
        this.user = null;
      }
    }
    return this.authState();
  }

  async logout(): Promise<AuthState> {
    if (this.origin && this.accessToken) {
      try {
        await this.request("POST", "/v1/auth/logout");
      } catch {
        // Local logout must still succeed if the relay is unreachable.
      }
    }
    const origin = this.origin;
    this.disconnectAcp();
    this.stopTaskStream();
    if (origin) this.store.clearSession(origin);
    this.accessToken = "";
    this.refreshToken = "";
    this.cookie = "";
    this.user = null;
    return this.authState();
  }

  removeProfile(origin: string): AuthState {
    if (this.origin === origin) {
      this.clearCurrent();
    }
    this.store.removeProfile(origin);
    return this.authState();
  }

  async listHosts(): Promise<HostSummary[]> {
    const data = await this.request("GET", "/v1/hosts");
    return Array.isArray(data.hosts) ? data.hosts as HostSummary[] : [];
  }

  async createPairingCode(): Promise<PairingInfo> {
    const data = await this.request("POST", "/v1/pairing/codes", {});
    if (typeof data.code !== "string" || typeof data.expiresAt !== "string") {
      throw new RelayError(500, "Relay не вернул код привязки");
    }
    return {
      code: data.code,
      expiresAt: data.expiresAt,
      hostCommandHint: typeof data.hostCommandHint === "string" ? data.hostCommandHint : undefined,
      origin: this.origin,
    };
  }

  async renameHost(hostId: string, name: string): Promise<void> {
    const trimmed = name.trim();
    if (!trimmed) throw new RelayError(400, "Имя компьютера не может быть пустым");
    await this.request("PATCH", `/v1/hosts/${encodeURIComponent(hostId)}`, { name: trimmed });
  }

  async deleteHost(hostId: string): Promise<void> {
    await this.request("DELETE", `/v1/hosts/${encodeURIComponent(hostId)}`);
  }

  async getWorkspaces(hostId: string): Promise<string[]> {
    const data = await this.request("GET", `/v1/hosts/${encodeURIComponent(hostId)}/workspaces`);
    return Array.isArray(data.allowedWorkspaces) ? data.allowedWorkspaces.filter((item): item is string => typeof item === "string") : [];
  }

  async updateWorkspaces(hostId: string, allowedWorkspaces: string[]): Promise<string[]> {
    const data = await this.request("PATCH", `/v1/hosts/${encodeURIComponent(hostId)}/workspaces`, { allowedWorkspaces });
    return Array.isArray(data.allowedWorkspaces) ? data.allowedWorkspaces.filter((item): item is string => typeof item === "string") : allowedWorkspaces;
  }

  async browseWorkspaces(hostId: string, path?: string): Promise<WorkspaceBrowseResult> {
    const body = path ? { path } : {};
    const data = await this.request("POST", `/v1/hosts/${encodeURIComponent(hostId)}/workspaces/browse`, body);
    return data as unknown as WorkspaceBrowseResult;
  }

  async getHostLogs(hostId: string, lines = 300): Promise<HostLogs> {
    const data = await this.request("GET", `/v1/hosts/${encodeURIComponent(hostId)}/logs`);
    return {
      path: typeof data.path === "string" ? data.path : "",
      lines: Array.isArray(data.lines) ? data.lines.filter((line): line is string => typeof line === "string") : [],
    };
  }

  async rescanAgents(hostId: string): Promise<AgentInfo[]> {
    const data = await this.request("POST", `/v1/hosts/${encodeURIComponent(hostId)}/rescan`, {});
    return Array.isArray(data.agents) ? data.agents as AgentInfo[] : [];
  }

  async agentControl(hostId: string, agentId: string, action: "start" | "stop"): Promise<unknown> {
    if (action !== "start" && action !== "stop") throw new RelayError(400, "Некорректное действие");
    return this.request("POST", `/v1/hosts/${encodeURIComponent(hostId)}/agents/${encodeURIComponent(agentId)}/${action}`, {});
  }

  async addAgent(hostId: string, draft: AgentDraft): Promise<AgentInfo> {
    const data = await this.request("POST", `/v1/hosts/${encodeURIComponent(hostId)}/agents`, draft);
    return data.agent as AgentInfo;
  }

  async updateAgent(hostId: string, agentId: string, patch: Partial<AgentDraft> & { enabled?: boolean }): Promise<AgentInfo> {
    const data = await this.request("PATCH", `/v1/hosts/${encodeURIComponent(hostId)}/agents/${encodeURIComponent(agentId)}`, patch);
    return data.agent as AgentInfo;
  }

  async removeAgent(hostId: string, agentId: string): Promise<void> {
    await this.request("DELETE", `/v1/hosts/${encodeURIComponent(hostId)}/agents/${encodeURIComponent(agentId)}`);
  }

  async createTask(hostId: string, agentId: string, prompt: string, cwd?: string): Promise<TaskInfo> {
    if (!prompt.trim()) throw new RelayError(400, "Введите задачу");
    const body: Record<string, unknown> = { prompt };
    if (cwd?.trim()) body.cwd = cwd.trim();
    const data = await this.request("POST", `/v1/hosts/${encodeURIComponent(hostId)}/agents/${encodeURIComponent(agentId)}/tasks`, body, 120_000);
    if (typeof data.taskId !== "string") throw new RelayError(500, "Relay не вернул ID задачи");
    return {
      id: data.taskId,
      hostId,
      agentId,
      status: typeof data.status === "string" ? data.status : "running",
      startedAt: new Date().toISOString(),
      exitCode: null,
    };
  }

  async getTask(taskId: string): Promise<TaskInfo> {
    const data = await this.request("GET", `/v1/tasks/${encodeURIComponent(taskId)}`);
    return data.task as TaskInfo;
  }

  async cancelTask(taskId: string): Promise<void> {
    await this.request("POST", `/v1/tasks/${encodeURIComponent(taskId)}/cancel`, {});
  }

  async listRooms(): Promise<Room[]> {
    const data = await this.request("GET", "/v1/rooms");
    return Array.isArray(data.rooms) ? data.rooms as Room[] : [];
  }

  async listRoomInvitations(): Promise<RoomInvitationView[]> {
    const data = await this.request("GET", "/v1/rooms/invitations");
    return Array.isArray(data.invitations) ? data.invitations as RoomInvitationView[] : [];
  }

  async declineRoomInvitation(roomId: string): Promise<void> {
    await this.request("POST", `/v1/rooms/${encodeURIComponent(roomId)}/invitations/decline`, {});
  }

  async enableRoomHost(roomId: string, hostId: string): Promise<Room> {
    const data = await this.request("POST", `/v1/rooms/${encodeURIComponent(roomId)}/hosts/${encodeURIComponent(hostId)}/enable`);
    return data.room as Room;
  }

  async disableRoomHost(roomId: string, hostId: string): Promise<Room> {
    const data = await this.request("DELETE", `/v1/rooms/${encodeURIComponent(roomId)}/hosts/${encodeURIComponent(hostId)}/enable`);
    return data.room as Room;
  }

  async createRoom(input: { name: string; projectPath: string; hostIds?: string[] }): Promise<Room> {
    const data = await this.request("POST", "/v1/rooms", input);
    return data.room as Room;
  }

  async getRoom(roomId: string): Promise<Room> {
    const data = await this.request("GET", `/v1/rooms/${encodeURIComponent(roomId)}`);
    return data.room as Room;
  }

  async renameRoom(roomId: string, name: string): Promise<Room> {
    const data = await this.request("PATCH", `/v1/rooms/${encodeURIComponent(roomId)}`, { name });
    return data.room as Room;
  }

  async updateRoom(roomId: string, patch: { name?: string; projectPath?: string }): Promise<Room> {
    const data = await this.request("PATCH", `/v1/rooms/${encodeURIComponent(roomId)}`, patch);
    return data.room as Room;
  }

  async deleteRoom(roomId: string): Promise<void> {
    await this.request("DELETE", `/v1/rooms/${encodeURIComponent(roomId)}`);
  }

  async listAdminUsers(): Promise<AdminUserSummary[]> {
    const data = await this.request("GET", "/v1/admin/users");
    return Array.isArray(data.users) ? data.users as AdminUserSummary[] : [];
  }

  async inviteRoomMember(roomId: string, userId: string): Promise<void> {
    await this.request("POST", `/v1/rooms/${encodeURIComponent(roomId)}/members`, { userId });
  }

  async setRoomMemberRole(roomId: string, userId: string, role: "admin" | "member"): Promise<Room> {
    const data = await this.request("PATCH", `/v1/rooms/${encodeURIComponent(roomId)}/members/${encodeURIComponent(userId)}`, { role });
    return data.room as Room;
  }

  async joinRoom(roomId: string): Promise<Room> {
    const data = await this.request("POST", `/v1/rooms/${encodeURIComponent(roomId)}/join`);
    return data.room as Room;
  }

  async leaveRoom(roomId: string): Promise<void> {
    await this.request("POST", `/v1/rooms/${encodeURIComponent(roomId)}/leave`);
  }

  async removeRoomMember(roomId: string, userId: string): Promise<void> {
    await this.request("DELETE", `/v1/rooms/${encodeURIComponent(roomId)}/members/${encodeURIComponent(userId)}`);
  }

  async getRoomTeam(roomId: string): Promise<RoomTeam> {
    const data = await this.request("GET", `/v1/rooms/${encodeURIComponent(roomId)}/team`);
    return data.team as RoomTeam;
  }

  async setRoomTeam(roomId: string, team: RoomTeam): Promise<RoomTeam> {
    const data = await this.request("POST", `/v1/rooms/${encodeURIComponent(roomId)}/team`, team);
    return data.team as RoomTeam;
  }

  async getRoomCatalog(roomId: string): Promise<RoomTeamCatalog> {
    const data = await this.request("GET", `/v1/rooms/${encodeURIComponent(roomId)}/catalog`);
    return data.catalog as RoomTeamCatalog;
  }

  async roomCommand(roomId: string, cmd: string, payload: Record<string, unknown> = {}): Promise<unknown> {
    const base = `/v1/rooms/${encodeURIComponent(roomId)}`;
    const taskId = typeof payload.taskId === "string" ? payload.taskId : "";
    if (cmd === "rooms.tasks.create") {
      return this.request("POST", `${base}/tasks`, payload);
    }
    if (cmd === "rooms.tasks.claim" || cmd === "rooms.tasks.finish") {
      const action = cmd === "rooms.tasks.claim" ? "claim" : "finish";
      const body: Record<string, unknown> = { ...payload };
      delete body.taskId;
      return this.request("POST", `${base}/tasks/${encodeURIComponent(taskId)}/${action}`, body);
    }
    if (cmd === "rooms.tasks.dispatch" || cmd === "rooms.tasks.cancel" || cmd === "rooms.tasks.retry") {
      const action = cmd.slice("rooms.tasks.".length);
      const body: Record<string, unknown> = { ...payload };
      delete body.taskId;
      return this.request("POST", `${base}/tasks/${encodeURIComponent(taskId)}/${action}`, body);
    }
    if (cmd === "rooms.tasks.get") {
      return this.request("GET", `${base}/tasks/${encodeURIComponent(taskId)}`);
    }
    if (cmd === "rooms.tasks.list") {
      const data = await this.request("GET", `${base}/tasks`);
      return data;
    }
    if (cmd === "rooms.knowledge.list") {
      const data = await this.request("GET", `${base}/knowledge`);
      return data;
    }
    throw new Error(`Неизвестная комнатная команда ${cmd}`);
  }

  async readRoomKnowledge(roomId: string, filename: string): Promise<RoomKnowledgeDocument> {
    const data = await this.request("GET", `/v1/rooms/${encodeURIComponent(roomId)}/knowledge/${encodeURIComponent(filename)}`);
    return data.document as RoomKnowledgeDocument;
  }

  async publishRoomKnowledge(roomId: string, input: { title?: string; filename?: string; content: string }): Promise<unknown> {
    return this.request("POST", `/v1/rooms/${encodeURIComponent(roomId)}/knowledge`, input);
  }

  async deleteRoomKnowledge(roomId: string, filename: string): Promise<void> {
    await this.request("DELETE", `/v1/rooms/${encodeURIComponent(roomId)}/knowledge/${encodeURIComponent(filename)}`);
  }

  async listRoomMessages(roomId: string, limit = 100): Promise<RoomMessage[]> {
    const data = await this.request("GET", `/v1/rooms/${encodeURIComponent(roomId)}/messages?limit=${encodeURIComponent(String(limit))}`);
    return Array.isArray(data.messages) ? data.messages as RoomMessage[] : [];
  }

  async postRoomMessage(roomId: string, input: { text: string; triggerLeader?: boolean; taskId?: string }): Promise<Record<string, unknown>> {
    return this.request("POST", `/v1/rooms/${encodeURIComponent(roomId)}/messages`, input);
  }

  async listRoomEvents(roomId: string, limit = 100): Promise<RoomEvent[]> {
    const data = await this.request("GET", `/v1/rooms/${encodeURIComponent(roomId)}/events?limit=${encodeURIComponent(String(limit))}`);
    return Array.isArray(data.events) ? data.events as RoomEvent[] : [];
  }

  connectRoomStream(roomId: string): void {
    if (!roomId || !this.origin || !this.accessToken) return;
    if (this.streamRoomId === roomId && this.roomSocket && this.roomSocket.readyState <= WebSocket.OPEN) return;
    this.disconnectRoomStream();
    this.streamRoomId = roomId;
    this.roomStreamClosedByUser = false;
    this.roomStreamAttempts = 0;
    this.openRoomSocket();
  }

  private openRoomSocket(): void {
    const roomId = this.streamRoomId;
    if (!roomId || !this.origin || !this.accessToken || this.roomStreamClosedByUser) return;
    const ws = new WebSocket(this.socketUrl(`/v1/rooms/${encodeURIComponent(roomId)}/stream`), {
      headers: { Authorization: `Bearer ${this.accessToken}` },
      handshakeTimeout: 20_000,
      perMessageDeflate: false,
    });
    this.roomSocket = ws;
    ws.on("open", () => {
      if (this.roomSocket === ws) this.roomStreamAttempts = 0;
    });
    ws.on("message", (data, isBinary) => {
      if (isBinary || this.roomSocket !== ws) return;
      try {
        const event = asRecord(JSON.parse(data.toString()));
        this.emitEvent({ type: "room-event", roomId, event });
      } catch { /* ignore malformed frame */ }
    });
    ws.on("error", () => {});
    ws.on("close", code => {
      if (this.roomSocket !== ws) return;
      this.roomSocket = undefined;
      if (this.roomStreamClosedByUser || this.streamRoomId !== roomId || code === 1008) return;
      const delay = Math.min(15_000, 1_500 * 2 ** Math.min(3, this.roomStreamAttempts));
      this.roomStreamAttempts += 1;
      this.roomReconnectTimer = setTimeout(() => {
        if (this.streamRoomId === roomId && !this.roomStreamClosedByUser) this.openRoomSocket();
      }, delay);
      this.roomReconnectTimer.unref();
    });
  }

  disconnectRoomStream(): void {
    this.roomStreamClosedByUser = true;
    this.streamRoomId = undefined;
    if (this.roomReconnectTimer) {
      clearTimeout(this.roomReconnectTimer);
      this.roomReconnectTimer = undefined;
    }
    const ws = this.roomSocket;
    this.roomSocket = undefined;
    if (ws && ws.readyState !== WebSocket.CLOSED) {
      try { ws.terminate(); } catch { /* ignore */ }
    }
  }

  private socketUrl(path: string): URL {
    const url = new URL(path, this.origin);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    return url;
  }

  startTaskStream(taskId: string): void {
    this.stopTaskStream();
    this.taskId = taskId;
    this.taskClosedByUser = false;
    this.taskTerminal = false;
    this.taskAttempts = 0;
    this.openTaskSocket();
  }

  private openTaskSocket(): void {
    const taskId = this.taskId;
    if (!taskId || !this.origin) return;
    const ws = new WebSocket(this.socketUrl(`/v1/tasks/${encodeURIComponent(taskId)}/stream`), {
      headers: { Authorization: `Bearer ${this.accessToken}` },
      handshakeTimeout: 20_000,
      perMessageDeflate: false,
    });
    this.taskSocket = ws;
    ws.on("open", () => {
      if (this.taskSocket !== ws) return;
      this.taskAttempts = 0;
      this.emitEvent({ type: "task-stream", taskId, state: "open" });
    });
    ws.on("message", (data, isBinary) => {
      if (isBinary || this.taskSocket !== ws) return;
      try {
        const frame = JSON.parse(data.toString()) as Record<string, unknown>;
        if (frame.type === "status") {
          const status = String(frame.status ?? "");
          if (status === "done" || status === "error" || status === "cancelled") this.taskTerminal = true;
        }
        this.emitEvent({ type: "task-frame", taskId, frame });
      } catch {
        // Ignore malformed frames.
      }
    });
    ws.on("error", () => {
      // The close handler notifies the renderer and reconnects if needed.
    });
    ws.on("close", () => {
      if (this.taskSocket !== ws) return;
      this.taskSocket = undefined;
      this.emitEvent({ type: "task-stream", taskId, state: "closed" });
      if (this.taskClosedByUser || this.taskTerminal || this.taskId !== taskId) return;
      const delay = Math.min(10_000, 1_000 * 2 ** Math.min(3, this.taskAttempts));
      this.taskAttempts += 1;
      this.taskReconnectTimer = setTimeout(() => {
        if (this.taskId === taskId && !this.taskClosedByUser) this.openTaskSocket();
      }, delay);
      this.taskReconnectTimer.unref();
    });
  }

  stopTaskStream(): void {
    this.taskClosedByUser = true;
    this.taskId = undefined;
    if (this.taskReconnectTimer) {
      clearTimeout(this.taskReconnectTimer);
      this.taskReconnectTimer = undefined;
    }
    const ws = this.taskSocket;
    this.taskSocket = undefined;
    if (ws && ws.readyState !== WebSocket.CLOSED) {
      try { ws.terminate(); } catch { /* ignore */ }
    }
  }

  connectAcp(hostId: string, agentId: string): void {
    if (!this.origin || !this.accessToken) throw new RelayError(401, "Требуется вход в аккаунт");
    this.disconnectAcp();
    this.acpTarget = { hostId, agentId };
    this.acpClosedByUser = false;
    this.acpAttempts = 0;
    this.openAcpSocket();
  }

  private rejectAcpPending(message: string): void {
    for (const pending of this.acpPending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error(message));
    }
    this.acpPending.clear();
  }

  private openAcpSocket(): void {
    const target = this.acpTarget;
    if (!target || !this.origin || this.acpClosedByUser) return;
    if (this.acpReconnectTimer) {
      clearTimeout(this.acpReconnectTimer);
      this.acpReconnectTimer = undefined;
    }
    this.emitEvent({ type: "acp-state", state: "connecting", hostId: target.hostId, agentId: target.agentId });
    const ws = new WebSocket(this.socketUrl(`/v1/acp/${encodeURIComponent(target.hostId)}/${encodeURIComponent(target.agentId)}`), {
      headers: { Authorization: `Bearer ${this.accessToken}` },
      handshakeTimeout: 20_000,
      perMessageDeflate: false,
    });
    this.acpSocket = ws;
    let rejected = false;
    ws.on("unexpected-response", (_request, response) => {
      rejected = true;
      const status = response.statusCode ?? 0;
      response.resume();
      if (status === 401) {
        void this.refreshTokens().then(() => {
          if (this.acpSocket === ws) this.acpSocket = undefined;
          if (this.acpTarget === target && !this.acpClosedByUser) this.openAcpSocket();
        }).catch(() => this.expireSession());
      } else {
        this.emitEvent({ type: "acp-state", state: "error", hostId: target.hostId, agentId: target.agentId, error: `Ошибка подключения (HTTP ${status})` });
      }
      try { ws.terminate(); } catch { /* ignore */ }
    });
    ws.on("open", () => {
      if (this.acpSocket !== ws) return;
      this.acpAttempts = 0;
      this.emitEvent({ type: "acp-state", state: "open", hostId: target.hostId, agentId: target.agentId });
    });
    ws.on("message", (data, isBinary) => {
      if (isBinary || this.acpSocket !== ws) return;
      let message: Record<string, unknown>;
      try {
        message = asRecord(JSON.parse(data.toString()));
      } catch {
        return;
      }
      if (message.id !== undefined && message.method === undefined) {
        const pending = this.acpPending.get(String(message.id));
        if (pending) {
          clearTimeout(pending.timer);
          this.acpPending.delete(String(message.id));
          const error = asRecord(message.error);
          if (message.error !== undefined) {
            pending.reject(new Error(typeof error.message === "string" ? error.message : "Ошибка ACP"));
          } else {
            pending.resolve(message.result);
          }
        }
        return;
      }
      this.emitEvent({ type: "acp-message", message });
    });
    ws.on("error", error => {
      if (rejected || this.acpSocket !== ws) return;
      this.emitEvent({ type: "acp-state", state: "error", hostId: target.hostId, agentId: target.agentId, error: error.message });
    });
    ws.on("close", (code, reason) => {
      if (this.acpSocket !== ws) return;
      this.acpSocket = undefined;
      this.rejectAcpPending("Соединение с агентом закрыто");
      if (rejected) return;
      const reasonText = reason?.toString() || "";
      const error = code === 1008 ? (reasonText || "Сессия закрыта сервером") : undefined;
      this.emitEvent({ type: "acp-state", state: "closed", hostId: target.hostId, agentId: target.agentId, error });
      if (this.acpClosedByUser || this.acpTarget !== target || code === 1008) return;
      const delay = Math.min(10_000, 1_500 * 2 ** Math.min(3, this.acpAttempts));
      this.acpAttempts += 1;
      this.acpReconnectTimer = setTimeout(() => {
        if (this.acpTarget === target && !this.acpClosedByUser) this.openAcpSocket();
      }, delay);
      this.acpReconnectTimer.unref();
    });
  }

  disconnectAcp(): void {
    this.acpClosedByUser = true;
    this.acpTarget = undefined;
    if (this.acpReconnectTimer) {
      clearTimeout(this.acpReconnectTimer);
      this.acpReconnectTimer = undefined;
    }
    this.rejectAcpPending("Соединение закрыто");
    const ws = this.acpSocket;
    this.acpSocket = undefined;
    if (ws && ws.readyState !== WebSocket.CLOSED) {
      try { ws.terminate(); } catch { /* ignore */ }
    }
  }

  acpRequest(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const ws = this.acpSocket;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error("Нет соединения с агентом"));
    }
    const id = ++this.acpNextId;
    const timeoutMs = method === "session/prompt" ? 1_800_000 : 120_000;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.acpPending.delete(String(id));
        reject(new Error("Таймаут запроса к агенту"));
      }, timeoutMs);
      timer.unref();
      this.acpPending.set(String(id), { resolve, reject, timer });
      try {
        ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
      } catch (error) {
        clearTimeout(timer);
        this.acpPending.delete(String(id));
        reject(error instanceof Error ? error : new Error("Не удалось отправить запрос"));
      }
    });
  }

  acpPermissionResponse(requestId: unknown, optionId: string | null): void {
    const ws = this.acpSocket;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    const result = optionId
      ? { outcome: { outcome: "selected", optionId } }
      : { outcome: { outcome: "cancelled" } };
    ws.send(JSON.stringify({ jsonrpc: "2.0", id: requestId, result }));
  }

  async bootstrapUi(hostId: string, agentId: string): Promise<string> {
    if (!this.origin) throw new RelayError(401, "Требуется вход в аккаунт");
    if (!this.cookie) {
      try {
        await this.refreshTokens();
      } catch {
        throw new RelayError(401, "Не удалось создать сессию Web UI. Войдите снова.");
      }
    }
    const data = await this.request("POST", `/v1/hosts/${encodeURIComponent(hostId)}/ui/bootstrap`, { agentId });
    const enterPath = typeof data.enterPath === "string" ? data.enterPath : "";
    if (!enterPath.startsWith("/")) throw new RelayError(500, "Relay не вернул путь Web UI");
    return new URL(enterPath, this.origin).toString();
  }

  async listHostPorts(hostId: string): Promise<import("./shared.ts").HostPortsResult> {
    const data = await this.request("GET", `/v1/hosts/${encodeURIComponent(hostId)}/ports`);
    return {
      ports: Array.isArray(data.ports) ? data.ports as import("./shared.ts").ListeningPort[] : [],
      allowedPorts: Array.isArray(data.allowedPorts) ? data.allowedPorts as number[] : [],
    };
  }

  async openHostPort(hostId: string, port: number): Promise<Record<string, unknown>> {
    return this.request("POST", `/v1/hosts/${encodeURIComponent(hostId)}/ports/${encodeURIComponent(String(port))}/open`, {});
  }

  async closeHostPort(hostId: string, port: number): Promise<Record<string, unknown>> {
    return this.request("DELETE", `/v1/hosts/${encodeURIComponent(hostId)}/ports/${encodeURIComponent(String(port))}`);
  }

  async listWorktrees(hostId: string, cwd: string): Promise<{ worktrees: import("./shared.ts").WorktreeInfo[] }> {
    const data = await this.request("POST", `/v1/hosts/${encodeURIComponent(hostId)}/git/worktrees/list`, { cwd });
    return {
      worktrees: Array.isArray(data.worktrees) ? data.worktrees as import("./shared.ts").WorktreeInfo[] : [],
    };
  }

  async createWorktree(hostId: string, input: { cwd: string; name: string; baseBranch?: string }): Promise<Record<string, unknown>> {
    return this.request("POST", `/v1/hosts/${encodeURIComponent(hostId)}/git/worktrees`, input);
  }

  async listCheckpoints(hostId: string, cwd: string, sessionId: string): Promise<{ checkpoints: import("./shared.ts").CheckpointInfo[] }> {
    const data = await this.request("POST", `/v1/hosts/${encodeURIComponent(hostId)}/git/checkpoints/list`, { cwd, sessionId });
    return {
      checkpoints: Array.isArray(data.checkpoints) ? data.checkpoints as import("./shared.ts").CheckpointInfo[] : [],
    };
  }

  async createCheckpoint(hostId: string, input: { cwd: string; sessionId: string; label?: string }): Promise<import("./shared.ts").CheckpointInfo> {
    const data = await this.request("POST", `/v1/hosts/${encodeURIComponent(hostId)}/git/checkpoints`, input);
    return data as unknown as import("./shared.ts").CheckpointInfo;
  }

  async diffCheckpoint(hostId: string, input: { cwd: string; fromOid: string; toOid?: string }): Promise<import("./shared.ts").CheckpointDiffResult> {
    const data = await this.request("POST", `/v1/hosts/${encodeURIComponent(hostId)}/git/checkpoints/diff`, input);
    return data as unknown as import("./shared.ts").CheckpointDiffResult;
  }

  async rollbackCheckpoint(hostId: string, input: { cwd: string; sessionId: string; targetOid: string }): Promise<Record<string, unknown>> {
    return this.request("POST", `/v1/hosts/${encodeURIComponent(hostId)}/git/checkpoints/rollback`, input);
  }

  async gitCommit(hostId: string, input: { cwd: string; message: string; addAll?: boolean }): Promise<Record<string, unknown>> {
    return this.request("POST", `/v1/hosts/${encodeURIComponent(hostId)}/git/commit`, input);
  }

  async gitPush(hostId: string, input: { cwd: string; remote?: string; branch?: string; setUpstream?: boolean }): Promise<Record<string, unknown>> {
    return this.request("POST", `/v1/hosts/${encodeURIComponent(hostId)}/git/push`, input);
  }

  async createPullRequest(hostId: string, input: { cwd: string; title: string; body?: string; base?: string; draft?: boolean }): Promise<Record<string, unknown>> {
    return this.request("POST", `/v1/hosts/${encodeURIComponent(hostId)}/git/pr`, input);
  }

  async getPrStatus(hostId: string, input: { cwd: string; pr?: string }): Promise<import("./shared.ts").PrEvaluationInfo> {
    const data = await this.request("POST", `/v1/hosts/${encodeURIComponent(hostId)}/git/pr/status`, input);
    return data as unknown as import("./shared.ts").PrEvaluationInfo;
  }

  async listPrWatches(hostId: string): Promise<{ watches: import("./shared.ts").PrWatchInfo[] }> {
    const data = await this.request("GET", `/v1/hosts/${encodeURIComponent(hostId)}/git/pr/watches`);
    return {
      watches: Array.isArray(data.watches) ? data.watches as import("./shared.ts").PrWatchInfo[] : [],
    };
  }

  async startPrWatch(hostId: string, input: { cwd: string; agentId: string; pr?: string; intervalSecs?: number }): Promise<Record<string, unknown>> {
    return this.request("POST", `/v1/hosts/${encodeURIComponent(hostId)}/git/pr/watches`, input);
  }

  async stopPrWatch(hostId: string, watchId: string): Promise<Record<string, unknown>> {
    return this.request("DELETE", `/v1/hosts/${encodeURIComponent(hostId)}/git/pr/watches/${encodeURIComponent(watchId)}`);
  }

  async handoffChat(hostId: string, input: {
    fromAgent: string;
    toAgent: string;
    messages: Array<Record<string, unknown>>;
    tokenCap?: number;
    note?: string;
    cwd?: string;
    run?: boolean;
  }): Promise<import("./shared.ts").HandoffPacket> {
    const data = await this.request("POST", `/v1/hosts/${encodeURIComponent(hostId)}/chats/handoff`, input);
    return data as unknown as import("./shared.ts").HandoffPacket;
  }

  async listGuestLinks(): Promise<{ links: import("./shared.ts").GuestLinkInfo[] }> {
    const data = await this.request("GET", "/v1/guest-links");
    return {
      links: Array.isArray(data.links) ? data.links as import("./shared.ts").GuestLinkInfo[] : [],
    };
  }

  async createGuestLink(input: { roomId?: string; threadId?: string; label?: string; ttlHours?: number }): Promise<import("./shared.ts").GuestLinkInfo> {
    const data = await this.request("POST", "/v1/guest-links", input);
    return data as unknown as import("./shared.ts").GuestLinkInfo;
  }

  async revokeGuestLink(linkId: string): Promise<Record<string, unknown>> {
    return this.request("DELETE", `/v1/guest-links/${encodeURIComponent(linkId)}`);
  }

  async listGuestRequests(linkId: string): Promise<{ linkId: string; requests: import("./shared.ts").GuestPendingRequest[] }> {
    const data = await this.request("GET", `/v1/guest-links/${encodeURIComponent(linkId)}/requests`);
    return {
      linkId: typeof data.linkId === "string" ? data.linkId : linkId,
      requests: Array.isArray(data.requests) ? data.requests as import("./shared.ts").GuestPendingRequest[] : [],
    };
  }

  async approveGuestRequest(linkId: string, reqId: string): Promise<Record<string, unknown>> {
    return this.request("POST", `/v1/guest-links/${encodeURIComponent(linkId)}/requests/${encodeURIComponent(reqId)}/approve`, {});
  }

  async dismissGuestRequest(linkId: string, reqId: string): Promise<Record<string, unknown>> {
    return this.request("POST", `/v1/guest-links/${encodeURIComponent(linkId)}/requests/${encodeURIComponent(reqId)}/dismiss`, {});
  }
}
