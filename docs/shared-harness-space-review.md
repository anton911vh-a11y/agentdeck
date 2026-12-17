# Единое пространство знаний и задач для нескольких Harness-агентов

## 1. Постановка задачи

На компьютере установлено несколько экземпляров Harness (DeepSeek Harness, Antigravity, Codex, OpenCode, MultiTool и др.). У каждого — собственная память (сессии, история, файлы состояния) и собственные задачи. Цель — спроектировать **единое пространство** (общую папку), из которой все агенты:

- читают общие знания (факты, решения, контекст проекта);
- берут и сдают задачи;
- координируются, чтобы **вместе решать одну и ту же задачу**;
- назначают **старшего агента** (руководителя), который распределяет работу и разрешает конфликты.

Результат — ревью-документ для другого агента: структура папок, схема данных, алгоритм совместной работы, протокол координации, блокировки, конфликты, проверка.

---

## 2. Текущая картина (из кода и SPEC)

- Каждый агент хранит сессии и историю **у себя**: DSH — `~/.dsh/storages/session_projcache/sessions/*.json` + `~/.dsh/sessions/*/<id>/session.v4.jsonl.zstd`; Antigravity — ACP `session/list`; Codex — `thread/list`; MultiTool — `~/.local/share/gigatool/opencode.db` (SQLite).
- Задачи (prompts) живут в ACP-сессиях; exec-агенты — через `agentdeck-host exec`.
- Общей папки **нет**; каждый агент изолирован. Координация только через человека (Android UI) или ad-hoc.
- В `CHATS.md` уже есть ограничение конкурентной записи: DSH держит `session.lock` (kernel-flock); Codex делает `thread/fork` при конфликте. Это — прообраз будущей координации.

---

## 3. Целевая структура единого пространства

###3.1 Корень

```
~/.agentdeck/shared/
  knowledge/        # общие знания (read-mostly)
  tasks/            # очередь и реестр задач
  locks/            # блокировки (advisory)
  agents/           # реестр агентов и их роли
  events/           # журнал событий (append-only)
  meta/             # служебное (схема, версии, контрольные суммы)
```

### 3.2 Формат файлов

- **JSONL** для всех журналов (`events/*.jsonl`, `tasks/*.jsonl`) — дописывание, атомарная запись через `rename(tmp, final)`.
- **JSON** для справочников (`agents/registry.json`, `knowledge/index.json`).
- **Блокировки** — пустые файлы с именем `<resource>.lock` + содержимое `{holder, ts, ttl}`; проверка через `mkdir` (атомарно) или `O_EXCL`.
- **Кодировка** — UTF-8, без BOM; числа — epoch-ms в UTC.

### 3.3 Схема данных

#### `agents/registry.json`
```json
{
  "agents": [
    {
      "id": "dsh-01",
      "name": "DeepSeek Harness",
      "kind": "dsh",
      "harness": "DeepSeek Harness",
      "model": "deepseek-v4.1",
      "cwd": "/Users/.../project-x",
      "capabilities": ["acp", "webui", "exec"],
      "roles": ["worker"],
      "lastSeen":1700000000000,
      "pid": 12345
    }
  ],
  "leader": "cloudcode-01",
  "subordinates": ["agy-01", "codex-01", { "harness": "DeepSeek Harness" }],
  "assignedBy": "user",
  "assignedAt": 1700000000000
}
```

#### `tasks/queue.jsonl`
```json
{"id":"task-001","title":"Починить сборку APK","scope":"shared","priority":"high","status":"open","createdBy":"user","createdAt":1700000000000,"assignee":null,"attempts":0,"maxAttempts":3,"dependsOn":[]}
```

#### `tasks/<taskId>.json`
```json
{
  "id": "task-001",
  "spec": "Текст задачи / prompt / критерий готовности",
  "artifacts": ["knowledge/build-fixes.md"],
  "result": null,
  "startedAt": null,
 "finishedAt": null,
  "outcome": null
}
```

