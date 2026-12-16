# Единый API чатов (DSH / Antigravity / Codex)

Цель: Android-приложение показывает **все чаты** каждого агента с полным текстом и позволяет
продолжить любой из них — как в DeepSeek Harness. Транспорт — существующий ACP WebSocket
(`/v1/acp/{hostId}/{agentId}`); приложение вызывает кастомные JSON-RPC методы `x/chats/*`.
Relay не меняется: он прозрачно проксирует JSON-RPC кадры.

## 1. Методы

### `x/chats/list`
params: `{}` → результат `ChatListResult`:
```json
{ "chats": [ { "id": "session-a694...", "title": "...", "preview": "...",
  "cwd": "/home/user/projects/my-backend", "updatedAt": "2026-12-06T...", "source": "dsh",
  "agentId": "dsh", "model": "deepseek-flash" } ] }
```
Сортировка: новые сверху. Пустые/технические сессии можно не показывать.

### `x/chats/open`
params: `{ "chatId": "<id>" }` → `ChatOpenResult`:
история сообщений + сессия переводится в состояние «можно отправлять prompt».
Если открыть нельзя (сессия занята/удалена) — JSON-RPC error `-32000` с понятным message.

После успешного open приложение отправляет обычный ACP `session/prompt` с `sessionId` из ответа;
host сам направляет его в нужный backend (ACP-процесс или Codex app-server). Стриминг приходит
как стандартные `session/update` notifications (см. §3); завершение — ответ на `session/prompt`
(`{ stopReason: "end_turn" | ... }`).

### `x/chats/new`
params: `{ "cwd": "/abs/path", "model"?: "..." }` → `ChatNewResult`
(создаёт новую сессию; далее можно сразу `session/prompt`).

### Вспомогательные
- `x/ping` — уже есть.
- Для истории не нужен отдельный метод: `open` сразу возвращает сообщения.

## 2. Backend-провайдеры в host agent

### DSH
- **Список**: `~/.dsh/storages/session_projcache/sessions/*.json` — файл на сессию.
  id = имя файла без `.json`; title = `record.rows.title.val` (fallback — первый prompt из
  `turnOutline`/лога); cwd = `record.rows.workingDirectory.val`;
  updatedAt = `record.rows.sessionListMetadata.val.lastPromptAt` (epoch ms);
  model = `record.rows.modelSelection.val.lastUsed.model`. Пропускать `blank:true`.
- **История**: `~/.dsh/sessions/*/<sessionId>/session.v4.jsonl.zstd`. Формат — **склеенные zstd-фреймы**
  (файл дописывается по фрейму); декомпрессия через npm `fzstd` (уже установлен) даёт JSONL.
  События:
  - `user/message` `data.content[]` с `{type:"text",text}` → сообщение user;
  - `assistant/message` `data.message.content[]` блоки `reasoning` (thinking) и `text` (ответ),
    `tool-call` — инструменты;
  - `tool/result` `data.message.content[].text` → output инструмента (match `toolCallId`);
  - `session/title` `data.title` — заголовок;
  - прочие события игнорировать.
  Новые сверху не нужны: сообщения в хронологическом порядке. Для длинных сессий вернуть
  последние ~300 сообщений и `truncated:true`.
- **Open**: ACP `session/resume {sessionId, cwd, mcpServers:[]}` → configOptions; история — из лога.
- **New**: обычный ACP `session/new {cwd, mcpServers:[]}`.

### Antigravity
- **Список**: ACP `session/list` (возвращает `sessionId, cwd, title, updatedAt`).
- **Open**: ACP `session/load {sessionId, cwd, mcpServers:[]}`; ответ даёт models/configOptions,
  а история приходит уведомлениями `session/update` и должна быть **перехвачена** host-ом
  (не дублировать их в приложение как live-события). Собрать сообщения:
  - `user_message_chunk`, `agent_message_chunk`, `agent_thought_chunk` — текст (группировать
    подряд идущие чанки в одно сообщение);
  - `tool_call` / `tool_call_update` — карточки инструментов;
  - `plan`, `usage_update`, `available_commands_update` — игнорировать/служебное.
  После load сессия готова к `session/prompt`.
