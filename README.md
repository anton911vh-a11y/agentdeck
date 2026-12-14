# AgentDeck — пульт для DeepSeek Harness, Antigravity, Codex и Claude Code

Android-приложение + Web/PWA-клиент + self-hosted Relay-сервер + агент для компьютера (macOS, Windows, Debian/Ubuntu Linux). Позволяет с телефона из любой точки мира управлять ИИ-агентами, запущенными на ваших компьютерах за NAT.

## Основные возможности

- **Единый интерфейс чатов** для **DeepSeek Harness (DSH)**, **Antigravity**, **Codex** и **Claude Code**: просмотр полной истории (сообщения, свёрнутые «Шаги агента» с рассуждениями, командами и планами), выбор модели и параметров, отправка скриншотов и файлов, продолжение и форк чатов.
- **Гибкое управление правами (5 режимов)**: *По плану*, *Всегда спрашивать*, *Основные разрешения*, *В рамках проекта*, *Разрешать полностью*.
- **Надёжные запросы разрешений**: ожидание подтверждения до 24 часов, синхронизация `x/permissions` при возврате в приложение, переход по уведомлению прямо в нужный чат/запрос, сворачивание диалога в баннер без отмены и автоочистка решённых уведомлений.
- **Мульти-хост и мульти-сервер**: подключение нескольких компьютеров (macOS, Windows, Linux) с отображением ОС и версии, управление разрешёнными папками, логами, Git-диффами и агентами.
- **Один администратор на сервер**: первый аккаунт на сервере получает роль администратора и может из *Настроек* создавать новых пользователей (даже при закрытой публичной регистрации), сбрасывать пароли и удалять аккаунты. Компьютеры и чаты у каждого пользователя изолированы.
- **Авторазворачивание на чистый VPS из приложения**: встроенный SSH-установщик разворачивает `agentdeck-relay` на выделенном порту с TLS, не затрагивая существующие сайты на `:80`/`:443`.
- **Автообновление APK**: проверка новых версий с вашего Relay-сервера или GitHub Releases.
- **Полный Web UI DSH** прямо внутри приложения через WebView со скрытым серверным обменом токенов.
- **Работа за NAT и безопасность**: исходящий WSS-туннель с хоста на Relay, TLS (включая SHA-256 pinning для самоподписанных сертификатов), пароли `scrypt`, ротация refresh-токенов, одноразовые коды привязки, allowlist рабочих каталогов.

## Архитектура

```text
Android / Web AgentDeck  ⇄  Relay (ваш VPS, TLS)  ⇄  Host Agent (macOS / Windows / Linux)  ⇄  DSH / Antigravity / Codex / Claude
```

- **Relay** (`packages/relay`) — аккаунты и администрирование пользователей, привязка хостов, WSS-туннель, reverse-proxy для Web UI, раздача APK/установщиков и Web/PWA.
- **Host Agent** (`apps/host-agent`) — фоновый демон на компьютере: обнаруживает установленные харнесы, запускает ACP/app-server процессы и проксирует их через туннель.
- **ACP Bridge** (`packages/acp-bridge`) — ACP-клиент, мультиклиентный хаб и движок политик разрешений.
- **Android** (`android/`) — клиент на Kotlin + Jetpack Compose.

Подробная спецификация: [docs/SPEC.md](docs/SPEC.md), протокол: [docs/PROTOCOL.md](docs/PROTOCOL.md), архитектура чатов: [docs/CHATS.md](docs/CHATS.md).

## Быстрый старт (локально)

Требования: Node.js ≥ 22 на компьютере; Android Studio / JDK 21 — для сборки APK.

```bash
# 1. Установка зависимостей
npm install

# 2. Запуск Relay (локально без TLS)
npm run dev:relay
#    http://127.0.0.1:8787

# 3. Привязка компьютера (код генерируется в приложении: Компьютеры → Добавить компьютер)
npm exec agentdeck-host -- pair <КОД> --relay http://127.0.0.1:8787
npm exec agentdeck-host -- run

# 4. Сборка Android APK
bash scripts/build-apk.sh
#    dist/agentdeck-debug.apk
adb install -r dist/agentdeck-debug.apk
```

