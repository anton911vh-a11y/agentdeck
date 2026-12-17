# AgentDeck — Android-пульт для DeepSeek Harness и Antigravity

Статус: спецификация v1 (реализуется). Язык продукта: русский UI, английские идентификаторы.

## 1. Цель

Дать владельцу возможность с телефона Android **полноценно управлять агентами, запущенными на его компьютерах**:

- DeepSeek Harness (DSH): сессии, чат, стриминг, approvals, модели, полный web-интерфейс.
- Antigravity (Google): сессии, чат, стриминг, approvals, модели/режимы, полный web-интерфейс.
- Произвольные CLI-агенты, установленные на компьютере (codex, claude, gemini, opencode, свои команды) — запуск задач и стриминг вывода.
- Работа из любой точки мира: домашний компьютер за NAT, VPS с белым IP как relay; никаких входящих портов на домашнем компьютере.
- Несколько компьютеров (hosts) под одним аккаунтом; несколько агентов на каждом хосте.

Не цель: заменить web-интерфейсы DSH/Antigravity; приложение даёт нативный мобильный UX для основных сценариев и встроенный WebView для 100% функций оригинального UI.

## 2. Что уже даёт платформа (проверено на этой машине)

- **DSH ACP**: `dsh --profile acp` — stdio JSON-RPC ACP v1: initialize, session/new|list|resume|close|prompt|cancel, set_config_option, request_permission, session/update (текст, thinking, tool_call, plan, usage). Проверено: initialize + session/new работают.
- **DSH Web UI**: `dsh --profile web --no-open --port 0 --public-url <url>/ui/<hostId>/ --trusted-host <relayHost>` — печатает tokenized URL; официально поддерживает reverse proxy: preserve Host, strip mount prefix, forward Upgrade, rewrite cookie Path, trusted-host fence. Полный интерфейс = встроенный WebView.
- **Antigravity ACP**: `~/.gemini/bin/agy acp` — ACP v1: initialize, session/new, models, modes, permissions. Проверено: initialize + session/new работают, список моделей Gemini/Claude.
- **Antigravity remote control**: `agy remote-control start` — официальный web/mobile remote control (внешний сервис Google). Показываем в приложении как опцию/ссылку; не являемся его заменой.
- **Antigravity local hub**: `agy --hub` слушает 127.0.0.1:<port> и отдаёт web UI Antigravity. Может быть проксирован через relay так же, как DSH (исследовать в адаптере; fallback = ACP).

## 3. Архитектура

~~~
+---------------------+          HTTPS + WSS           +----------------------+
|  Android App        | <============================> |  Relay (VPS, белый IP)|
|  AgentDeck          |   REST /v1, WSS /v1/acp,       |  Node 22+, Caddy TLS  |
|  Compose + WebView  |   WebView /ui/{hostId}/        |  аккаунты, пары,      |
+---------------------+                                |  туннель, прокси      |
                                                       +----------+-----------+
                                                                  | исходящий WSS
                                                                  | (NAT-friendly)
                                                       +----------v-----------+
                                                       |  Host Agent          |
                                                       |  (Mac/Windows/Linux) |
                                                       |  ~/.agentdeck/       |
                                                       +----------+-----------+
                                                                  | stdio JSON-RPC / HTTP
                                              +-------------------+-------------------+
                                              |                   |                   |
                                        dsh --profile acp   agy acp             exec-агенты
                                        dsh --profile web   (Antigravity)       (codex/claude/...)
~~~

Три канала управления:

1. **ACP-канал (нативный)** — приложение общается JSON-RPC ACP через relay и host agent с процессами `dsh --profile acp` и `agy acp`. Это основной мобильный UX: список сессий, чат, стриминг, approvals, модели.
2. **Web UI канал (полный)** — host agent поднимает `dsh --profile web` на loopback, relay проксирует его через туннель на `/ui/{hostId}/`; приложение открывает WebView. Аутентификация DSH token exchange выполняется server-side, токен не попадает в URL приложения.
3. **Exec-канал** — для CLI-агентов без ACP: запуск задачи, стриминг stdout/stderr, отмена.

## 4. Компоненты и границы

### 4.1 Relay (`packages/relay`)
- Аккаунты владельца (email+пароль, scrypt), access/refresh токены (HMAC), cookie сессии для WebView.
- Пары host↔аккаунт: одноразовый код (8 символов, TTL 10 мин), host token (32 байта, хранится hash).
- Туннель: host agent подключается исходящим WSS `/v1/tunnel`; мультиплексирование HTTP-потоков, WebSocket-потоков, control-команд и ACP-каналов по одному соединению.
- Прокси `/ui/{hostId}/*` (HTTP+WS) с проверкой cookie, rewrite Set-Cookie Path, bootstrap token exchange.
- REST API для приложения, WS ACP endpoint.
- Хранилище: JSON-файл с атомарной записью (single-owner self-hosted), без нативных зависимостей.
- Deploy: Docker + Caddy (TLS), systemd; также LAN-режим без TLS.

