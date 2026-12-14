# AgentDeck wire protocol v1

Контракт между Android-приложением, Relay и Host Agent. Все JSON — UTF-8, поля camelCase, время ISO-8601 UTC. Версия контракта: `1`.

## 0. Термины

- **Relay** — публичный сервер (VPS) с TLS. Origin: `https://relay.example.com`; в LAN-режиме допускается `http://192.168.x.x:8787`.
- **Host** — компьютер с запущенным `agentdeck-host`. Всегда инициирует исходящее WSS-соединение к Relay.
- **Agent** — агент на хосте: `acp` (DSH, Antigravity) или `exec` (CLI-команда).
- **Host mount** — префикс проксирования web UI: `/ui/{hostId}/`.
- **UI mount** — `/ui/{hostId}/` для WebView; DSH запускается с `--public-url {publicOrigin}/ui/{hostId}/ --trusted-host {relayHost}`.

## 1. REST API Relay (для приложения)

Аутентификация: заголовок `Authorization: Bearer <accessToken>` для всех `/v1/*`, кроме `/v1/healthz`, `/v1/auth/*`, `/v1/pairing/claim`.
Коды ошибок: HTTP 4xx/5xx + тело `{ "error": { "code": "string", "message": "string", "details"?: any } }`.
Коды: `bad-request`, `unauthorized`, `forbidden`, `not-found`, `conflict`, `rate-limited`, `host-offline`, `agent-error`, `internal`.

### 1.1 Health
`GET /v1/healthz` → 200 `{ "ok": true, "name": "agentdeck-relay", "version": "1.0.0", "time": "..." }` (без auth).

### 1.2 Auth
`POST /v1/auth/register` body `{ email, password, displayName? }` → 201
```json
{ "user": { "id": "u_...", "email": "...", "displayName": "...", "createdAt": "..." },
  "accessToken": "...", "refreshToken": "...", "expiresIn": 3600 }
```
Пароль ≥ 8 символов. Ответ также ставит cookie `ad_sess` (HttpOnly, Secure при https, SameSite=Lax, Path=/, Max-Age 30d) = подписанный токен сессии для WebView.

`POST /v1/auth/login` `{ email, password }` → 200 то же тело + cookie `ad_sess`.
`POST /v1/auth/refresh` `{ refreshToken }` → 200 `{ accessToken, refreshToken, expiresIn }` (rotation; старый refresh инвалидируется).
`POST /v1/auth/logout` (auth) → 204; отзывает refresh текущей сессии.
`GET /v1/me` → `{ user }`.

Если владельцев нет, первый `register` создаёт аккаунт; последующие разрешены (multi-user). `ALLOW_REGISTRATION=false` отключает регистрацию.

### 1.3 Hosts
`GET /v1/hosts` → `{ hosts: HostSummary[] }`
```json
{ "id": "h_ab12", "name": "MacBook Pro", "platform": "darwin-arm64", "version": "1.0.0",
  "online": true, "lastSeen": "...", "pairedAt": "...",
  "agents": [ { "id": "dsh", "name": "DeepSeek Harness", "kind": "acp", "status": "running",
                "capabilities": { "acp": true, "webUi": true }, "version": "0.2.2" } ] }
```
`GET /v1/hosts/{hostId}` → `{ host: HostSummary }`.
`PATCH /v1/hosts/{hostId}` `{ name }` → `{ host }`.
`DELETE /v1/hosts/{hostId}` → 204 (отзывает host token, закрывает туннель).

### 1.4 Pairing
`POST /v1/pairing/codes` (auth) → 201 `{ "code": "7K4M-9Q2P", "expiresAt": "...", "hostCommandHint": "agentdeck-host pair 7K4M-9Q2P --relay https://..." }`.
Код: 8 символов алфавита `23456789ABCDEFGHJKLMNPQRSTUVWXYZ` (без похожих), формат `XXXX-XXXX`, TTL 10 мин, одноразовый.
`POST /v1/pairing/claim` (без auth, rate-limited) body
```json
{ "code": "7K4M-9Q2P", "host": { "name": "MacBook Pro", "platform": "darwin-arm64", "version": "1.0.0",
  "agents": [ { "id": "dsh", "name": "DeepSeek Harness", "kind": "acp", "version": "0.2.2" } ] } }
```
→ 200 `{ "hostId": "h_...", "hostToken": "<32-byte hex>", "publicUrl": "https://relay.example.com", "owner": { "id": "u_...", "displayName": "..." } }`.
Ошибки: `not-found` (код неизвестен/истёк/использован), `rate-limited`.