На экране входа укажите адрес вашего Relay (для локальной разработки в эмуляторе: `http://10.0.2.2:8787`, для телефона в локальной сети: `http://<LAN-IP>:8787`).

## Развёртывание на собственном VPS

Есть три способа поднять Relay на своём сервере с белым IP:

1. **Прямо из Android-приложения**: на экране входа или в *Настройках* нажмите **«Развернуть свой VPS»**, укажите IP/домен, `root` и пароль — приложение установит Node.js 22 и `agentdeck-relay` на выделенный порт с TLS, не ломая уже работающие сервисы.
2. **Сервер с занятыми портами 80/443 (nginx + systemd)**: см. [deploy/README-single-server.md](deploy/README-single-server.md) и шаблоны в `deploy/nginx/`.
3. **Выделенный сервер (Docker Compose + Caddy)**: см. [deploy/README.md](deploy/README.md).

Первый зарегистрированный аккаунт автоматически становится администратором сервера. После регистрации администратора рекомендуется установить `ALLOW_REGISTRATION=false` — новых пользователей администратор сможет добавлять прямо из приложения (*Настройки → Пользователи сервера*).

## Подключение компьютеров (Host Agent)

В приложении перейдите в *Компьютеры → Добавить компьютер* и выберите вашу ОС:

### Debian / Ubuntu Linux

```bash
curl -fsSL https://relay.example.com:8444/download/install-linux.sh | bash -s -- --code "<КОД>" --relay https://relay.example.com:8444
```

Скрипт при необходимости установит Node.js 22 LTS, скачает автономный архив `agentdeck-host-linux.tar.gz`, привяжет хост и настроит `systemd`-службу `agentdeck-host.service`.

### Windows (PowerShell)

```powershell
irm https://relay.example.com:8444/download/install-windows.ps1 -OutFile $env:TEMP\install-agentdeck.ps1
powershell -ExecutionPolicy Bypass -File $env:TEMP\install-agentdeck.ps1 -Code "<КОД>" -Relay https://relay.example.com:8444
```

Скрипт проверит Node.js ≥ 22, установит автономный пакет `agentdeck-host-windows.zip`, привяжет хост и создаст фоновую задачу `AgentDeckHost` в Планировщике заданий без консольного окна.

### macOS

```bash
npm exec agentdeck-host -- pair <КОД> --relay https://relay.example.com:8444
npm exec agentdeck-host -- install-service --start
```

## Проверка инфраструктуры

```bash
# Модульные тесты и проверка типов
npm run typecheck
npm run build
npm test

# Проверка production-контура (укажите свои учётные данные)
RELAY_URL=https://relay.example.com:8444 EMAIL=admin@example.com PASSWORD=... \
  AGENT=dsh REAL_PROMPT=1 npx tsx scripts/verify-production.ts
```

Подробная инструкция по сборке Android-приложения: [docs/ANDROID_BUILD.md](docs/ANDROID_BUILD.md).

## Структура репозитория

```text
packages/protocol   общий контракт (TypeScript)
packages/relay      relay-сервер и Web/PWA-клиент (Node.js)
packages/acp-bridge ACP-клиент, хаб и политики разрешений
apps/host-agent     фоновый демон для macOS, Windows и Linux
android/            Android-приложение (Kotlin + Jetpack Compose)
deploy/             Docker Compose, Caddy, systemd, шаблоны nginx
scripts/            сборка APK, установщики Windows/Linux, проверки
docs/               спецификация, протокол, сборка
```

## Лицензия

Исходный код проекта распространяется для личного и self-hosted использования. Сторонние товарные знаки принадлежат их владельцам.