#### `knowledge/index.json`
```json
{"entries":[{"id":"kb-001","path":"knowledge/build-fixes.md","tags":["apk","gradle"],"updatedAt":1700000000000,"source":"dsh-01"}]}
```

#### `events/events.jsonl`
```json
{"ts":1700000000000,"type":"task.claimed","agent":"dsh-01","taskId":"task-001","payload":{}}
```

---

## 4. Алгоритм совместной работы (один промпт → несколько агентов)

### 4.1 Жизненный цикл задачи

1. **Постановка** — человек или любой агент создаёт запись в `tasks/queue.jsonl` (status=`open`).
2. **Видимость** — каждый агент **раз в N секунд** (N=2) читает `queue.jsonl` (tail, не блокируя).
3. **Назначение старшего** — см. §5 (выборы). Старший **обязан** быть; если его нет — любой агент может инициировать выборы.
4. **Раздача** — старший:
   - читает `queue.jsonl`, выбирает `open` задачу с учётом `priority` и `dependsOn`;
   - создаёт `tasks/<id>.json` (status=`assigned`, `assignee`=self);
   - пишет событие `task.assigned`;
   - **делит** задачу на подзадачи (по `capabilities` и `cwd` агентов) и создаёт дочерние записи `task001.1`, `task-001.2` …
5. **Взятие в работу** — рабочий агент:
   - атомарно кладёт `locks/task-001.1.lock` (содержимое `{holder, ts, ttl=300000}`);
   - если `mkdir` вернул EEXIST — задача занята, выбирает другую;
   - обновляет `tasks/<id>.json` → status=`in_progress`, `startedAt`;
   - пишет `task.claimed`.
6. **Выполнение** — агент работает **в своём cwd**, но:
   - читает `knowledge/` перед началом (индекс + файлы по тегам);
   - пишет промежуточные факты в `knowledge/` (через `knowledge/_drafts/<agent>/`, затем `rename` в `knowledge/`);
   - стримит прогресс в `events/` (не чаще 1/с).
7. **Сдача** — агент:
   - пишет `tasks/<id>.json` → `result`, `outcome`, `finishedAt`;
   - снимает блокировку (unlink);
   - пишет `task.done`.
8. **Приёмка** — старший:
   - проверяет `outcome` (OK / PARTIAL / FAIL);
   - при FAIL — `attempts++`, возвращает в `open` (если `attempts<maxAttempts`);
   - при OK — закрывает задачу, **обновляет `knowledge/index.json`** (новые записи), пишет `task.accepted`.
9. **Эскалация** — если задача не сдвинулась за `ttl*3` — старший получает `task.stuck`, может переназначить или разбить иначе.

### 4.2 Разрешение одной задачи **вместе** (не по очереди)

- **Общий контекст**: перед стартом старший создаёт `tasks/<id>.shared.json` — единый промпт + критерии + указатели на `knowledge/`. Все рабочие агенты читают **этот же файл** (не копии).
- **Разделение по осям**:
  - *по данным*: `scope` в `tasks/queue.jsonl` указывает каталог/проект; агент берёт только своё;
  - *по инструментам*: `capabilities` (acp/webui/exec) — старший назначает подзадачу тому, у кого нужный канал;
  - *по этапам*: `dependsOn` задаёт DAG; параллельные ветки (`.1`, `.2`) идут одновременно, `.3` ждёт обеих.
- **Совместный артефакт**: результат пишется **не в сессию агента**, а в `tasks/<id>.result.json` (схема ниже). Любой агент может читать его в любой момент.
- **Слияние**: старший (или выделенный `merger`) читает `tasks/<id>.result.json` от всех веток, сливает по `mergeStrategy` (append / overwrite / vote), пишет финальный `result`.
- **Конфликт двух агентов на одном файле** — см. §6.