### 1.5 Agents
`GET /v1/hosts/{hostId}/agents` → `{ agents: AgentInfo[] }` (relay → host `agents.list`; 503 `host-offline`).
`POST /v1/hosts/{hostId}/agents` body `{ name, kind: "acp"|"exec", command, args?: string[], cwd?: string, env?: Record<string,string> }` → 201 `{ agent }`. Host валидирует существование бинарника и уникальность id (slug из name).
`PATCH /v1/hosts/{hostId}/agents/{agentId}` `{ name?, enabled?, command?, args?, cwd? }` → `{ agent }`.
`DELETE /v1/hosts/{hostId}/agents/{agentId}` → 204.
`POST /v1/hosts/{hostId}/agents/{agentId}/start` → 202 `{ agent }`.
`POST /v1/hosts/{hostId}/agents/{agentId}/stop` → 202 `{ agent }`.

AgentInfo:
```json
{ "id": "dsh", "name": "DeepSeek Harness", "kind": "acp",
  "status": "running|stopped|starting|error", "builtin": true,
  "version": "0.2.2", "lastError": null,
  "capabilities": { "acp": true, "webUi": true, "remoteControl": false },
  "cwd": "/Users/me", "allowedWorkspaces": ["/Users/me"] }
```

### 1.6 ACP (WebSocket)
`GET (upgrade) /v1/acp/{hostId}/{agentId}` — WebSocket, auth `Authorization: Bearer` при upgrade (OkHttp умеет). После установления — ACP JSON-RPC 2.0 кадры (text).

Клиент (приложение) отправляет стандартные ACP-запросы: `initialize`, `session/new`, `session/list`, `session/resume`, `session/prompt`, `session/cancel` (notification), `session/set_config_option`, `session/close`. Host agent возвращает ответы и отправляет notifications `session/update`, `session/request_permission`.

Дополнительно host agent поддерживает **custom extensions** (не ACP):
- `x/transcript` params `{ sessionId, afterSeq?: number }` → `{ entries: TranscriptEntry[], nextSeq: number }` — история из кэша host agent.
- `x/sessions` params `{ cwd?: string }` → `{ sessions: [{ sessionId, cwd, title?, updatedAt }] }` (прокси к session/list, устойчиво к отсутствию list-возможности у агента).
- `x/ping` → `{ pong: true, now }`.

Формат `TranscriptEntry`: `{ seq: number, at: string, kind: "update"|"permission"|"user", payload: any }`, где `payload` — исходный JSON уведомления/ответа. Хост хранит транскрипты в `~/.agentdeck/transcripts/{agentId}/{sessionId}.jsonl`.

При отсутствии подключённого клиента ACP-процесс может продолжать работу; permission-запросы буферизуются (TTL 120 с, затем reject). При подключении клиента буфер доставляется.

### 1.7 Web UI bootstrap и прокси
`POST /v1/hosts/{hostId}/ui/bootstrap` body `{ agentId: "dsh" }` → 200
```json
{ "enterPath": "/ui/h_ab12/enter?ticket=tk_...", "expiresAt": "..." }
```
Relay вызывает host `ui.bootstrap`, получает DSH tokenized URL, создаёт одноразовый ticket (TTL 60 с, привязан к hostId+userId), возвращает enterPath.
Приложение открывает WebView на `{publicUrl}{enterPath}` (cookie `ad_sess` уже есть).
`GET /ui/{hostId}/enter?ticket=...`:
1. Проверить cookie `ad_sess` и ticket (одноразовый).
2. Server-side: через туннель запросить DSH `GET /?token=...` с `Host: {relayHost}`; получить 303 + `Set-Cookie: dsh-auth-*` (Path=/).
3. Переписать `Path=/` → `Path=/ui/{hostId}/`, добавить `Secure` если схема https; установить в ответ браузеру.
4. 303 `Location: /ui/{hostId}/`.
`ALL /ui/{hostId}/*`: проверить `ad_sess` cookie; для mutating (POST/PUT/PATCH/DELETE) проверить `Origin` = public origin; проксировать через туннель:
- path после `/ui/{hostId}` (сохранить query);
- `Host` = relay host (не переписывать на localhost);
- заголовки `Upgrade`, `Connection`, `Sec-WebSocket-*` пробрасывать;
- тело запроса/ответа — потоково (chunked), лимит 100 МБ;
- `Set-Cookie` в ответах DSH переписывать (Path → `/ui/{hostId}/`).
WebSocket upgrade на `/ui/{hostId}/*` — тоже через туннель (frame relay).
DSH должен быть запущен host agent'ом с:
```
dsh --profile web --no-open --port 0 --public-url {publicOrigin}/ui/{hostId}/ --trusted-host {relayHost}
```

