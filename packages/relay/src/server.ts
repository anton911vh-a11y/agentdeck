import { createHash, randomBytes } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import WebSocket, { WebSocketServer } from "ws";
import {
  CONTRACT_VERSION, HOST_ID_HEADER, nowIso, randomId, SESSION_COOKIE, uiMountFor, VERSION_HEADER,
  type AgentInfo, type EventFrame, type HostSummary,
} from "../../protocol/src/index.ts";
import { attachAcp } from "./acp.ts";
import { Auth } from "./auth.ts";
import {
  agentError, ApiError, asObject, badRequest, bearer, cookie, field, json, notFound, offline, RateLimits,
  readBody, rejectUpgrade, unauthorized,
} from "./http.ts";
import { Notifier } from "./notify.ts";
import { proxyHeaders, proxyHttp, proxyWs } from "./proxy.ts";
import { digest, equal, expires, isLive, Store, type Host, type StoredLeaderRun } from "./store.ts";
import { LeaderEngine, type LeaderStartResult, type LeaderTaskSpec } from "./leader.ts";
import { Rooms } from "./rooms.ts";
import { Tasks } from "./tasks.ts";
import { Tunnel } from "./tunnel.ts";
import { PWA_ICON_SVG, PWA_MANIFEST, PWA_SW, WEB_CLIENT_HTML, WEB_CLIENT_JS } from "./webClient.ts";

export interface RelayOptions {
  port: number;
  host?: string;
  dataDir: string;
  publicUrl?: string;
  secret?: string;
  allowRegistration?: boolean | "first-user";
  notifier?: Notifier;
  apkPath?: string;
  downloadDir?: string;
  allowPublicApk?: boolean;
  /** Proxy peer IPs/CIDRs allowed to supply X-AgentDeck-Client-IP when TRUST_PROXY=true. */
  trustedProxies?: string[];
  /** Override leader retry backoff base for tests. */
  leaderRetryBaseDelayMs?: number;
  logger?: ((message: string) => void) | { info?(message: string): void; error?(message: string): void };
}

interface UiRoute { tunnel: Tunnel; port: number; agentId: string }
interface UiTicket extends UiRoute { ownerId: string; hostId: string; launchPath: string; expiresAt: string }
const VERSION = "1.0.0";
const APP_VERSION = process.env.APP_VERSION || "0.0.41";
const parsedVersionCode = Number(process.env.APP_VERSION_CODE);
const APP_VERSION_CODE = Number.isSafeInteger(parsedVersionCode) && parsedVersionCode > 0 ? parsedVersionCode : 41;
const GITHUB_REPO = "anton911vh-a11y/agentdeck";
const DEFAULT_TRUSTED_PROXIES = ["127.0.0.1", "::1"];
const PAIR_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
const UI_PATH = /^\/ui\/([\w-]+)(\/.*)?$/;
const HOST_PATH = /^\/v1\/hosts\/([\w-]+)(?:\/(.*))?$/;
const MUTATING = new Set(["POST", "PUT", "PATCH", "DELETE"]);

function unwrapList(raw: unknown, field: string): unknown[] {
  if (Array.isArray(raw)) return raw;
  const obj = asObject(raw);
  return Array.isArray(obj[field]) ? obj[field] as unknown[] : [];
}

function safeSourceLabel(raw: string): string {
  const cleaned = raw
    .replace(/[^\p{L}\p{N}._ -]+/gu, "-")
    .replace(/^[^\p{L}\p{N}]+/u, "")
    .replace(/[^\p{L}\p{N}]+$/u, "")
    .slice(0, 64);
  return cleaned || "member";
}

function safeKnowledgeFilename(title: string | undefined, explicit: string | undefined): string {
  const source = (explicit?.trim() || title?.trim() || "").replace(/[/\\]/g, "-");
  if (!source) return `note-${Date.now()}.md`;
  let cleaned = source
    .replace(/[^\p{L}\p{N}._ -]+/gu, "-")
    .replace(/^[^\p{L}\p{N}]+/u, "")
    .replace(/[^\p{L}\p{N}]+$/u, "")
    .slice(0, 100);
  if (!cleaned || cleaned === "index.json") cleaned = `note-${Date.now()}`;
  if (!explicit?.trim() && !/\.(md|txt)$/i.test(cleaned)) cleaned += ".md";
  return cleaned;
}

function newCode() {
  const value = Array.from(randomBytes(8), byte => PAIR_ALPHABET[byte & 31]).join("");
  return value.slice(0, 4) + "-" + value.slice(4);
}

function agents(value: unknown): AgentInfo[] {
  if (!Array.isArray(value)) throw badRequest("Invalid agents");
  return value.map(entry => {
    const item = asObject(entry);
    const kind = item.kind;
    if (kind !== "acp" && kind !== "exec") throw badRequest("Invalid agent kind");
    const capabilities = asObject(item.capabilities);
    const status = item.status;
    return {
      ...item, id: field(item, "id", 256), name: field(item, "name", 256), kind,
      status: status === "running" || status === "error" || status === "starting" ? status : "stopped",
      builtin: item.builtin === true,
      capabilities: { ...capabilities, acp: capabilities.acp === undefined ? kind === "acp" : capabilities.acp === true, webUi: capabilities.webUi === true },
    };
  });
}

function parseTarget(req: IncomingMessage) {
  const target = req.url ?? "/";
  if (!target.startsWith("/") || target.startsWith("//")) throw badRequest("Invalid request target");
  const separator = target.indexOf("?");
  return separator < 0
    ? { pathname: target, search: "" }
    : { pathname: target.slice(0, separator), search: target.slice(separator) };
}

function publicOrigin(input: string) {
  const url = new URL(input);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password ||
      url.pathname !== "/" || url.search || url.hash) throw new Error("PUBLIC_URL must be an HTTP(S) origin");
  return url;
}

function normalizedIp(raw: string): string {
  let value = raw.trim().toLowerCase();
  if (value.startsWith("[") && value.includes("]")) value = value.slice(1, value.indexOf("]"));
  if (value.startsWith("::ffff:") && value.includes(".")) value = value.slice(7);
  return value.split("%")[0];
}

function ipv4Parts(ip: string): number[] | undefined {
  const parts = ip.split(".");
  if (parts.length !== 4) return undefined;
  const nums = parts.map(part => /^\d{1,3}$/.test(part) ? Number(part) : NaN);
  return nums.every(num => Number.isInteger(num) && num >= 0 && num <= 255) ? nums : undefined;
}

function matchesProxy(remote: string, rule: string): boolean {
  const peer = normalizedIp(remote);
  const normalizedRule = normalizedIp(rule);
  if (!peer || !normalizedRule) return false;
  if (!normalizedRule.includes("/")) return peer === normalizedRule;
  const [network, bitsRaw] = normalizedRule.split("/");
  const bits = Number(bitsRaw);
  if (!Number.isInteger(bits) || bits < 0 || bits > 32) return false;
  const peerParts = ipv4Parts(peer);
  const networkParts = ipv4Parts(network);
  if (!peerParts || !networkParts) return false;
  const toNumber = (parts: number[]) => ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
  if (bits === 0) return true;
  const mask = (0xffffffff << (32 - bits)) >>> 0;
  return (toNumber(peerParts) & mask) === (toNumber(networkParts) & mask);
}

function isTrustedProxy(remote: string | undefined, rules: string[]): boolean {
  if (!remote) return false;
  return rules.some(rule => matchesProxy(remote, rule));
}

function parseTrustedProxies(value: string | undefined): string[] {
  const entries = (value ?? "").split(",").map(item => item.trim()).filter(Boolean);
  return entries.length ? entries : DEFAULT_TRUSTED_PROXIES;
}