- **New**: ACP `session/new`.

### Codex
Codex CLI >= 0.173 поддерживает app-server JSON-RPC (`codex app-server --stdio`):
- handshake: request `initialize` `{clientInfo:{name,title,version}, capabilities:{experimentalApi:false,requestAttestation:false}}`,
  затем notification `initialized`;
- **Список**: `thread/list {limit:100}` → `data[]` с `id, name, preview, cwd, updatedAt (sec), model`;
- **История**: `thread/read {threadId, includeTurns:true}` → `thread.turns[].items[]`:
  `userMessage` (`content[].text`), `agentMessage` (`text`), `reasoning` (`text`),
  `commandExecution` / `fileChange` / `mcpToolCall` (title/command/output);
- **Open**: `thread/resume {threadId, approvalPolicy:"never", sandbox:"danger-full-access"}`;
- **New**: `thread/start {cwd, approvalPolicy:"never", sandbox:"danger-full-access"}` → `thread.id`;
- **Prompt**: `turn/start {threadId, input:[{type:"text",text,text_elements:[]}]}`;
  ответ `{turn:{id}}`; live-события `turn/started`, `item/started`, `item/completed`,
  `turn/completed` (по threadId/turnId). Маппить в ACP-подобные `session/update`:
  agentMessage → `agent_message_chunk`, reasoning → `agent_thought_chunk`,
  commandExecution/mcpToolCall/fileChange → `tool_call`/`tool_call_update`;
  `turn/completed` → ответ на `session/prompt` со stopReason (`completed`→end_turn, иначе cancelled);
- **Cancel**: `turn/interrupt {threadId, turnId}`;
- approvals: политика `never` + sandbox `danger-full-access` (как в desktop DSH пользователя);
  серверные запросы `item/*/requestApproval` отвечать отказом/allow по настройке.
- **Один app-server процесс на агент**, ленивый старт при открытии ACP-канала.

## 3. Формат live-уведомлений для приложения

Для всех трёх backend-ов host эмитит ACP-совместимые `session/update`:
```json
{ "jsonrpc":"2.0", "method":"session/update",
  "params": { "sessionId":"...", "update": { "sessionUpdate":"agent_message_chunk",
    "content": { "type":"text", "text":"..." } } } }
```
Также поддерживаются: `agent_thought_chunk`, `tool_call` (`toolCallId,title,kind,status,content`),
`tool_call_update`, `plan`. Приложение уже умеет их рендерить.

## 4. Android UX (как в Harness)

1. После входа главный экран — **«Чаты»**: селектор агента (DSH / Antigravity / Codex) и список
   всех чатов выбранного агента: заголовок, превью, время, папка. Поиск по заголовку.
2. Тап по чату → **чат**: полная история (user/assistant, thinking свёрнут, tool-карточки,
   текст без обрезки), поле ввода, отправка, стриминг, «Стоп», выбор модели, кнопка меню
   (чаты/агенты/настройки/полный web UI).
3. «Новый чат» — выбор агента, папки и модели; создаёт сессию и открывает чат.
4. Сохранены экраны «Компьютеры» (управление хостами/агентами) и «Полный интерфейс» DSH.
5. Русский UI, тёмная тема, длинные чаты скроллятся, автоскролл к последнему сообщению,
   состояние переживает поворот экрана; ошибки — понятным текстом.

## 5. Проверка

1. `x/chats/list` для DSH возвращает все сессии из projcache с заголовками.
2. `x/chats/open` для реальной desktop-сессии DSH: история содержит user и assistant текст;
   `session/resume` проходит, prompt отправляется.