### 1.8 Exec-задачи
`POST /v1/hosts/{hostId}/agents/{agentId}/tasks` body `{ prompt, cwd? }` → 201 `{ taskId, status: "running" }`.
`GET /v1/tasks/{taskId}` → `{ task: { id, hostId, agentId, status: "running|done|error|cancelled", exitCode?, startedAt, finishedAt?, bytes } }`.
`POST /v1/tasks/{taskId}/cancel` → 202.
`GET (upgrade) /v1/tasks/{taskId}/stream` — WebSocket; сервер шлёт:
`{ "type": "output", "stream": "stdout|stderr", "data": "<base64>" }`, `{ "type": "status", "status": "...", "exitCode": ... }`, затем close.
История: последние 50 задач на агента в памяти/JSONL.

## 2. Tunnel protocol (Relay ↔ Host)

Одно WSS-соединение: `GET /v1/tunnel` (upgrade), заголовки:
`Authorization: Bearer <hostToken>`, `X-AgentDeck-Host-Id: <hostId>`, `X-AgentDeck-Version: 1`.
Relay находит host по hostId, сверяет hash(token). При успехе — `hello-ok`.

Все кадры — JSON text. Бинарные данные — base64 в полях `data`.
Общие поля: `type`, `id?`, `channelId?`.

### 2.1 Жизненный цикл
```json
host → relay: { "type": "hello", "hostId": "h_...", "version": "1.0.0", "host": { "name": "...", "platform": "darwin-arm64", "agents": [AgentInfoLite] } }
relay → host: { "type": "hello-ok", "publicUrl": "https://relay.example.com", "relayHost": "relay.example.com", "uiMountBase": "/ui/h_.../", "serverTime": "..." }
relay → host: { "type": "ping", "t": 123 } ; host → relay { "type": "pong", "t": 123 }
```
Keepalive 25 с. Разрыв → host переподключается с exponential backoff (1s..60s), сохраняя сессии/процессы.

Маршрутизация локальных запросов: relay хранит для пары (hostId, agentId) локальный порт web-сервера (получен из `ui.bootstrap`) и добавляет в `http.open`/`ws.open` заголовок `x-agentdeck-port: <port>`. Host agent открывает соединение на `127.0.0.1:<port>`, а `Host`/путь/заголовки передаёт как получены (Host = публичный authority relay). Заголовок `x-agentdeck-port` не пересылается в локальный сервер.

### 2.2 HTTP-потоки
relay → host:
```json
{ "type": "http.open", "streamId": "s1", "method": "GET", "path": "/?token=x", "headers": { "host": "relay.example.com", "accept": "..." }, "hasBody": false }
{ "type": "http.data", "streamId": "s1", "data": "<base64>" }
{ "type": "http.end", "streamId": "s1" }
{ "type": "http.abort", "streamId": "s1", "reason": "client-disconnected" }
```
host → relay:
```json
{ "type": "http.response", "streamId": "s1", "status": 303, "headers": { "set-cookie": ["..."] }, "hasBody": true }
{ "type": "http.data", "streamId": "s1", "data": "<base64>" }
{ "type": "http.end", "streamId": "s1" }
{ "type": "http.error", "streamId": "s1", "code": "connect-failed", "message": "..." }
```
Backpressure: если буфер WS > 4 МБ, relay приостанавливает чтение сокета клиента; host приостанавливает чтение ответа.

### 2.3 WebSocket-потоки
relay → host: `{ "type": "ws.open", "streamId": "w1", "path": "/api/...", "headers": {...} }`
обе стороны: `{ "type": "ws.frame", "streamId": "w1", "opcode": "text|binary", "data": "<base64>" }`
закрытие: `{ "type": "ws.close", "streamId": "w1", "code": 1000, "reason": "" }`