### 4.2 Host Agent (`apps/host-agent`)
- CLI: `agentdeck-host pair <code> --relay <url>`, `agentdeck-host run`, `status`, `unpair`, `install-service`.
- Конфиг `~/.agentdeck/config.json`, логи `~/.agentdeck/logs/`.
- Обнаружение агентов: DSH (Desktop app CLI или `dsh` в PATH), Antigravity (`~/.gemini/bin/agy` или PATH), CLI-агенты (codex/claude/gemini/opencode) + ручное добавление.
- Супервизор ACP-процессов, ACP-хаб (см. `packages/acp-bridge`): initialize один раз, мультиплексирование запросов от приложения, broadcast notifications, permission routing, кэш транскриптов.
- DSH Web UI supervisor: поднимает `dsh --profile web` на свободном порту, парсит tokenized URL, отдаёт relay по команде `ui.bootstrap`.
- Exec-адаптер: запуск команды с подстановкой `{prompt}`, стриминг, отмена, таймауты.
- Только loopback-соединения наружу; никаких входящих портов.

### 4.3 ACP Bridge (`packages/acp-bridge`)
- JSON-RPC 2.0 клиент ACP поверх stdio.
- `AcpConnection`: initialize, request/response correlation, notifications, server→client methods (fs/*, terminal/*, session/request_permission).
- `AcpHub`: один дочерний процесс на агента; N клиентов; remap id; кэш `session/update` в JSONL; custom extension `x/transcript` для истории; `x/sessions` = session/list.
- Безопасность: fs/terminal capabilities не рекламируются; permissions маршрутизируются владельцу (если клиент offline — отказ по таймауту).

### 4.4 Android (`android/`)
- Kotlin 2.x, Jetpack Compose Material3, minSdk 26, compile/target 34.
- OkHttp (REST + WS), kotlinx.serialization, DataStore, Navigation Compose, WebView.
- Экраны: сервер/вход, хосты, агенты, сессии, чат (ACP), WebView full UI, exec-задача, настройки, pairing.
- Русские строки, тёмная тема, стриминг, permission-диалоги, восстановление соединения, локальные уведомления.

## 5. Функциональные требования

### FR-1 Аккаунт и хосты
- Регистрация/вход по email+пароль на relay (self-hosted, единственный владелец по умолчанию; допускается несколько пользователей).
- Добавление хоста: приложение показывает код; на компьютере `agentdeck-host pair <code> --relay <url>`; хост появляется online.
- Список хостов: имя, ОС, версия, online/offline, агенты. Удаление/переименование.

### FR-2 Агенты
- Автообнаружение DSH, Antigravity, CLI-агентов; ручное добавление (имя, команда, аргументы, cwd).
- Статус running/stopped/error; start/stop/restart; версия/возможности.
- «Раздать задачу»: ACP prompt или exec-задача.

### FR-3 ACP-чат
- Новые сессии с выбором cwd (только разрешённые каталоги хоста) и модели/effort.
- session/list + resume; история из кэша host agent.
- Стриминг: assistant text, thinking, tool calls/updates, plan, usage, stop reason.
- Approvals: allow once/always/reject (варианты из ACP), таймаут.
- Cancel, смена модели/режима, close session.
- Работа при блокировке телефона/переподключении: host agent продолжает сессию, приложение восстанавливает состояние.

### FR-4 Полный Web UI
- Кнопка «Полный интерфейс» для DSH (и Antigravity, если адаптер поддерживает): открывается WebView на `/ui/{hostId}/`.
- Server-side token exchange, cookie rewrite, WebSocket проксирование, работа upload/download, сохранение cookie.
- Ошибки/офлайн — понятные сообщения.

### FR-5 Exec-агенты
- Задача = prompt; запуск шаблона команды; стриминг вывода; отмена; история задач (последние N).

### FR-6 Надёжность
- Автопереподключение WS с backoff; heartbeat; offline-статусы.
- Relay без потери данных при рестарте (JSON store, atomic write).
- Host agent автозапуск (launchd/systemd), логи, health.

## 6. Безопасность

- TLS обязателен в интернете (Caddy/nginx); plain HTTP разрешён только для loopback и `.local` хостов (Android network security config и проверки URL на Android/desktop). LAN-серверы без TLS не принимаются.
- Модель угроз и границы доверия:
  - Relay — единственный публичный компонент; он видит метаданные аккаунтов/хостов/задач и проксирует трафик, но не хранит пароли в открытом виде и не проксирует произвольные URL (только зарегистрированные хосты владельца).
  - Host Agent инициирует исходящее WSS-соединение и не открывает входящих портов; ACP-процессы и локальные инструменты работают с правами пользователя хоста.
  - Клиенты одного владельца (телефон/десктоп/PWA) считаются доверенными по отношению друг к другу; чужой аккаунт не может подключиться к хосту или ACP-каналу другого владельца.
  - Permission-запросы ACP доставляются только каналу, владеющему активной сессией/промптом; при его отключении запрос отменяется, а не переходит другим клиентам. Запросы, инициированные самим хостом без активного клиента, допустимо транслировать подключённым клиентам.
  - Режим `project` автоматически разрешает только чтение и правки внутри cwd проекта; удаление, выполнение команд, сеть и опасные команды всегда требуют подтверждения. `full` / `all:true` включаются только явным действием владельца и действуют на все сессии хоста.
  - `X-AgentDeck-Client-IP` принимается только от доверенных прокси (`TRUST_PROXY=true` + `TRUSTED_PROXIES`, по умолчанию loopback); иначе используется адрес TCP-пира.
  - Публичные скачивания: `/download/install-*.{sh,ps1}`, `/download/agentdeck-host-*.{zip,tar.gz}`, `/download/version.json`. APK `/download/agentdeck.apk` требует авторизацию, если явно не включён `ALLOW_PUBLIC_APK=true`.
  - Регистрация по умолчанию `ALLOW_REGISTRATION=first-user`: первый аккаунт становится администратором, последующие самрегистрации закрыты; `VpsDeployer` создаёт владельца до публикации nginx и сразу выставляет `false`.
- Пароли: scrypt + salt; access token HMAC (TTL 1ч), refresh (TTL 30 дней, rotation, hash в store).
- Host token: 32 bytes random, hash в store, передаётся только в заголовке WSS.
- Pairing code: 8 символов, TTL 10 мин, одноразовый, rate limit.
- DSH launch token не попадает к клиенту: relay выполняет exchange сам.
- Cookie WebView: HttpOnly, Secure, SameSite=Lax, Path=/`/ui/{hostId}/`; проверка Origin для mutating proxy-запросов.
- ACP: fs/terminal client capabilities выключены; cwd только из allowlist хоста; permissions подтверждает владелец.
- Аудит: relay лог подключений/команд; host agent лог сессий (без секретов).
- Rate limiting на логин/pairing; блокировка после N попыток.

## 7. Не входит в MVP

- Push через FCM (MVP: foreground service/WS + локальные уведомления; FCM — следующий шаг).
- Мультипользовательские роли и sharing (Liveshare-подобное).
- Полный file manager/terminal в нативном UI (есть в web UI DSH).
- iOS.
- Antigravity remote-control внутри приложения как обязательный путь (показываем статус/ссылку; основной канал — ACP).

## 8. Структура репозитория

~~~
deepseek-app/
  package.json                  # npm workspaces
  tsconfig.base.json
  docs/SPEC.md                  # этот файл
  docs/PROTOCOL.md              # wire-контракт
  docs/DEPLOY_VPS.md
  docs/ANDROID_BUILD.md
  packages/protocol/            # общие типы контракта
  packages/acp-bridge/          # ACP клиент + хаб
  packages/relay/               # relay server
  apps/host-agent/              # host agent + адаптеры
  android/                      # Android Studio проект
  deploy/                       # docker-compose, Caddyfile, systemd
  scripts/                      # e2e, build-apk, install-host
  tests/                        # e2e фикстуры
~~~

## 9. Проверка (acceptance)

1. `npm install && npm test` — зелёные unit-тесты protocol/relay/acp-bridge/host-agent.
2. `npm run typecheck` — без ошибок.
3. E2E локально: relay + host agent на этой машине; тестовый клиент:
   - регистрация/логин;
   - код пары; host agent pair; host online; agents list содержит DSH и Antigravity;
   - ACP через relay: initialize, session/new (DSH), prompt «ответь одним словом» → streaming updates → stopReason;
   - ACP Antigravity: session/new → prompt → updates;
   - DSH UI bootstrap: GET /ui/{hostId}/enter?ticket → Set-Cookie → GET /ui/{hostId}/ 200 HTML; WS upgrade проходит.
4. `cd android && ./gradlew assembleDebug` — APK собран; установка на эмулятор (AVD android-37.1) и smoke-скриншот экрана входа/хостов.
5. Документация: README (RU) с быстрым стартом; DEPLOY_VPS; ANDROID_BUILD; инструкция pairing.

## 10. Команды

~~~
npm install
npm run typecheck
npm test
npm run dev:relay            # relay на http://127.0.0.1:8787
npm run dev:host -- run      # host agent (нужен pairing)
npm run e2e                  # полный локальный e2e
bash scripts/build-apk.sh    # debug APK
~~~