3. Antigravity: список 18 чатов с заголовками; open воспроизводит историю (user/assistant).
4. Codex: `thread/list` возвращает треды; open отдаёт items (user/assistant/tool);
   новый ephemeral thread + prompt проходят (для теста).
5. Android APK: экран «Чаты» показывает все три источника; открытие чата показывает текст;
   отправка нового сообщения стримится.
6. Через публичный relay `https://relay.example.com:8444` (production) те же проверки.
## 6. Kimi-интерфейс и группировка

Android-клиент использует Kimi/Claude-style оболочку: левый drawer с профилем, переключателем приложений
(DeepSeek Harness / Antigravity / Codex), секцией проектов и историей чатов по папкам. Список строится
по полям ChatSummary.project / projectPath / main / order, которые заполняет host agent:

- DSH — строго по workspace.json (таблица workspaces: path, title, sessionIds). Субагентские,
  фоновые и тестовые сессии не попадают в список; 16 основных чатов в 6 проектах на этой машине.
- Antigravity — ACP session/list, проект = basename(cwd).
- Codex — thread/list без subagent/ephemeral/parent-thread; проект = basename(cwd).

Новый чат создаётся через x/chats/new (выбор приложения, проекта и модели). В чате доступны выбор
модели/усилий и продолжение через session/prompt.

### Ограничение конкурентной записи

DSH защищает активную сессию kernel-flock на session.lock. Если чат открыт в DSH Desktop, второй
процесс (host agent) не может писать в него: история показывается, но отправка заблокирована до
закрытия/переключения чата на компьютере. Codex в такой ситуации автоматически делает thread/fork
и продолжает копию (с пояснением в UI), не затрагивая исходный тред. Для DSH полный handoff
потребует моста внутрь процесса DSH Desktop (плагин, отдающий tokenized Web UI URL / session API).

## OpenCode

OpenCode подключается как ACP-агент (`opencode acp`, id `opencode`). `session/list` даёт сессии
с заголовком, cwd и временем (дочерние и временные сессии скрыты); `session/load` воспроизводит
историю и configOptions (model, effort, mode); `session/new` создаёт чат; `session/fork` — копию;
ветка создаётся через новый чат с контекстом. Режим `plan` синхронизируется с нативным Session Mode,
а permission modes применяются через AcpHub. CLI ищется в PATH, `~/.opencode/bin`, `~/.local/bin`
и в `~/Library/Application Support/ai.opencode.desktop/cli/*/opencode-cli`.

## MultiTool

MultiTool (GigaTool Desktop) — форк OpenCode. Host поднимает его встроенный движок как отдельный
headless sidecar (`ELECTRON_RUN_AS_NODE`, локальный порт со случайным паролем), а общается по HTTP+SSE:
`GET /session` / `GET /session/{id}/message`, `POST /session`, `POST /session/{id}/prompt_async`,
`POST /session/{id}/abort`, `POST /session/{id}/fork`, `GET /event`. Список сессий читается из
`~/.local/share/gigatool/opencode.db` (SQLite), чтобы не сканировать домашние каталоги. Для доступа
к моделям GigaTool install token читается из `opencode.settings` (на macOS расшифровывается через
Keychain) и передаётся только окружению дочернего sidecar. История, стриминг, новые чаты, ветки и
копии поддерживаются так же, как у остальных провайдеров.

## Автопродолжение при лимитах

`AutoContinueManager` следит за завершением ходов: при исчерпании лимита (по ошибке, тексту или
quota) он планирует продолжение после ближайшего сброса (с буфером), сохраняет расписание в
`auto-continue.json`, декорирует `AgentQuotaInfo.warning/autoContinue` и присылает `quota_update`
в открытый чат. В параметрах сессии есть переключатель, «Продолжить сейчас» и «Отменить»; предупреждения
показываются в чате при 85% лимита. Настройка хранится в `agent-prefs.json`.