###4.3 Схема `tasks/<id>.result.json`
```json
{
  "taskId": "task-001",
  "version":3,
  "parts": [
    {"agent":"dsh-01","branch":"build","status":"ok","artifact":"knowledge/build-fixes.md","checksum":"sha256:…"},
    {"agent":"agy-01","branch":"sign","status":"ok","artifact":"knowledge/sign-fixes.md","checksum":"sha256:…"}
  ],
  "merged": {"status":"ok","artifact":"knowledge/task-001-final.md","mergedBy":"dsh-01","mergedAt":1700000999000},
  "mergeStrategy": "append"
}
```

---

## 4.5 Комнаты (rooms) — контейнер пространства поверх единого пространства

Комната объединяет **несколько пользователей под одним проектом** и является контейнером их единого пространства. Всё в комнате **scoped к `roomId`** — отдельные `knowledge/`, `tasks/`, `events/`, `knowledge/_drafts/<roomId>/`, отдельная команда агентов.

- **Роли в комнате**: `owner` (создатель), `admin` (управление/приглашения), `member` (работа над проектом). Создать комнату может `owner` (обычно администратор инстанса). ON инстансе есть глобальный `admin` — он же может быть владельцем комнат.
- **Создание**: `owner` комнаты (по умолчанию инстанс-админ) вызывает `POST /v1/rooms` `{ name, projectPath, hostIds: [...] }`; комнате присваивается уникальный `roomId`.
- **Приглашения**: `owner`/`admin` комнаты приглашает пользователей по `userId` (`POST /v1/rooms/{id}/invitations`) — `{ userId | email }`; приглашённый видит комнату после `POST /v1/rooms/{id}/join`. `owner` может удалить участника.
- **Работа над одним проектом**: в комнате указывается `projectPath` (один на все комнату) и список `hostIds` (компьютеры участников). Единое пространство комнаты живёт на «ведущем» хосте (назначенном `owner`) и проксируется участникам через relay.
- **Команда агентов в комнате**: у комнаты своя команда (`mode`, `leader`, `subordinates`, `experts`) — та же схема manual/auto из §5, но данные `agents/registry.json` — `agents/rooms/<roomId>/registry.json`. Раздача задач и обмен знаниями — только внутри комнаты.
- **Права и безопасность**: доступ к ресурсам комнаты только у её участников (`member`/`admin`/`owner`); приглашения одноразовые (использованные и истёкшие удаляются), `join` по `userId`. Relay хранит комнату в store, но содержимое (кроме метаданных и состава) — на хосте под `rooms/<roomId>/`.

### Схема хранимых комнат (`store.rooms`)
```json
{
  "id": "room_xxx",
  "name": "Бэкенд метео",
  "projectPath": "/Users/anton/Projects/meteo",
  "ownerId": "u_admin",
  "hostId": "h_lead",
  "admins": ["u_admin"],
  "members": ["u_admin", "u_bob"],
  "invitations": [{ "userId": "u_bob", "issuedBy": "u_admin", "createdAt": "…", "used": false, "expiresAt": "…" }],
  "team": { "mode": "auto", "leader": "cloudcode-01", "subordinates": ["agy-01", "codex-01"] },
  "createdAt": "…"
}
```

### REST-маршруты
- `GET /v1/rooms` — комнаты текущего пользователя (`member`/`admin`/`owner`).
- `POST /v1/rooms` — создать (админ/`owner`): `name, projectPath, hostIds[]`.
- `GET|PATCH|DELETE /v1/rooms/{roomId}` — метаданные/переименование/удаление (участник/админ).
- `POST /v1/rooms/{roomId}/members` `{ userId }` — пригласить участника (админ).
- `POST /v1/rooms/{roomId}/join` — принять приглашение.
- `DELETE /v1/rooms/{roomId}/members/{userId}` — исключить (owner/admin).
- `GET /v1/rooms/{roomId}/team`, `POST /v1/rooms/{roomId}/team` — читать/настроить команду комнаты (manual/auto).
- `GET|POST /v1/rooms/{roomId}/tasks`, `POST /v1/rooms/{roomId}/tasks/{id}/claim` … — комнатные задачи (прокси на host, scoped к roomId).
- `GET /v1/rooms/{roomId}/knowledge` — индекс знаний комнаты (прокси на host).

