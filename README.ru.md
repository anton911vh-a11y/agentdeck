# AgentDeck — пульт для DeepSeek Harness, Antigravity, Codex, Claude Code, OpenCode и MultiTool

[Анонс проекта](https://github.com/anton911vh-a11y/agentdeck/discussions/4) · [English](README.md)

Android-приложение + Web/PWA-клиент + настольный клиент для компьютера + self-hosted Relay-сервер + настольное приложение и демон для компьютера (macOS, Windows, Linux). Позволяет с телефона из любой точки мира управлять ИИ-агентами, запущенными на ваших компьютерах за NAT.

## Демо

[![Codex отвечает на запрос в веб-чате AgentDeck](docs/media/agentdeck-codex-web-demo.gif)](docs/media/agentdeck-codex-web-demo.mp4)

В записи показан реальный сеанс Codex. Подключённый компьютер запускает агента, а Relay передаёт ответ в веб-чат по мере поступления. Нажмите на превью, чтобы открыть полную запись.

## Основные возможности

- **Единый интерфейс чатов** для **DeepSeek Harness (DSH)**, **Antigravity**, **Codex**, **Claude Code**, **OpenCode** и **MultiTool**: просмотр полной истории (сообщения, свёрнутые «Шаги агента» с рассуждениями, командами и планами), выбор модели и параметров, отправка скриншотов и файлов, продолжение и форк чатов.
- **Автопродолжение при лимитах**: предупреждение о скором исчерпании лимита, планирование продолжения после сброса, ручной запуск/отмена и переключатель в параметрах чата.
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
Android / Web / Desktop AgentDeck  ⇄  Relay (ваш VPS, TLS)  ⇄  Host Agent (macOS / Windows / Linux)  ⇄  DSH / Antigravity / Codex / Claude / OpenCode / MultiTool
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

# 4. Сборка Android APK (release-подпись)
#    Для подписи положите release-keystore в android/app/agentdeck-release.keystore
#    и параметры в android/keystore.properties (файлы в .gitignore).
bash scripts/build-apk.sh
#    dist/agentdeck.apk
adb install -r dist/agentdeck.apk
```

На экране входа укажите адрес вашего Relay (для локальной разработки в эмуляторе: `http://10.0.2.2:8787`, для телефона в локальной сети: `http://<LAN-IP>:8787`).

## Развёртывание на собственном VPS

Есть три способа поднять Relay на своём сервере с белым IP:

1. **Прямо из Android-приложения**: на экране входа или в *Настройках* нажмите **«Развернуть свой VPS»**, укажите IP/домен, `root` и пароль — приложение установит Node.js 22 и `agentdeck-relay` на выделенный порт с TLS, не ломая уже работающие сервисы.
2. **Сервер с занятыми портами 80/443 (nginx + systemd)**: см. [deploy/README-single-server.md](deploy/README-single-server.md) и шаблоны в `deploy/nginx/`.
3. **Выделенный сервер (Docker Compose + Caddy)**: см. [deploy/README.md](deploy/README.md).

Первый зарегистрированный аккаунт автоматически становится администратором сервера. После регистрации администратора рекомендуется установить `ALLOW_REGISTRATION=false` — новых пользователей администратор сможет добавлять прямо из приложения (*Настройки → Пользователи сервера*).

## Подключение компьютеров (AgentDeck Host)

Настольное приложение **AgentDeck Host** устанавливается на компьютер с AI-харнесами (macOS, Windows, Linux), работает в системном трее, само находит DeepSeek Harness, Antigravity, Codex, Claude Code, Gemini, OpenCode и MultiTool, показывает связку «компьютер → Relay → агенты» и не требует установки Node.js — Host Agent и рантайм Electron уже встроены.

Актуальные установщики публикуются в [GitHub Releases](https://github.com/anton911vh-a11y/agentdeck/releases/latest).

**Android:** сборки выходят в release-режиме (не debug) и публикуются как обычные релизы; в каждом релизе лежат `agentdeck.apk` и `version.json` (канал `stable`, размер и SHA-256 APK для автообновления). Скачать последнюю версию: [agentdeck.apk](https://github.com/anton911vh-a11y/agentdeck/releases/latest/download/agentdeck.apk) или из ассетов релиза.

### macOS

1. Скачайте `AgentDeck-Host-<версия>-mac-arm64.dmg` для Apple Silicon или `AgentDeck-Host-<версия>-mac-x64.dmg` для Intel.
2. Откройте DMG и перетащите **AgentDeck Host.app** в «Программы».
3. Запустите приложение. Сборка подписана ad-hoc и не нотаризована, поэтому при первом запуске Gatekeeper может предупредить о неизвестном разработчике — откройте через **ПКМ → Открыть** или снимите quarantine:
   ```bash
   xattr -dr com.apple.quarantine "/Applications/AgentDeck Host.app"
   ```

### Windows

1. Скачайте `AgentDeck-Host-Setup-<версия>-x64.exe`.
2. Запустите установщик — права администратора не нужны, можно выбрать папку установки.
3. Установщик создаст ярлыки в меню «Пуск» и на рабочем столе и зарегистрирует автозапуск. Если SmartScreen предупреждает о неизвестном издателе, выберите **«Подробнее → Выполнить в любом случае»**.

### Linux

- **AppImage:** скачайте `AgentDeck-Host-<версия>-x86_64.AppImage`, выдайте право на запуск и откройте:
  ```bash
  chmod +x AgentDeck-Host-*.AppImage
  ./AgentDeck-Host-*.AppImage
  ```
- **Debian / Ubuntu (`deb`):**
  ```bash
  sudo apt install ./AgentDeck-Host-<версия>-amd64.deb
  ```
  После установки приложение появится в меню приложений. В GNOME для значков в трее может потребоваться расширение AppIndicator.

### Первая привязка

1. В приложении AgentDeck на телефоне откройте **Компьютеры → Добавить компьютер** и возьмите адрес Relay и одноразовый код (действует 10 минут).
2. В AgentDeck Host укажите адрес Relay, код привязки и имя компьютера, затем нажмите **«Подключить компьютер»**.
3. Приложение найдёт установленные харнесы, отправит запрос привязки, поднимет исходящий WSS-туннель (входящие порты не нужны) и откроет экран **«Обзор»**.
4. Закройте окно — приложение останется в системном трее и продолжит работать. Чтобы оно запускалось после перезагрузки, включите **Настройки → Запускать при входе в систему**.

Также поддерживается ссылка привязки вида `agentdeck://pair?relay=https%3A%2F%2Frelay.example.com%3A8444&code=7K4M-9Q2P&name=MacBook`: приложение откроет окно с заполненными полями, а если компьютер уже привязан — предложит подтвердить перепривязку.

### Обновление и уже привязанный компьютер

- Установка новой версии поверх старой сохраняет каталог `~/.agentdeck` (`config.json`, разрешённые папки, журнал). Новый код привязки **не нужен**: приложение само подхватит существующую конфигурацию и откроется сразу в «Обзоре».
- Если раньше хост запускался как системная служба или задача CLI (`agentdeck-host install-service`), остановите и удалите её, чтобы не было двух демонов:
  ```bash
  # macOS/Linux, если служба ставилась из репозитория
  node apps/host-agent/bin/agentdeck-host.mjs uninstall-service

  # macOS вручную
  launchctl bootout "gui/$(id -u)/com.agentdeck.host" 2>/dev/null || true
  rm -f ~/Library/LaunchAgents/com.agentdeck.host.plist

  # Linux
  systemctl --user disable --now agentdeck-host.service
  # Windows (PowerShell/cmd)
  schtasks /End /TN AgentDeckHost & schtasks /Delete /TN AgentDeckHost /F
  ```
- Код привязки одноразовый и хранится на Relay только в виде хеша — восстановить прежний код нельзя. Если приложение всё же открыло экран «Привязка компьютера», хотя конфигурация раньше была, проверьте, что файл `~/.agentdeck/config.json` на месте и хост не удалён в приложении AgentDeck; для новой привязки создайте новый код в телефоне.

Подробное описание интерфейса, трея, ссылки `agentdeck://`, автозапуска и сборки установщиков — в [docs/HOST_DESKTOP.md](docs/HOST_DESKTOP.md).

### Управление с другого компьютера (AgentDeck Desktop)

Для работы с хостами с ноутбука или другого компьютера есть настольный клиент **AgentDeck Desktop** (macOS, Windows, Linux). Он подключается к тому же Relay и даёт тот же набор возможностей, что и Android-приложение: список компьютеров и агентов, чаты с потоковой выдачей, разрешения, модели, вложения, форк и takeover диалогов, Web UI, запуск CLI-задач и просмотр логов.

Установщики — в [GitHub Releases](https://github.com/anton911vh-a11y/agentdeck/releases/latest): `AgentDeck-Desktop-*-mac-*.dmg`, `AgentDeck-Desktop-Setup-*-x64.exe`, `AgentDeck-Desktop-*.AppImage` и `.deb`.

При первом запуске укажите адрес Relay и войдите в аккаунт — клиент сразу покажет все компьютеры. Подробное описание: [docs/CLIENT_DESKTOP.md](docs/CLIENT_DESKTOP.md).

### Headless-установка (сервер / терминал)

Без графического интерфейса можно использовать прежние скрипты и CLI (потребуется Node.js ≥ 22):

**Debian / Ubuntu Linux**

```bash
curl -fsSL https://relay.example.com:8444/download/install-linux.sh | bash -s -- --code "<КОД>" --relay https://relay.example.com:8444
```

**Windows (PowerShell)**

```powershell
irm https://relay.example.com:8444/download/install-windows.ps1 -OutFile $env:TEMP\install-agentdeck.ps1
powershell -ExecutionPolicy Bypass -File $env:TEMP\install-agentdeck.ps1 -Code "<КОД>" -Relay https://relay.example.com:8444
```

**macOS / вручную**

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
apps/host-desktop   настольное приложение AgentDeck Host (Electron: трей, онбординг, установщики)
apps/client-desktop настольный клиент AgentDeck Desktop (управление хостами и чатами через Relay)
android/            Android-приложение (Kotlin + Jetpack Compose)
deploy/             Docker Compose, Caddy, systemd, шаблоны nginx
scripts/            сборка APK, установщики Windows/Linux, проверки
docs/               спецификация, протокол, сборка
```

## Участие в разработке

[Руководство для разработчиков](CONTRIBUTING.md) на английском описывает локальный запуск, проверки и отправку первого pull request.

## Лицензия

AgentDeck распространяется по [лицензии MIT](LICENSE). Сторонние товарные знаки принадлежат их владельцам.