### 2.4 Control-команды (relay → host, request/response)
```json
{ "type": "cmd", "id": "c1", "cmd": "agents.list", "payload": {} }
host → relay: { "type": "cmd.result", "id": "c1", "ok": true, "payload": { ... } }
             { "type": "cmd.result", "id": "c1", "ok": false, "error": { "code": "...", "message": "..." } }
```
Команды:
| cmd | payload | result |
|---|---|---|
| `host.info` | {} | HostInfo |
| `agents.list` | {} | `{ agents: AgentInfo[] }` |
| `agents.add` | AgentConfig | `{ agent }` |
| `agents.update` | `{ agentId, patch }` | `{ agent }` |
| `agents.remove` | `{ agentId }` | `{ ok }` |
| `agent.start` | `{ agentId }` | `{ agent }` |
| `agent.stop` | `{ agentId }` | `{ agent }` |
| `ui.bootstrap` | `{ agentId }` | `{ tokenUrl, port, publicPath }` |
| `sessions.list` | `{ agentId, cwd? }` | `{ sessions }` |
| `transcript.get` | `{ agentId, sessionId, afterSeq? }` | `{ entries, nextSeq }` |
| `task.create` | `{ agentId, prompt, cwd? }` | `{ taskId }` |
| `task.cancel` | `{ taskId }` | `{ ok }` |

### 2.5 ACP-каналы (relay → host)
```json
relay → host: { "type": "acp.open", "channelId": "a1", "agentId": "dsh" }
host → relay: { "type": "acp.ready", "channelId": "a1" } | { "type": "acp.error", "channelId": "a1", "error": {...} }
обе стороны: { "type": "acp.frame", "channelId": "a1", "data": "<JSON-RPC строка>" }
relay → host: { "type": "acp.close", "channelId": "a1" }
```
Host маппит JSON-RPC id между клиентом и процессом; ответы направляет инициатору; notifications `session/update`/`session/request_permission` — всем каналам этого агента. Permission-ответы клиента идут обратно агенту.

### 2.6 События host → relay
```json
{ "type": "event", "topic": "agents.changed" | "task.finished" | "permission.pending" | "host.error", "payload": { ... } }
```
Топики событий: `agents.changed`, `task.output` (`{ taskId, stream: "stdout"|"stderr", data: base64 }`), `task.status` (`{ taskId, status, exitCode }`), `permission.pending` (`{ agentId, sessionId, request }`), `host.error`.
Relay использует их для online-статуса, стриминга exec-задач в WS `/v1/tasks/{taskId}/stream` и (в будущем) push.

## 3. Хранилище Relay (JSON)

Файл `DATA_DIR/agentdeck.json`, атомарная запись (tmp+rename), версия схемы:
```json
{ "version": 1, "users": [ { "id", "email", "passwordHash", "salt", "displayName", "createdAt" } ],
  "sessions": [ { "id", "userId", "refreshTokenHash", "createdAt", "lastUsedAt", "expiresAt", "revoked" } ],
  "hosts": [ { "id", "ownerId", "name", "platform", "version", "hostTokenHash", "pairedAt", "lastSeen", "agents": [] } ],
  "pairingCodes": [ { "code", "ownerId", "createdAt", "expiresAt", "used" } ],
  "uiTickets": [ { "ticket", "ownerId", "hostId", "agentId", "tokenUrl", "expiresAt" } ],
  "tasks": [ ... последние 200 ] }
```
Секреты в открытом виде не хранятся (только hash). `RELAY_SECRET` — HMAC-ключ из env (обязателен; при отсутствии relay генерирует и сохраняет в `DATA_DIR/secret`).

## 4. Ошибки ACP→REST mapping

- host offline → 503 `host-offline`
- agent not running → 409 `agent-error` (details.code = `agent-not-running`)
- ACP error object → 502 `agent-error` с details = `{ code, message, data }`
- таймаут команды (10 с для REST) → 504 `agent-error`

## 5. Совместимость

Поле `X-AgentDeck-Version: 1` в туннеле и `/v1/healthz.version`. Несовпадение major → отказ с `unsupported-version`. ACP версия — 1 (protocolVersion: 1). Кастомные `x/*` методы допустимы; стандартные ACP-методы обязаны проксироваться без изменений.