### Взаимодействие с прототипом
- Прототип `shared-prototype-v4.mjs` — это «ведущий хост» одной комнаты. Много-пользовательская часть (relay: приглашения, join, участники) ложится на репозиторий `rooms` в store и маршруты выше.
- Каталог агентов и раздача задач в прототипе становятся командой комнаты; эксперты и `autoElect` работают внутри `rooms/<roomId>`.

---

## 5. Формирование команды: ручной и авто-режимы

Команда поддерживает **два режима** (`mode` в `registry.json`); их можно совмещать.

### 5.1 Ручной режим (`mode: "manual"`, по умолчанию)

**Старшего назначает человек** — им может быть любая модель любого установленного Harness.

- **Старший** — одна запись из `CATALOG` (модель внутри Harness), например `cloudcode-01` (Claude Code / claude-sonnet-4.6) или `dsh-01` (DeepSeek Harness / deepseek-v4.1).
- **Подчинённые** — выбор **чекбоксами** из того же каталога:
  - конкретные модели из других Harness (например, `agy-01` — Antigravity, `codex-01` — Codex);
  - либо **целый Harness** — `{ "harness": "DeepSeek Harness" }` разворачивается во все его модели (`dsh-01`, `dsh-02`, …).
- **Хранение** — `agents/registry.json`: `leader`, `subordinates[]`, `assignedBy: "user"`, `assignedAt`. Запись атомарная (tmp+rename), событие `team.assigned`.
- **Раздача задач** (`assignTask`):
  1. Кандидаты — **только выбранные подчинённые** (`resolveSubordinates`), остальные агенты из каталога не участвуют, даже если у них больше возможностей.
  2. Фильтр по `capabilities` ветки (`requires`) и по `cwd`.
  3. Если среди подчинённых нет подходящего — ветку берёт сам старший, **если** у него есть нужная capability; иначе ветка не назначается (`task.unassigned` + эскалация человеку).
- **Смена старшего** — человек в любой момент перезаписывает `leader`/`subordinates`; событие `team.assigned`, текущие задачи не отменяются.

### 5.2 Авто-режим (`mode: "auto"`)

Агенты **сами разбираются**, кто старший и кто эксперт в какой области, и могут **позвать эксперта из модели**.

- **Выбор старшего** (`autoElect`): среди живых (не `expertOnly`) агентов побеждает максимальный `weight`, при равенстве — больше capability, при равенстве — по `id`. Результат: `leader`, `assignedBy: "agents"`, событие `team.auto_elected` (с картой экспертов).
- **Экспертные роли** (`experts`): у каждого агента есть `skills[]`; строится карта `область → агент` (`gradle=dsh-01`, `manifest=agy-01`, `sign=codex-01`, `security=…`). Карта пишется в `registry.json`.
- **Раздача по экспертизе** (`autoAssignTask`): для ветки со `skill` берётся назначенный эксперт; если своего специалиста в команде нет — **вызывается эксперт из каталога моделей** (`expertOnly: true`, например `expert-01` Claude Code / claude-opus-4.6), добавляется в `subordinates`, событие `expert.summoned`.
- **Потеря старшего** (нет heartbeat >30 с): помечается `task.stuck`; далее либо ручное переназначение, либо повторный `autoElect` среди живых агентов (если включён `autoFallback`).

### 5.3 Общее

- **Роли**: `leader` — раздача, приёмка, слияние, эскалация; `worker` — выполнение; `expert` — предметная область (по `skills`); `merger` (опционально) — только слияние.
- **Безопасность**: `registry.json` пишется атомарно (tmp+rename); смена состава фиксируется в `events/` (append-only).