function leaderTaskInput(task: Record<string, unknown>, overrides: Record<string, unknown>): LeaderTaskSpec | undefined {
  const id = typeof task.taskId === "string" ? task.taskId
    : typeof task.id === "string" ? task.id
    : typeof overrides.taskId === "string" ? overrides.taskId : "";
  if (!id) return undefined;
  const title = (typeof task.title === "string" && task.title.trim() ? task.title
    : typeof overrides.title === "string" && overrides.title.trim() ? overrides.title
    : typeof task.prompt === "string" && task.prompt.trim() ? task.prompt
    : typeof overrides.prompt === "string" ? overrides.prompt : "").trim();
  if (!title) return undefined;
  const prompt = typeof task.prompt === "string" && task.prompt.trim() ? task.prompt
    : typeof overrides.prompt === "string" && overrides.prompt.trim() ? overrides.prompt : undefined;
  const assignee = typeof task.assignee === "string" && task.assignee.trim() ? task.assignee.trim()
    : typeof overrides.assignee === "string" && overrides.assignee.trim() ? overrides.assignee.trim() : undefined;
  const maxAttempts = typeof overrides.maxAttempts === "number" && Number.isFinite(overrides.maxAttempts)
    ? overrides.maxAttempts
    : typeof task.maxAttempts === "number" && Number.isFinite(task.maxAttempts) ? task.maxAttempts : undefined;
  const subtasks = overrides.subtasks !== undefined ? overrides.subtasks : task.subtasks;
  return { id, title, prompt, subtasks, maxAttempts, assignee };
}

export async function createRelayServer(options: RelayOptions) {
  const bindHost = options.host ?? "127.0.0.1";
  const trustedProxies = options.trustedProxies ?? parseTrustedProxies(process.env.TRUSTED_PROXIES);
  let origin = options.publicUrl ? publicOrigin(options.publicUrl) : undefined;
  const store = new Store(options.dataDir, options.secret);
  const tasks = new Tasks(store);
  const rooms = new Rooms(store, id => Boolean(tunnels.get(id)?.online));
  const limits = new RateLimits();
  const notifier = options.notifier ?? new Notifier();
  const tunnels = new Map<string, Tunnel>();
  const tickets = new Map<string, UiTicket>();
  const uiRoutes = new Map<string, UiRoute>();
  const appSockets = new Map<WebSocket, string>();
  const roomSockets = new Map<string, Set<WebSocket>>();
  const connections = new Set<import("node:net").Socket>();
  const broadcastRoom = (roomId: string, type: string, detail?: Record<string, unknown>) => {
    const clients = roomSockets.get(roomId);
    if (!clients?.size) return;
    const payload = JSON.stringify({ type, roomId, at: nowIso(), ...(detail ? { detail } : {}) });
    for (const ws of clients) {
      if (ws.readyState === WebSocket.OPEN) ws.send(payload);
    }
  };
  const requests = new Set<Promise<void>>();
  const wsServer = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 * 1024, perMessageDeflate: false });
  let auth: Auth;
  const mountKey = (sessionId: string, hostId: string) => sessionId + "/" + hostId;
  const log = (message: string, error = false) => {
    if (typeof options.logger === "function") options.logger(message);
    else if (error) options.logger?.error?.(message);
    else options.logger?.info?.(message);
  };
  const errorFor = (error: unknown) => {
    if (error instanceof ApiError) return error;
    log("Relay request failed", true);
    return new ApiError(500, "internal", "Internal relay error");
  };
  const owns = (ownerId: string, id: string) => {
    const host = store.snapshot.hosts.find(row => row.id === id && row.ownerId === ownerId);
    if (!host) throw notFound();
    return host;
  };
  const connected = (id: string) => {
    const tunnel = tunnels.get(id);
    if (!tunnel?.online) throw offline();
    return tunnel;
  };
  const summary = (host: Host): HostSummary => {
    const tunnel = tunnels.get(host.id);
    return {
      id: host.id, name: host.name, platform: host.platform, version: host.version,
      pairedAt: host.pairedAt, lastSeen: tunnel?.lastSeen ?? host.lastSeen, agents: host.agents,
      online: tunnel?.online ?? false,
    };
  };
  const taskFor = (id: string, ownerId: string) => {
    const task = tasks.get(decodeURIComponent(id));
    if (!task) throw notFound();
    owns(ownerId, task.hostId);
    return task;
  };
  const command = (hostId: string, cmd: string, payload: unknown) => {
    const tunnel = connected(hostId);
    log(`Host ${hostId} command ${cmd}`);
    return tunnel.command(cmd, payload);
  };
  const leader = new LeaderEngine({
    room: roomId => store.snapshot.rooms.find(room => room.id === roomId),
    hosts: () => store.snapshot.hosts.map(host => ({
      id: host.id,
      name: host.name,
      ownerId: host.ownerId,
      online: Boolean(tunnels.get(host.id)?.online),
      agents: host.agents,
    })),
    roomCommand: (roomId, cmd, payload) => {
      const room = store.snapshot.rooms.find(row => row.id === roomId);
      if (!room) throw new ApiError(404, "not-found", "Комната не найдена");
      const roomHost = store.snapshot.hosts.find(row => row.id === room.hostId);
      if (!roomHost) throw new ApiError(403, "forbidden", "Компьютер комнаты недоступен");
      return command(room.hostId, cmd, { ...payload, roomId });
    },
    createTask: async (hostId, agentId, prompt, cwd, model) => {
      const host = store.snapshot.hosts.find(row => row.id === hostId);
      if (!host) throw agentError("Компьютер исполнителя не найден");
      return tasks.create(hostId, agentId, connected(hostId), prompt, cwd, model);
    },
    cancelTask: async (hostId, taskId) => {
      const task = tasks.get(taskId);
      if (!task || task.status !== "running") return;
      try { await command(hostId, "task.cancel", { taskId }); } catch { /* host offline or already done */ }
    },
    onRoomEvent: (roomId, type, detail) => broadcastRoom(roomId, type, detail),
    taskStatus: (_hostId, taskId) => tasks.get(taskId)?.status,
    taskOutput: (hostId, taskId) => tasks.output(hostId, taskId),
    loadRuns: () => store.snapshot.leaderRuns,
    saveRuns: runs => {
      try {
        store.update(data => { data.leaderRuns = runs as StoredLeaderRun[]; });
      } catch (error) {
        log(`Leader state persist failed: ${error instanceof Error ? error.message : String(error)}`, true);
      }
    },
    notifyHostOwner: input => {
      const host = store.snapshot.hosts.find(row => row.id === input.hostId);
      if (host && host.ownerId !== input.ownerId) return;
      const room = store.snapshot.rooms.find(row => row.id === input.roomId);
      const actor = store.snapshot.users.find(user => user.id === input.requestedBy);
      const who = actor?.displayName || actor?.email || "Участник комнаты";
      notifier.notify({
        hostName: host?.name ?? input.hostName ?? input.hostId,
        kind: "task",
        title: `Запущена задача в комнате «${room?.name ?? input.roomId}»`,
        body: `${who} запустил задачу «${input.subtaskTitle || input.taskTitle}» на вашем компьютере`,
      });
    },
    retryBaseDelayMs: options.leaderRetryBaseDelayMs,
    log: (message, error) => log(message, error),
  });
  tasks.onFinished = (hostId, taskId, status) => {
    void leader.onTaskFinished(hostId, taskId, status)
      .catch(error => log(`Leader task finished hook failed: ${error instanceof Error ? error.message : String(error)}`, true));
  };
  const sameOrigin = (req: IncomingMessage) => {
    if (req.headers.origin !== origin!.origin) throw new ApiError(403, "forbidden", "Origin does not match the relay");
  };
  const uiSession = (req: IncomingMessage) => auth.authenticate(cookie(req, SESSION_COOKIE), "cookie");

  function updateAgents(hostId: string, value: unknown) {
    const agentList = agents(value);
    store.update(data => {
      const host = data.hosts.find(row => row.id === hostId);
      if (host) {
        host.agents = agentList;
        host.lastSeen = nowIso();
      }
    });
  }

  function hostEvent(hostId: string, frame: EventFrame) {
    const payload = asObject(frame.payload);
    const hostName = store.snapshot.hosts.find(row => row.id === hostId)?.name ?? hostId;
    switch (frame.topic) {
      case "agents.changed":
        if (Array.isArray(payload.agents) || Array.isArray(frame.payload)) {
          updateAgents(hostId, payload.agents ?? frame.payload);
        } else {
          void command(hostId, "agents.list", {}).then(result => {
            updateAgents(hostId, asObject(result).agents);
          }).catch(() => log(`Host ${hostId} agent refresh failed`, true));
        }
        break;
      case "task.output":
      case "task.status":
      case "task.finished":
        tasks.event(hostId, frame.topic, payload);
        if (frame.topic === "task.status" && (payload.status === "done" || payload.status === "error")) {
          notifier.notify({
            hostName,
            kind: payload.status === "error" ? "error" : "done",
            title: payload.status === "error" ? "Задача завершилась с ошибкой" : "Задача завершена",
          });
        }
        break;
      case "agent.notification": {
        const kind = payload.kind === "error" || payload.kind === "permission" ? payload.kind : "done";
        const title = typeof payload.title === "string" && payload.title ? payload.title : "Событие агента";
        const body = typeof payload.body === "string" ? payload.body : undefined;
        notifier.notify({ hostName, kind, title, body });
        break;
      }
      case "permission.pending":
        log(`Host ${hostId} reported a pending permission`);
        notifier.notify({ hostName, kind: "permission", title: "Требуется разрешение", body: typeof payload.title === "string" ? payload.title : undefined });
        break;
      case "host.error":
        log(`Host ${hostId} reported an error`, true);
        notifier.notify({ hostName, kind: "error", title: "Ошибка хоста", body: typeof payload.message === "string" ? payload.message : undefined });
        break;
    }
  }

  async function uiRequest(req: IncomingMessage, res: ServerResponse, path: RegExpExecArray, search: string) {
    const { user, sessionId } = uiSession(req);
    const hostId = owns(user.id, path[1]).id;
    const mount = uiMountFor(hostId);
    const suffix = path[2];
    const tunnel = connected(hostId);
    const secure = origin!.protocol === "https:";
    if (!suffix && req.method === "GET") {
      res.setHeader("Location", mount + search);
      return json(res, 303);
    }
    if (suffix === "/enter" && req.method === "GET") {
      const id = digest(new URLSearchParams(search).get("ticket") ?? "");
      const ticket = tickets.get(id);
      if (!ticket || ticket.ownerId !== user.id || ticket.hostId !== hostId || !isLive(ticket.expiresAt) ||
          ticket.tunnel !== tunnel) throw notFound();
      tickets.delete(id);
      const headers = { host: origin!.host, "x-agentdeck-port": String(ticket.port) };
      return proxyHttp({ tunnel, req, res, path: ticket.launchPath, headers, mount, secure, exchange: () => {
        uiRoutes.set(mountKey(sessionId, hostId), { tunnel, port: ticket.port, agentId: ticket.agentId });
      } });
    }
    if (MUTATING.has(req.method ?? "")) sameOrigin(req);
    const route = uiRoutes.get(mountKey(sessionId, hostId));
    if (!route || route.tunnel !== tunnel || !suffix) throw notFound();
    return proxyHttp({ tunnel, req, res, path: suffix + search,
      headers: proxyHeaders(req, origin!.host, route.port), mount, secure });
  }

  async function claim(req: IncomingMessage, res: ServerResponse) {
    const body = await readBody(req);
    const code = field(body, "code", 32).trim().toUpperCase();
    const meta = asObject(body.host);
    const hostToken = randomBytes(32).toString("hex");
    const hostInfo = {
      id: randomId("h"), name: field(meta, "name", 256).trim(), platform: field(meta, "platform", 256),
      version: field(meta, "version", 128), agents: agents(meta.agents), hostTokenHash: digest(hostToken),
      pairedAt: nowIso(), lastSeen: null,
    };
    const owner = store.update(data => {
      const pairing = data.pairingCodes.find(row => equal(row.code, digest(code)) && !row.used && isLive(row.expiresAt));
      if (!pairing) throw notFound();
      pairing.used = true;
      data.hosts.push({ ...hostInfo, ownerId: pairing.ownerId });
      return data.users.find(row => row.id === pairing.ownerId)!;
    });
    json(res, 200, { hostId: hostInfo.id, hostToken, publicUrl: origin!.origin,
      owner: { id: owner.id, displayName: owner.displayName } });
  }

  async function bootstrap(req: IncomingMessage, res: ServerResponse, host: Host) {
    const agentId = field(await readBody(req), "agentId", 256);
    const tunnel = connected(host.id);
    const result = asObject(await command(host.id, "ui.bootstrap", { agentId }));
    const { port, tokenUrl, publicPath } = result;
    if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535 ||
        typeof tokenUrl !== "string") throw agentError("Host returned invalid Web UI bootstrap data");
    let launch: URL;
    try {
      launch = new URL(tokenUrl, origin);
      if (!["http:", "https:"].includes(launch.protocol)) throw new Error();
    } catch {
      throw agentError("Host returned an invalid Web UI launch URL");
    }
    const mount = uiMountFor(host.id);
    const prefix = launch.pathname.startsWith(mount) ? mount
      : typeof publicPath === "string" && publicPath.startsWith("/") && publicPath.endsWith("/") &&
        launch.pathname.startsWith(publicPath) ? publicPath : "/";
    const ticket = randomId("tk", 24);
    const expiresAt = expires(60_000);
    tickets.set(digest(ticket), {
      ownerId: host.ownerId, hostId: host.id, agentId, port, tunnel, expiresAt,
      launchPath: "/" + launch.pathname.slice(prefix.length) + launch.search,
    });
    json(res, 200, { enterPath: mount + "enter?ticket=" + ticket, expiresAt });
  }

  async function hostRequest(req: IncomingMessage, res: ServerResponse, host: Host, suffix: string | undefined) {
    const method = req.method;
    if (!suffix) {
      if (method === "GET") return json(res, 200, { host: summary(host) });
      if (method === "PATCH") {
        const name = field(await readBody(req), "name", 256).trim();
        const updated = store.update(data => {
          const row = data.hosts.find(item => item.id === host.id);
          if (!row) throw notFound();
          row.name = name;
          return row;
        });
        return json(res, 200, { host: summary(updated) });
      }
      if (method === "DELETE") {
        store.update(data => {
          data.hosts = data.hosts.filter(row => row.id !== host.id);
          data.tasks = data.tasks.filter(row => row.hostId !== host.id);
        });
        tunnels.get(host.id)?.ws.terminate();
        tasks.prune();
        return json(res, 204);
      }
    }
    if (suffix === "ui/bootstrap" && method === "POST") return bootstrap(req, res, host);
    if (suffix === "rescan" && method === "POST") {
      const result = await command(host.id, "agents.rescan", {});
      if (Array.isArray(asObject(result).agents)) updateAgents(host.id, asObject(result).agents);
      return json(res, 200, result);
    }
    if (suffix === "workspaces") {
      if (method === "GET") return json(res, 200, await command(host.id, "workspaces.list", {}));
      if (method === "PATCH") return json(res, 200, await command(host.id, "workspaces.update", await readBody(req)));
    }
    if (suffix === "workspaces/browse" && method === "POST") {
      return json(res, 200, await command(host.id, "workspaces.browse", await readBody(req)));
    }
    if (suffix === "logs" && method === "GET") {
      return json(res, 200, await command(host.id, "host.logs", {}));
    }
    if (suffix === "git" && method === "POST") {
      const body = await readBody(req);
      return json(res, 200, await command(host.id, "git.summary", { cwd: field(body, "cwd") }));
    }
    if (suffix === "agents") {
      if (method === "GET") {
        const result = await command(host.id, "agents.list", {});
        if (Array.isArray(asObject(result).agents)) updateAgents(host.id, asObject(result).agents);
        return json(res, 200, result);
      }
      if (method === "POST") {
        const body = await readBody(req);
        field(body, "name", 256);
        field(body, "command");
        if (body.kind !== "acp" && body.kind !== "exec") throw badRequest("Invalid agent kind");
        return json(res, 201, await command(host.id, "agents.add", body));
      }
    }
    const match = /^agents\/([^/]+)(?:\/(start|stop|tasks))?$/.exec(suffix ?? "");
    if (match) {
      const agentId = decodeURIComponent(match[1]);
      switch (match[2]) {
        case "tasks":
          if (method === "POST") {
            const body = await readBody(req);
            const { prompt } = body;
            if (typeof prompt !== "string") throw badRequest("Invalid prompt");
            const cwd = body.cwd === undefined ? undefined : field(body, "cwd");
            log(`Host ${host.id} command task.create`);
            return json(res, 201, await tasks.create(host.id, agentId, connected(host.id), prompt, cwd));
          }
          break;
        case "start":
        case "stop":
          if (method === "POST") return json(res, 202, await command(host.id, "agent." + match[2], { agentId }));
          break;
        default:
          if (method === "PATCH") {
            const patch = await readBody(req);
            return json(res, 200, await command(host.id, "agents.update", { agentId, patch }));
          }
          if (method === "DELETE") {
            await command(host.id, "agents.remove", { agentId });
            return json(res, 204);
          }
      }
    }
    throw notFound();
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const { pathname, search } = parseTarget(req);
    const method = req.method;
    const uiPath = UI_PATH.exec(pathname);
    if (uiPath) return uiRequest(req, res, uiPath, search);
    if (pathname === "/v1/healthz" && method === "GET") {
      return json(res, 200, { ok: true, name: "agentdeck-relay", version: VERSION, appVersion: APP_VERSION, time: nowIso() });
    }
    if ((pathname === "/" || pathname === "/app") && method === "GET") {
      res.statusCode = 200;
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.setHeader("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self' ws: wss:; img-src 'self' data: blob:; frame-ancestors 'none'; base-uri 'self'");
      res.end(WEB_CLIENT_HTML);
      return;
    }
    if (pathname === "/app.js" && method === "GET") {
      res.statusCode = 200;
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Content-Type", "application/javascript; charset=utf-8");
      res.end(WEB_CLIENT_JS);
      return;
    }
    if (pathname === "/manifest.webmanifest" && method === "GET") {
      res.statusCode = 200;
      res.setHeader("Content-Type", "application/manifest+json; charset=utf-8");
      res.end(PWA_MANIFEST);
      return;
    }
    if (pathname === "/icon.svg" && method === "GET") {
      res.statusCode = 200;
      res.setHeader("Cache-Control", "public, max-age=86400");
      res.setHeader("Content-Type", "image/svg+xml; charset=utf-8");
      res.end(PWA_ICON_SVG);
      return;
    }
    if (pathname === "/sw.js" && method === "GET") {
      res.statusCode = 200;
      res.setHeader("Content-Type", "application/javascript; charset=utf-8");
      res.end(PWA_SW);
      return;
    }
    const downloadDir = options.downloadDir ?? (options.apkPath ? dirname(options.apkPath) : undefined);
    const requireDownloadAuth = () => {
      if (options.allowPublicApk) return;
      const token = bearer(req);
      if (token) auth.authenticate(token, "access");
      else auth.authenticate(cookie(req, SESSION_COOKIE), "cookie");
    };
    const serveDownload = async (
      filePath: string | undefined,
      contentType: string,
      attachmentName?: string,
      requireAuth = false,
    ) => {
      if (!filePath || !existsSync(filePath)) throw notFound();
      if (requireAuth) requireDownloadAuth();
      const info = await stat(filePath);
      res.statusCode = 200;
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Content-Type", contentType);
      if (attachmentName) res.setHeader("Content-Disposition", `attachment; filename="${attachmentName}"`);
      res.setHeader("Content-Length", String(info.size));
      if (method === "HEAD") {
        res.end();
        return;
      }
      const stream = createReadStream(filePath);
      stream.on("error", () => res.destroy());
      stream.pipe(res);
    };
    if (pathname === "/download/agentdeck.apk" && (method === "GET" || method === "HEAD")) {
      return serveDownload(options.apkPath, "application/vnd.android.package-archive", "agentdeck-debug.apk", true);
    }
    if (pathname === "/download/install-windows.ps1" && (method === "GET" || method === "HEAD")) {
      return serveDownload(downloadDir ? join(downloadDir, "install-windows.ps1") : undefined, "text/plain; charset=utf-8", "install-windows.ps1");
    }
    if (pathname === "/download/agentdeck-host-windows.zip" && (method === "GET" || method === "HEAD")) {
      return serveDownload(downloadDir ? join(downloadDir, "agentdeck-host-windows.zip") : undefined, "application/zip", "agentdeck-host-windows.zip");
    }
    if (pathname === "/download/install-linux.sh" && (method === "GET" || method === "HEAD")) {
      return serveDownload(downloadDir ? join(downloadDir, "install-linux.sh") : undefined, "text/x-shellscript; charset=utf-8", "install-linux.sh");
    }
    if (pathname === "/download/agentdeck-host-linux.tar.gz" && (method === "GET" || method === "HEAD")) {
      return serveDownload(downloadDir ? join(downloadDir, "agentdeck-host-linux.tar.gz") : undefined, "application/gzip", "agentdeck-host-linux.tar.gz");
    }
    if (pathname === "/download/version.json" && (method === "GET" || method === "HEAD")) {
      const manifestPath = downloadDir ? join(downloadDir, "version.json") : undefined;
      let payloadText: string;
      if (manifestPath && existsSync(manifestPath)) {
        payloadText = await readFile(manifestPath, "utf8");
      } else {
        const apkStat = options.apkPath && existsSync(options.apkPath) ? await stat(options.apkPath).catch(() => undefined) : undefined;
        const apkSha256 = apkStat && options.apkPath
          ? createHash("sha256").update(await readFile(options.apkPath)).digest("hex")
          : null;
        payloadText = JSON.stringify({
          appVersion: APP_VERSION,
          versionCode: APP_VERSION_CODE,
          tag: `v${APP_VERSION}`,
          githubRepo: GITHUB_REPO,
          apkUrl: `${origin!.origin}/download/agentdeck.apk`,
          apkSize: apkStat?.size ?? null,
          apkSha256,
          windowsInstallerUrl: `${origin!.origin}/download/install-windows.ps1`,
          windowsBundleUrl: `${origin!.origin}/download/agentdeck-host-windows.zip`,
          linuxInstallerUrl: `${origin!.origin}/download/install-linux.sh`,
          linuxBundleUrl: `${origin!.origin}/download/agentdeck-host-linux.tar.gz`,
        });
      }
      const bytes = Buffer.from(payloadText, "utf8");
      res.statusCode = 200;
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.setHeader("Content-Length", String(bytes.length));
      if (method === "HEAD") {
        res.end();
        return;
      }
      res.end(bytes);
      return;
    }

    // Use the peer unless a trusted reverse proxy explicitly supplies its overwritten client-IP header.
    const rawFwd = process.env.TRUST_PROXY === "true" && isTrustedProxy(req.socket.remoteAddress, trustedProxies)
      ? req.headers["x-agentdeck-client-ip"]
      : undefined;
    const ip = (typeof rawFwd === "string" ? rawFwd.split(",")[0].trim() : "") || req.socket.remoteAddress || "";
    if (method === "POST") {
      if (pathname === "/v1/auth/register" || pathname === "/v1/auth/login") {
        const register = pathname.endsWith("/register");
        limits.check(`auth:${ip}`, 10, 60_000);
        const body = await readBody(req);
        const reply = await (register ? auth.register(body) : auth.login(body));
        res.setHeader("Set-Cookie", reply.cookie);
        return json(res, register ? 201 : 200, reply.body);
      }
      if (pathname === "/v1/auth/refresh") {
        limits.check(`refresh:${ip}`, 30, 60_000);
        const result = auth.refresh(field(await readBody(req), "refreshToken", 2048));
        res.setHeader("Set-Cookie", result.cookie);
        return json(res, 200, result.credentials);
      }
      if (pathname === "/v1/pairing/claim") {
        limits.check(`claim:${ip}`, 10, 60_000);
        return claim(req, res);
      }
    }
    if (!pathname.startsWith("/v1/")) throw notFound();
    const { user, sessionId } = auth.authenticate(bearer(req), "access");
    if (pathname === "/v1/auth/logout" && method === "POST") {
      auth.logout(sessionId);
      for (const [ws, id] of appSockets) if (id === sessionId) ws.close(1008, "Session revoked");
      for (const key of uiRoutes.keys()) if (key.startsWith(sessionId + "/")) uiRoutes.delete(key);
      res.setHeader("Set-Cookie", auth.clearCookie());
      return json(res, 204);
    }
    if (pathname === "/v1/me" && method === "GET") return json(res, 200, { user });
    if (pathname === "/v1/admin/users" || pathname.startsWith("/v1/admin/users/")) {
      if (user.role !== "admin") throw new ApiError(403, "forbidden", "Admin access required");
      if (pathname === "/v1/admin/users") {
        if (method === "GET") return json(res, 200, { users: auth.listUsers() });
        if (method === "POST") {
          const created = await auth.createUserByAdmin(await readBody(req));
          return json(res, 201, created);
        }
      }
      const adminUserPath = /^\/v1\/admin\/users\/([^/]+)(\/password)?$/.exec(pathname);
      if (adminUserPath) {
        const targetId = decodeURIComponent(adminUserPath[1]);
        if (adminUserPath[2] === "/password" && method === "POST") {
          const updated = await auth.resetUserPassword(targetId, await readBody(req));
          const revoked = new Set(updated.revokedSessionIds);
          for (const [ws, id] of appSockets) if (revoked.has(id)) ws.close(1008, "Password reset");
          for (const key of uiRoutes.keys()) {
            const sid = key.split("/")[0];
            if (revoked.has(sid)) uiRoutes.delete(key);
          }
          return json(res, 200, { user: updated.user, password: updated.password });
        }
        if (!adminUserPath[2] && method === "DELETE") {
          const { removedSessionIds, removedHostIds } = auth.deleteUser(targetId, user.id);
          const removedSessions = new Set(removedSessionIds);
          for (const [ws, id] of appSockets) if (removedSessions.has(id)) ws.close(1008, "Account deleted");
          for (const key of uiRoutes.keys()) {
            const sid = key.split("/")[0];
            if (removedSessions.has(sid)) uiRoutes.delete(key);
          }
          for (const hostId of removedHostIds) tunnels.get(hostId)?.ws.terminate();
          tasks.prune();
          return json(res, 204);
        }
      }
      throw notFound();
    }
    if (pathname === "/v1/hosts" && method === "GET") {
      return json(res, 200, { hosts: store.snapshot.hosts.filter(row => row.ownerId === user.id).map(summary) });
    }
    if (pathname === "/v1/pairing/codes" && method === "POST") {
      limits.check(`codes:${user.id}`, 10, 60_000);
      const expiresAt = expires(600_000);
      const code = store.update(data => {
        data.pairingCodes = data.pairingCodes.filter(row => isLive(row.expiresAt) && !row.used);
        let candidate: string;
        do { candidate = newCode(); } while (data.pairingCodes.some(row => row.code === digest(candidate)));
        data.pairingCodes.push({ code: digest(candidate), ownerId: user.id, createdAt: nowIso(), expiresAt, used: false });
        return candidate;
      });
      return json(res, 201, { code, expiresAt, hostCommandHint: `agentdeck-host pair ${code} --relay ${origin!.origin}` });
    }
    const hostPath = HOST_PATH.exec(pathname);
    if (hostPath) return hostRequest(req, res, owns(user.id, hostPath[1]), hostPath[2]);

    const roomService = (roomId: string) => {
      const room = rooms.get(roomId, user.id);
      const roomHost = store.snapshot.hosts.find(row => row.id === room.hostId);
      if (!roomHost || roomHost.ownerId !== room.ownerId) {
        throw new ApiError(403, "forbidden", "Компьютер комнаты недоступен");
      }
      const tunnel = connected(room.hostId);
      // Комнатные команды к хосту scoped к roomId.
      const roomCommand = (cmd: string, payload: unknown) =>
        tunnel.command(cmd, { ...(asObject(payload) ?? {}), roomId: room.id });
      return { room, roomCommand };
    };

    // Rooms: коллаборативное единое пространство
    if (pathname === "/v1/rooms" && method === "GET") {
      return json(res, 200, { rooms: rooms.list(user.id) });
    }
    if (pathname === "/v1/rooms" && method === "POST") {
      return json(res, 201, { room: rooms.create(user.id, await readBody(req), user.displayName, user.email) });
    }
    if (pathname === "/v1/rooms/invitations" && method === "GET") {
      return json(res, 200, { invitations: rooms.invitations(user.id) });
    }
    const roomPath = /^\/v1\/rooms\/([^/]+)(?:\/(.*))?$/.exec(pathname);
    if (roomPath) {
      const roomId = decodeURIComponent(roomPath[1]);
      const suffix = roomPath[2];
      if (!suffix) {
        if (method === "GET") return json(res, 200, { room: rooms.get(roomId, user.id) });
        if (method === "PATCH") {
          const room = rooms.rename(roomId, user.id, await readBody(req));
          broadcastRoom(roomId, "room.updated");
          return json(res, 200, { room });
        }
        if (method === "DELETE") {
          rooms.remove(roomId, user.id);
          const clients = roomSockets.get(roomId);
          if (clients) {
            for (const ws of clients) ws.close(1008, "Room deleted");
            roomSockets.delete(roomId);
          }
          return json(res, 204);
        }
        throw notFound();
      }
      if (suffix === "join" && method === "POST") {
        const room = rooms.join(roomId, user.id, user.displayName, user.email);
        broadcastRoom(roomId, "member.updated", { userId: user.id });
        return json(res, 200, { room });
      }
      if (suffix === "invitations/decline" && method === "POST") {
        rooms.declineInvitation(roomId, user.id);
        return json(res, 204);
      }
      const hostConsentPath = /^hosts\/([^/]+)\/enable$/.exec(suffix);
      if (hostConsentPath) {
        const targetHostId = decodeURIComponent(hostConsentPath[1]);
        if (method === "POST") {
          rooms.enableHost(roomId, user.id, targetHostId);
          broadcastRoom(roomId, "team.updated", { hostId: targetHostId });
          return json(res, 200, { ok: true, room: rooms.get(roomId, user.id) });
        }
        if (method === "DELETE") {
          rooms.disableHost(roomId, user.id, targetHostId);
          broadcastRoom(roomId, "team.updated", { hostId: targetHostId });
          return json(res, 200, { ok: true, room: rooms.get(roomId, user.id) });
        }
      }
      if (suffix === "agents" && method === "GET") {
        const { roomCommand } = roomService(roomId);
        return json(res, 200, { agents: unwrapList(await roomCommand("rooms.agents.list", {}), "agents") });
      }
      if (suffix === "agents/sync" && method === "POST") {
        rooms.assertCanDispatch(roomId, user.id);
        const { room, roomCommand } = roomService(roomId);
        const roomHost = store.snapshot.hosts.find(row => row.id === room.hostId);
        const synced = await roomCommand("rooms.agents.sync", { roomId: room.id, agents: roomHost?.agents ?? [] });
        broadcastRoom(roomId, "team.updated");
        return json(res, 200, { agents: unwrapList(synced, "agents") });
      }
      if (suffix === "leave" && method === "POST") {
        rooms.leave(roomId, user.id);
        broadcastRoom(roomId, "member.updated", { userId: user.id });
        return json(res, 204);
      }
      if (suffix === "members" && method === "POST") {
        rooms.invite(roomId, user.id, await readBody(req));
        broadcastRoom(roomId, "member.updated");
        return json(res, 200, { ok: true });
      }
      const memberPath = /^members\/([^/]+)$/.exec(suffix);
      if (memberPath) {
        const targetUserId = decodeURIComponent(memberPath[1]);
        if (method === "PATCH") {
          const body = await readBody(req);
          const room = rooms.setMemberRole(roomId, user.id, targetUserId, body.role);
          broadcastRoom(roomId, "member.updated", { userId: targetUserId });
          return json(res, 200, { room });
        }
        if (method === "DELETE") {
          rooms.removeMember(roomId, user.id, targetUserId);
          broadcastRoom(roomId, "member.updated", { userId: targetUserId });
          return json(res, 204);
        }
      }
      if (suffix === "team") {
        if (method === "GET") return json(res, 200, { team: rooms.getTeam(roomId, user.id) });
        if (method === "POST") {
          const team = rooms.updateTeam(roomId, user.id, await readBody(req));
          // Keep the host-side room registry in sync when the room computer is online.
          try {
            const { roomCommand } = roomService(roomId);
            void roomCommand("rooms.team.set", { team }).catch(() => undefined);
          } catch { /* host offline or not bound */ }
          broadcastRoom(roomId, "team.updated");
          return json(res, 200, { team });
        }
      }
      if (suffix === "catalog" && method === "GET") {
        return json(res, 200, { catalog: rooms.catalog(roomId, user.id) });
      }
      if (suffix === "messages") {
        const { room, roomCommand } = roomService(roomId);
        if (method === "GET") {
          const limit = Number(new URLSearchParams(search).get("limit") || 100);
          return json(res, 200, { messages: unwrapList(await roomCommand("rooms.messages.list", { limit }), "messages") });
        }
        if (method === "POST") {
          const body = await readBody(req);
          const text = field(body, "text", 16_000).trim();
          if (!text) throw badRequest("Введите текст сообщения");
          const member = room.members.find(item => item.userId === user.id);
          const message = await roomCommand("rooms.messages.post", {
            authorId: user.id,
            authorName: user.displayName || user.email,
            authorRole: member?.role ?? "member",
            kind: "user",
            text,
            ...(typeof body.taskId === "string" && body.taskId.trim() ? { taskId: body.taskId.trim() } : {}),
          });
          broadcastRoom(roomId, "message.created");
          const mentionsLeader = /^@(?:лидер|leader)\b/i.test(text);
          const mentionMatch = /^@([a-zA-Z0-9._-]+)\b/.exec(text);
          const teamAgents = (room.team?.members ?? []).filter(item => item.kind === "agent" && item.agentId);
          const mentionedAgent = !mentionsLeader && mentionMatch
            ? teamAgents.find(item => item.agentId?.toLowerCase() === mentionMatch[1].toLowerCase())
            : undefined;
          const explicitAssignee = typeof body.assignee === "string" && body.assignee.trim() ? body.assignee.trim() : undefined;
          const canDispatch = rooms.canDispatch(roomId, user.id);
          if (body.triggerLeader === true && !canDispatch) {
            throw new ApiError(403, "forbidden", "Только владелец или администратор комнаты может запускать лидера");
          }
          const shouldDispatch = (body.triggerLeader === true || mentionsLeader || Boolean(mentionedAgent) || Boolean(explicitAssignee)) && canDispatch;
          if (shouldDispatch) {
            const taskPrompt = mentionsLeader
              ? text.replace(/^@(?:лидер|leader)\s*[:,]?\s*/i, "").trim() || text
              : mentionedAgent
                ? text.replace(/^@[a-zA-Z0-9._-]+\s*[:,]?\s*/, "").trim() || text
                : text;
            const taskTitle = taskPrompt.split(/\r?\n/)[0].slice(0, 120) || taskPrompt.slice(0, 120);
            const targetAssignee = explicitAssignee ?? mentionedAgent?.id;
            const created = asObject(await roomCommand("rooms.tasks.create", {
              title: taskTitle,
              prompt: taskPrompt,
              ...(targetAssignee ? { assignee: targetAssignee } : {}),
              createdBy: `user:${user.id}`,
              createdByName: user.displayName || user.email,
            }));
            broadcastRoom(roomId, "task.updated", { taskId: created.taskId });
            const input = leaderTaskInput(created, { title: taskTitle, prompt: taskPrompt, ...(targetAssignee ? { assignee: targetAssignee } : {}) });
            if (input) {
              try {
                const leaderResult = await leader.start(room, { ...input, requestedBy: user.id });
                return json(res, 201, { message, task: created, leader: leaderResult });
              } catch (error) {
                if (error instanceof ApiError) throw error;
                log(`Leader start from message failed: ${error instanceof Error ? error.message : String(error)}`, true);
              }
            }
            return json(res, 201, { message, task: created });
          }
          return json(res, 201, { message });
        }
      }
      if (suffix === "events" && method === "GET") {
        const { roomCommand } = roomService(roomId);
        const limit = Number(new URLSearchParams(search).get("limit") || 100);
        return json(res, 200, { events: unwrapList(await roomCommand("rooms.events.list", { limit }), "events") });
      }
      if (suffix === "tasks" && method === "GET") {
        const { roomCommand } = roomService(roomId);
        return json(res, 200, { tasks: unwrapList(await roomCommand("rooms.tasks.list", {}), "tasks") });
      }
      if (suffix === "tasks" && method === "POST") {
        const { room, roomCommand } = roomService(roomId);
        const body = await readBody(req);
        const canDispatch = rooms.canDispatch(roomId, user.id);
        if (body.dispatch === true && !canDispatch) rooms.assertCanDispatch(roomId, user.id);
        const shouldDispatch = body.dispatch === true || (body.dispatch === undefined && canDispatch);
        const created = asObject(await roomCommand("rooms.tasks.create", {
          ...body,
          createdBy: `user:${user.id}`,
          createdByName: user.displayName || user.email,
        }));
        broadcastRoom(roomId, "task.updated", { taskId: created.taskId });
        if (typeof created.taskId === "string" && created.taskId && shouldDispatch) {
          const input = leaderTaskInput(created, body);
          if (input) {
            try {
              const result = await leader.start(room, { ...input, requestedBy: user.id });
              return json(res, 201, { ...created, leader: result });
            } catch (error) {
              if (error instanceof ApiError) throw error;
              log(`Leader start failed: ${error instanceof Error ? error.message : String(error)}`, true);
            }
          }
        }
        return json(res, 201, created);
      }
      if (suffix === "knowledge") {
        const { roomCommand } = roomService(roomId);
        if (method === "GET") {
          return json(res, 200, { entries: unwrapList(await roomCommand("rooms.knowledge.list", {}), "entries") });
        }
        if (method === "POST") {
          const body = await readBody(req);
          const content = typeof body.content === "string" ? body.content : "";
          const title = typeof body.title === "string" && body.title.trim() ? body.title.trim() : undefined;
          const explicitFile = typeof body.filename === "string" && body.filename.trim() ? body.filename.trim() : undefined;
          if (!content.trim() && !title) throw badRequest("Укажите заголовок или текст заметки");
          const filename = safeKnowledgeFilename(title, explicitFile);
          const source = safeSourceLabel(user.displayName || user.email || user.id);
          const result = await roomCommand("rooms.knowledge.publish", {
            filename,
            ...(title ? { title } : {}),
            content,
            source,
          });
          broadcastRoom(roomId, "knowledge.updated", { filename });
          return json(res, 201, result);
        }
      }
      if (suffix && suffix.startsWith("knowledge/")) {
        const fileMatch = /^knowledge\/([^/]+)$/.exec(suffix);
        if (!fileMatch) throw notFound();
        const filename = decodeURIComponent(fileMatch[1]);
        const { roomCommand } = roomService(roomId);
        if (method === "GET") {
          const document = await roomCommand("rooms.knowledge.read", { filename });
          return json(res, 200, { document });
        }
        if (method === "DELETE") {
          rooms.assertCanDispatch(roomId, user.id);
          const result = await roomCommand("rooms.knowledge.delete", {
            filename,
            source: safeSourceLabel(user.displayName || user.email || user.id),
          });
          broadcastRoom(roomId, "knowledge.updated", { filename });
          return json(res, 200, result);
        }
        throw notFound();
      }
      if (suffix && suffix.startsWith("tasks/")) {
        const taskPath = /^tasks\/([^/]+)(?:\/(.+))?$/.exec(suffix);
        if (!taskPath) throw notFound();
        const taskId = decodeURIComponent(taskPath[1]);
        const action = taskPath[2];
        const { room, roomCommand } = roomService(roomId);
        if (!action && method === "GET") {
          const task = await roomCommand("rooms.tasks.get", { taskId });
          if (!task || typeof asObject(task).id !== "string") throw notFound();
          const active = leader.activeRelayTask(roomId, taskId);
          const output = active ? tasks.output(active.hostId, active.relayTaskId) : "";
          return json(res, 200, {
            task,
            ...(active ? { relayTaskId: active.relayTaskId } : {}),
            ...(output ? { output } : {}),
          });
        }
        if ((action === "dispatch" || action === "retry") && method === "POST") {
          rooms.assertCanDispatch(roomId, user.id);
          const body = asObject(await readBody(req).catch(() => ({}))) ?? {};
          const task = asObject(await roomCommand("rooms.tasks.get", { taskId }));
          if (typeof task.id !== "string" || !task.id) throw notFound();
          const input = leaderTaskInput(task, body);
          if (!input) throw badRequest("Invalid task");
          const result = await leader.start(room, { ...input, requestedBy: user.id });
          if (!result.started) {
            const message = result.reason === "no-executors"
              ? "В команде комнаты нет исполнителей, способных запускать задачи"
              : result.reason === "already-running"
                ? "Задача уже выполняется лидером"
                : `Движок лидера не запущен: ${result.reason ?? "неизвестная причина"}`;
            throw new ApiError(409, "conflict", message);
          }
          broadcastRoom(roomId, "task.updated", { taskId });
          return json(res, 200, result);
        }
        if (action === "cancel" && method === "POST") {
          const body = asObject(await readBody(req).catch(() => ({}))) ?? {};
          const cancelledLeader = await leader.cancel(roomId, taskId);
          if (cancelledLeader) return json(res, 200, { ok: true, taskId, status: "cancelled" });
          const result = await roomCommand("rooms.tasks.cancel", {
            taskId,
            agentId: `user:${user.id}`,
            assigneeName: user.displayName || user.email,
            ...(typeof body.summary === "string" ? { summary: body.summary } : {}),
          });
          broadcastRoom(roomId, "task.updated", { taskId, status: "cancelled" });
          return json(res, 200, result);
        }
        if (action === "claim" && method === "POST") {
          const body = asObject(await readBody(req).catch(() => ({}))) ?? {};
          const agentId = typeof body.agentId === "string" && body.agentId.trim() ? body.agentId.trim() : `user:${user.id}`;
          const assigneeName = typeof body.assigneeName === "string" && body.assigneeName.trim()
            ? body.assigneeName.trim()
            : (user.displayName || user.email);
          const result = await roomCommand("rooms.tasks.claim", { taskId, agentId, assigneeName });
          broadcastRoom(roomId, "task.updated", { taskId });
          return json(res, 200, result);
        }
        if (action === "finish" && method === "POST") {
          const body = asObject(await readBody(req).catch(() => ({}))) ?? {};
          const agentId = typeof body.agentId === "string" && body.agentId.trim() ? body.agentId.trim() : `user:${user.id}`;
          const assigneeName = typeof body.assigneeName === "string" && body.assigneeName.trim()
            ? body.assigneeName.trim()
            : (user.displayName || user.email);
          const result = await roomCommand("rooms.tasks.finish", { ...body, taskId, agentId, assigneeName });
          broadcastRoom(roomId, "task.updated", { taskId });
          return json(res, 200, result);
        }
        throw notFound();
      }
    }
    const taskPath = /^\/v1\/tasks\/([^/]+)(\/cancel)?$/.exec(pathname);
    if (taskPath) {
      const task = taskFor(taskPath[1], user.id);
      if (!taskPath[2] && method === "GET") return json(res, 200, { task });
      if (taskPath[2] && method === "POST") {
        if (task.status === "running") await command(task.hostId, "task.cancel", { taskId: task.id });
        return json(res, 202);
      }
    }
    throw notFound();
  }

  const server = createServer((req, res) => {
    const request = handle(req, res).catch(error => {
      if (res.destroyed) return;
      if (res.headersSent) {
        res.destroy();
        return;
      }
      const failure = errorFor(error instanceof URIError ? badRequest("Invalid path encoding") : error);
      if (!req.complete) {
        res.setHeader("Connection", "close");
        req.resume();
      }
      res.removeHeader("Set-Cookie");
      res.removeHeader("Location");
      json(res, failure.status, failure.body);
    });
    requests.add(request);
    const finished = () => requests.delete(request);
    void request.then(finished, finished);
  });
  server.on("connection", socket => {
    connections.add(socket);
    socket.once("close", () => connections.delete(socket));
  });

  server.on("upgrade", (req, socket, head) => {
    socket.on("error", () => socket.destroy());
    const upgrade = (attach: (ws: WebSocket) => void, sessionId?: string) => {
      wsServer.handleUpgrade(req, socket, head, ws => {
        ws.on("error", () => ws.terminate());
        if (sessionId) {
          appSockets.set(ws, sessionId);
          ws.once("close", () => appSockets.delete(ws));
        }
        try {
          attach(ws);
        } catch {
          closeInternal(ws);
        }
      });
    };
    try {
      const { pathname, search } = parseTarget(req);
      if (pathname === "/v1/tunnel") {
        if (req.headers[VERSION_HEADER] !== String(CONTRACT_VERSION)) {
          throw new ApiError(400, "unsupported-version", "Tunnel protocol version 1 required");
        }
        const token = bearer(req);
        const host = store.snapshot.hosts.find(row => row.id === req.headers[HOST_ID_HEADER]);
        if (!host || !token || !equal(host.hostTokenHash, digest(token))) throw unauthorized();
        upgrade(ws => {
          const tunnel = new Tunnel(ws, frame => {
            const hello = asObject(frame.host);
            if (frame.hostId !== host.id || !store.snapshot.hosts.some(row => row.id === host.id)) {
              throw unauthorized();
            }
            const platform = field(hello, "platform", 256);
            const version = field(asObject(frame), "version", 128);
            const agentList = agents(hello.agents);
            store.update(data => {
              Object.assign(data.hosts.find(row => row.id === host.id)!, { platform, version, agents: agentList, lastSeen: nowIso() });
            });
            tunnels.get(host.id)?.ws.terminate();
            tunnels.set(host.id, tunnel);
            tunnel.send({
              type: "hello-ok", publicUrl: origin!.origin, relayHost: origin!.host,
              uiMountBase: uiMountFor(host.id), serverTime: nowIso(),
            });
            log(`Host ${host.id} connected`);
            setImmediate(() => {
              if (tunnels.get(host.id) === tunnel) leader.onHostConnected(host.id);
            });
          }, frame => {
            if (tunnels.get(host.id) === tunnel) hostEvent(host.id, frame);
          }, () => {
            if (tunnels.get(host.id) === tunnel) {
              tunnels.delete(host.id);
              try {
                store.update(data => {
                  const row = data.hosts.find(item => item.id === host.id);
                  if (row) row.lastSeen = nowIso();
                }, { deferred: true });
              } catch {
                log(`Host ${host.id} last-seen update failed`, true);
              }
              log(`Host ${host.id} disconnected`);
            }
            for (const [key, route] of uiRoutes) if (route.tunnel === tunnel) uiRoutes.delete(key);
            for (const [key, ticket] of tickets) if (ticket.tunnel === tunnel) tickets.delete(key);
          }, () => log(`Host ${host.id} sent a rejected tunnel frame`, true));
        });
        return;
      }
      const ui = UI_PATH.exec(pathname);
      if (ui) {
        const { sessionId, user } = uiSession(req);
        const host = owns(user.id, ui[1]);
        sameOrigin(req);
        const tunnel = connected(host.id);
        const route = uiRoutes.get(mountKey(sessionId, host.id));
        if (!ui[2] || !route || route.tunnel !== tunnel) throw notFound();
        upgrade(ws => proxyWs(ws, tunnel, ui[2] + search, proxyHeaders(req, origin!.host, route.port, true)), sessionId);
        return;
      }
      const acp = /^\/v1\/acp\/([\w-]+)\/([^/]+)$/.exec(pathname);
      const stream = /^\/v1\/tasks\/([^/]+)\/stream$/.exec(pathname);
      const roomStream = /^\/v1\/rooms\/([^/]+)\/stream$/.exec(pathname);
      if (!acp && !stream && !roomStream) throw notFound();
      const accessToken = bearer(req);
      const sessionAuth = accessToken
        ? auth.authenticate(accessToken, "access")
        : (() => {
            const sessionCookie = cookie(req, SESSION_COOKIE);
            if (!sessionCookie) throw unauthorized();
            sameOrigin(req);
            return auth.authenticate(sessionCookie, "cookie");
          })();
      const { user, sessionId } = sessionAuth;
      if (acp) {
        const host = owns(user.id, acp[1]);
        const tunnel = connected(host.id);
        const agentId = decodeURIComponent(acp[2]);
        upgrade(ws => attachAcp(ws, tunnel, agentId), sessionId);
      } else if (roomStream) {
        const roomId = decodeURIComponent(roomStream[1]);
        rooms.get(roomId, user.id);
        upgrade(ws => {
          let clients = roomSockets.get(roomId);
          if (!clients) {
            clients = new Set();
            roomSockets.set(roomId, clients);
          }
          clients.add(ws);
          ws.once("close", () => {
            clients?.delete(ws);
            if (clients && !clients.size) roomSockets.delete(roomId);
          });
          ws.send(JSON.stringify({ type: "connected", roomId, at: nowIso() }));
        }, sessionId);
      } else {
        const task = taskFor(stream![1], user.id);
        upgrade(ws => tasks.attach(task, ws), sessionId);
      }
    } catch (error) {
      rejectUpgrade(socket, errorFor(error instanceof URIError ? badRequest("Invalid path encoding") : error));
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, bindHost, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const port = (server.address() as AddressInfo).port;
  const urlHost = bindHost === "0.0.0.0" ? "127.0.0.1" : bindHost === "::" ? "[::1]" :
    bindHost.includes(":") ? "[" + bindHost + "]" : bindHost;
  const url = `http://${urlHost}:${port}`;
  if (!origin && bindHost !== "127.0.0.1" && bindHost !== "::1" && bindHost !== "localhost") {
    log("PUBLIC_URL is not set while binding to a non-loopback address; Secure cookies and origin checks will use " +
      "the local URL. Set PUBLIC_URL to the external HTTPS origin.", true);
  }
  origin ??= publicOrigin(url);
  auth = new Auth(store, origin.protocol === "https:", options.allowRegistration ?? true);
  const maintenance = setInterval(() => {
    limits.sweep();
    for (const [id, ticket] of tickets) if (!isLive(ticket.expiresAt)) tickets.delete(id);
    for (const key of uiRoutes.keys()) {
      const sessionId = key.slice(0, key.indexOf("/"));
      if (!store.snapshot.sessions.some(row => row.id === sessionId && !row.revoked && isLive(row.expiresAt))) uiRoutes.delete(key);
    }
    const snapshot = store.snapshot;
    if (snapshot.sessions.some(row => row.revoked || !isLive(row.expiresAt)) ||
        snapshot.pairingCodes.some(row => row.used || !isLive(row.expiresAt))) {
      try {
        store.update(storeData => {
          storeData.sessions = storeData.sessions.filter(row => !row.revoked && isLive(row.expiresAt));
          storeData.pairingCodes = storeData.pairingCodes.filter(row => !row.used && isLive(row.expiresAt));
        });
      } catch {
        log("Expired session cleanup failed", true);
      }
    }
    try { tasks.flush(); } catch { log("Task byte-count update failed", true); }
  }, 30_000);
  maintenance.unref();

  let closing: Promise<void> | undefined;
  function close() {
    return closing ??= (async () => {
      clearInterval(maintenance);
      const httpClosed = new Promise<void>((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve());
      });
      const wsClosed = new Promise<void>((resolve, reject) => {
        wsServer.close(error => error ? reject(error) : resolve());
      });
      for (const ws of wsServer.clients) ws.terminate();
      for (const socket of connections) socket.destroy();
      await Promise.all([httpClosed, wsClosed]);
      await Promise.allSettled(requests);
      tasks.flush();
      store.flush();
    })();
  }

  return { server, httpServer: server, port, url, close };
}

function closeInternal(ws: WebSocket) {
  ws.close(1011, "Internal relay error");
}