---

## 6. Блокировки и конфликты

### 6.1 Блокировки (advisory, файловая система)

- **Ресурс** — любой путь под `shared/`: `tasks/<id>.json`, `knowledge/<file>`, `locks/<name>`.
- **Захват**: `mkdir locks/<resource>.lock` (атомарно). Внутрь — `{holder, ts, ttl}`.
- **Проверка живости**: если `now - ts > ttl` → блокировка **протухла**, любой агент может забрать (событие `lock.stolen`).
- **Снятие**: `unlink` (только holder или лидер при протухании).
- **Иерархия**: блокировка на `tasks/<id>` **не** блокирует `tasks/<id>.result.json` — только `tasks/<id>.json` (мета).

### 6.2 Конфликт двух агентов на одном `knowledge/` файле

- **Правило**: выигрывает **последняя атомарная запись** (по `updatedAt` в `index.json`).
- **Черновики**: писать только в `knowledge/_drafts/<agent>/`; **никогда** не писать напрямую в `knowledge/`.
- **Публикация**: `rename(_drafts/<agent>/x → knowledge/x)` — атомарно; **после** — обновить `index.json` (тоже атомарно).
- **Столкновение**: если `index.json` изменился между чтением и публикацией — перечитать, смержить (3-way по `checksum`), повторить.
- **DSH-специфика**: `session.lock` (kernel-flock) **вне** `shared/` — уважается; агент не должен брать задачу, если её cwd под активной DSH-сессией (проверка через `~/.dsh/sessions/*/session.lock`).

### 6.3 Разрешение конфликтов (порядок)

1. Файловая блокировка (`locks/`) — самый дешёвый.
2. Если ресурс без блокировки — **событие** `conflict` → лидер решает в течение 5 с (переименовать/откатить/слить).
3. Если лидер молчит — **голосование** рабочих агентов (события `vote`, кворум 50%).
4. Последний рубеж — **человек** (Android UI, `task.escalated`).

---

## 7. Протокол координации (события)

Все события — **append-only** в `events/events.jsonl`. Формат:

```json
{"ts":1700000000000,"type":"task.claimed","agent":"dsh-01","taskId":"task-001","payload":{}}
```

Обязательные типы:
- `task.created / task.assigned / task.unassigned / task.claimed / task.done / task.accepted / task.stuck / task.escalated`
- `lock.acquired / lock.released / lock.stolen`
- `team.assigned / team.changed` (ручное назначение старшего и подчинённых; при `autoFallback` — `leader.fallback`)
- `team.auto_elected` (авто-режим: агенты сами выбрали старшего и карту экспертов)
- `expert.summoned` (вызван эксперт из каталога моделей под нужную `skill`)
- `knowledge.published / knowledge.conflict`
- `conflict` / `vote` (только для разрешения конфликтов, если включено)

**Подписка**: агент читает `events.jsonl` tail-ом (не блокируя), фильтрует по `taskId`/`agent`. Раз в 2 с — обязательный poll (даже если нет новых событий — для heartbeat).

**Порядок**: строго по `ts`; при равенстве — по `agent` (детерминизм для воспроизведения).

---

## 8. Проверка (acceptance)

1. **Каталог из ≥4 моделей** (Claude Code, Antigravity, Codex, DeepSeek Harness) на одной машине; `shared/` в `~/.agentdeck/shared/`.
2. Человек выбирает старшего (любая модель) и отмечает подчинённых чекбоксами (модели и/или целый Harness) → `team.assigned` записан в `registry.json`.
3. Создать `task-001` (build APK) → старший раздал ветки **только среди отмеченных подчинённых**; невыбранные агенты не получили ни одной задачи.
4. Ветки (`task-001.1`, `.2`, …) взяты в работу; для ветки без подходящего подчинённого её берёт сам старший (если есть capability), иначе `task.unassigned`.
5. Оба пишут в `knowledge/_drafts/` → публикуют → `index.json` содержит все записи, без потери.
6. `task-001.result.json` — `merged.status=ok`, артефакт в `knowledge/`.
7. Смена старшего человеком → `team.assigned`; задачи идут под нового старшего. При падении старшего без `autoFallback` — `task.stuck`, ручное переназначение.
8. Два агента пишут **один** `knowledge/x.md` → столкновение разрешается 3-way merge, `knowledge.conflict` событие есть.
9. DSH-сессия с `session.lock` → задача на тот же cwd **не** назначается (проверка `session.lock`).
10. Целый Harness в подчинённых (`{ "harness": "DeepSeek Harness" }`) разворачивается во все его модели (`dsh-01`, `dsh-02`).
11. **Авто-режим**: `mode=auto` → `autoElect` выбирает старшего по weight/capabilities (событие `team.auto_elected`), строит карту `experts` по `skills`; ветка со `skill: "security"` вызывает `expert-01` из каталога (`expert.summoned`), затем раздача идёт по экспертам.
12. `events.jsonl` воспроизводим: сортировка по `ts+agent` даёт тот же финал.

---

## 9. Ограничения и не-в-MVP

- **Не** заменяет ACP-сессии и `session.lock` — только поверх.
- **Не** делает распределённую FS (NFS/SMB) — только локальная папка; для нескольких машин — через relay (отдельный дизайн).
- **Не** вводит роли «человек» в рантайме — человек только ставит задачи и получает `task.escalated`.
- **Не** шифрует `shared/` (MVP) — права 0700, владелец = user.
- **Не** решает византийские сбои — только crash-stop.

---

## 10. Что ревьюить другому агенту

- [ ] Атомарность всех записей (tmp+rename, `O_EXCL` для блокировок).
- [ ] Отсутствие прямого write в `knowledge/` (только `_drafts` + rename).
- [ ] Ручной режим: `leader`/`subordinates` пишутся только человеком (`assignedBy: "user"`), раздача — только среди отмеченных.
- [ ] Авто-режим: `autoElect` детерминирован (weight → capabilities → id), при равных весах нет двух старших; `expert.summoned` не дублирует уже добавленного эксперта.
- [ ] Смешанный режим: ручной список подчинённых + авто-выбор среди них (или наоборот) — что приоритетнее, если `mode` менялся по ходу задачи.
- [ ] TTL блокировок и heartbeat — не короче 30 с / 10 с.
- [ ] `dependsOn` — DAG без циклов (проверка при создании).
- [ ] `mergeStrategy` — append не теряет данные при `checksum` коллизии.
- [ ] Воспроизводимость `events.jsonl` (ts+agent — уникальный ключ).
- [ ] DSH `session.lock` — не нарушается.
- [ ] `agent-prefs.json` (настройка `sharedScope`, `leaderTimeout`) — читается, не пишется в рантайме.

---

## 11. Один экран — как это выглядит для человека

- Android «Задачи»: `queue.jsonl` → карточки (id, priority, status, assignee, artifacts).
- Кнопка «Создать задачу» → `tasks/queue.jsonl` (status=open).
- Тап → `tasks/<id>.json` + `result.json` + связанные `knowledge/`.
- «Назначить старшего» → экран выбора: выпадающий список всех моделей всех Harness (любая может стать старшим); ниже — список чекбоксов подчинённых: конкретные модели (`agy-01`, `codex-01`) и/или целый Harness (`DeepSeek Harness` — выбирает все его модели). Сохранение → `team.assigned` в `registry.json`, без выборов.
- «Заблокировать» → создаёт `locks/<resource>.lock` (для ручного вмешательства).
- Смена старшего — тот же экран, перезапись `leader`/`subordinates`; текущие задачи не отменяются.

---

*Документ для ревью. Не является реализацией; реализация — отдельный этап после утверждения схемы.*