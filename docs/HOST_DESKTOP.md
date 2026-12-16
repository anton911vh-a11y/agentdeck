# AgentDeck Host — настольное приложение для компьютера

AgentDeck Host — приложение для macOS, Windows и Linux, которое устанавливается на компьютер с AI-харнесами (DeepSeek Harness, Antigravity, Codex, Claude Code и др.) и работает в системном трее. Оно заменяет ручную установку Node.js и запуск CLI-демона: внутри приложения уже есть встроенный Host Agent и Node-рантайм Electron.

## Установка

Актуальные сборки: [GitHub Releases](https://github.com/anton911vh-a11y/agentdeck/releases/latest). Внутри установщика уже есть Host Agent и Node.js-рантайм Electron — отдельно ставить Node.js не нужно.

### macOS

1. Выберите пакет по архитектуре: `AgentDeck-Host-<версия>-mac-arm64.dmg` для Apple Silicon или `AgentDeck-Host-<версия>-mac-x64.dmg` для Intel.
2. Откройте DMG и перетащите `AgentDeck Host.app` в папку «Программы».
3. Запустите приложение. Сборка подписывается ad-hoc и не проходит нотаризацию Apple, поэтому Gatekeeper при первом запуске может показать предупреждение. Откройте приложение через ПКМ → «Открыть» либо выполните:
   ```bash
   xattr -dr com.apple.quarantine "/Applications/AgentDeck Host.app"
   ```
4. При необходимости включите автозапуск в настройках приложения — оно будет стартовать свёрнутым в трей.

### Windows

1. Скачайте `AgentDeck-Host-Setup-<версия>-x64.exe`.
2. Запустите установщик. Права администратора не требуются, установка идёт в профиль пользователя; можно выбрать каталог установки.
3. Установщик создаёт ярлыки в меню «Пуск» и на рабочем столе. Если SmartScreen предупредит о неизвестном издателе, нажмите «Подробнее → Выполнить в любом случае».
4. Автозапуск регистрируется установщиком; приложение стартует с аргументом `--background`, сразу в трей.

### Linux

- **AppImage:** скачайте `AgentDeck-Host-<версия>-x86_64.AppImage`, выполните `chmod +x AgentDeck-Host-*.AppImage` и запустите файл.
- **Debian / Ubuntu:** установите пакет командой `sudo apt install ./AgentDeck-Host-<версия>-amd64.deb`.
- В GNOME для значков в системном трее может понадобиться расширение AppIndicator. Автозапуск создаёт файл `~/.config/autostart/agentdeck-host.desktop`.

### Первая привязка

- В приложении AgentDeck на телефоне откройте **Компьютеры → Добавить компьютер** и возьмите адрес Relay и одноразовый код (живёт 10 минут).
- Введите их в окне онбординга вместе с именем компьютера. После привязки приложение покажет экран «Обзор» и останется работать в трее после закрытия окна.
- Можно открыть приложение по ссылке `agentdeck://pair?relay=...&code=...&name=...` — поля заполнятся автоматически (при уже существующей привязке приложение сначала спросит подтверждение перепривязки).

### Обновление и уже привязанный компьютер

- Обновление поверх старой версии не трогает `~/.agentdeck` (`config.json`, разрешённые папки, журнал). Если компьютер уже привязан, **новый код привязки не нужен**: приложение сразу подхватит конфигурацию и откроется в «Обзоре».
- Если ранее хост был установлен как фоновая CLI-служба (`agentdeck-host install-service`), её лучше удалить перед переходом на настольное приложение, чтобы два демона не делили `daemon.pid`:
  ```bash
  # macOS/Linux, если служба ставилась из репозитория
  node apps/host-agent/bin/agentdeck-host.mjs uninstall-service

  # macOS вручную
  launchctl bootout "gui/$(id -u)/com.agentdeck.host" 2>/dev/null || true
  rm -f ~/Library/LaunchAgents/com.agentdeck.host.plist

  # Linux
  systemctl --user disable --now agentdeck-host.service

  # Windows (cmd/PowerShell)
  schtasks /End /TN AgentDeckHost & schtasks /Delete /TN AgentDeckHost /F
  ```
- Старый код привязки восстановить нельзя: на Relay он хранится только в виде хеша и действует 10 минут. Если приложение открыло экран привязки при существующем `~/.agentdeck/config.json`, проверьте, что файл на месте, а хост не удалён в приложении AgentDeck. Для новой привязки создайте новый код в телефоне.

## Как это выглядит для пользователя

1. Пользователь скачивает установщик для своей ОС из GitHub Releases (или получает ссылку `agentdeck://pair?...` из приложения AgentDeck).
2. При первом запуске открывается окно онбординга с тремя полями:
   - **Адрес Relay** (`https://relay.example.com:8444` или локальный `http://127.0.0.1:8787`);
   - **Код привязки** (одноразовый, 10 минут);
   - **Имя компьютера** (по умолчанию имя ОС).
3. После нажатия «Подключить компьютер» приложение:
   - проверяет установленные харнесы (DeepSeek Harness, Antigravity, Codex, Claude Code, Gemini, OpenCode);
   - отправляет запрос привязки на Relay;
   - сохраняет конфигурацию в `~/.agentdeck/config.json` с правами `0600`;
   - запускает встроенный фоновый демон и поднимает исходящий WSS-туннель.
4. Приложение переходит в основной интерфейс и показывает связку **«Этот компьютер → Relay → Агенты»**: состояние туннеля, найденные агенты и их возможности (ACP / Чат / Web UI / Задачи), разрешённые папки и последние события журнала.
5. Окно можно закрыть — приложение сворачивается в системный трей и продолжает работать. В меню трея доступны статус, список агентов, пересканирование, журнал, автозапуск и выход.

### Разделы основного окна

- **Обзор** — статус подключения, схема «компьютер → Relay → агенты», ID хоста (копируется кликом), версия, дата привязки, карточки агентов, список разрешённых папок, последние строки журнала.
- **Журнал** — `~/.agentdeck/logs/host.log` с автообновлением, копированием и открытием папки логов.
- **Настройки** — переименование компьютера, переключатели «Запускать при входе» и «Сворачивать в трей при закрытии окна», управление разрешёнными папками (системный диалог выбора каталога), отвязка с подтверждением, ссылка на GitHub и версия.

### Трей и фоновая работа

- Иконка трея меняет цвет по состоянию: зелёная — туннель онлайн, жёлтая — подключение, серая — нет связи/не привязан.
- Клик по иконке открывает окно. В контекстном меню: статус, Relay, количество агентов, подменю агентов с их состоянием, «Пересканировать агентов», «Журнал», «Запускать при входе», «Выйти».
- Приложение single-instance: повторный запуск фокусирует существующее окно и обрабатывает переданную ссылку `agentdeck://`.
- Фоновый демон запускается как дочерний процесс Electron (`ELECTRON_RUN_AS_NODE=1`), поэтому отдельный Node.js на компьютере не нужен. При падении демона приложение перезапускает его с нарастающей задержкой. Для защиты от осиротевших процессов демону передаётся `AGENTDECK_PARENT_PID`; при завершении приложения он останавливается сам.
- Если хост уже запущен как системная служба (`agentdeck-host install-service`), приложение определяет это по `status.json` и не запускает второй демон, показывая «системная служба». Изменение папок/имени в таком режиме попросит перезапустить службу вручную.

### Ссылка привязки

Формат deep link:

```text
agentdeck://pair?relay=https%3A%2F%2Frelay.example.com%3A8444&code=7K4M-9Q2P&name=MacBook
```

- Поддерживается на macOS (`open-url`), Windows и Linux (аргумент командной строки / `second-instance`).
- При первом запуске поля заполняются автоматически и привязка выполняется сразу.
- Если компьютер уже привязан, приложение спрашивает подтверждение и предлагает перепривязаться к новому Relay.
- На Linux и Windows протокол `agentdeck` регистрируется установщиком (`protocols` в `electron-builder.yml`).

### Автозапуск

- **macOS** — Login Item через `app.setLoginItemSettings`; при старте после входа система сообщает `wasOpenedAtLogin`, и окно не показывается — приложение сразу уходит в трей.
- **Windows** — запись автозапуска с аргументом `--background`; установщик NSIS ставит приложение в профиль пользователя без прав администратора, создаёт ярлыки в меню «Пуск» и на рабочем столе.
- **Linux** — файл `~/.config/autostart/agentdeck-host.desktop` с `Exec=<путь> --background` (для AppImage используется путь из `$APPIMAGE`).

## Установщики

Все установщики собираются в GitHub Actions (`.github/workflows/desktop-apps.yml`) при пуше тега `v*` или вручную (`workflow_dispatch`) и прикрепляются к GitHub Release.

| ОС | Формат | Особенности |
| --- | --- | --- |
| macOS | `AgentDeck-Host-<version>-mac-arm64.dmg`, `...-mac-x64.dmg`, zip | Отдельные сборки для Apple Silicon (`arm64`) и Intel (`x64`); приложение называется `AgentDeck Host.app`. Сборка подписывается ad-hoc через `scripts/after-pack.cjs`, но не нотаризуется: при первом запуске macOS может попросить «Открыть» через контекстное меню (ПКМ → Открыть) или `xattr -dr com.apple.quarantine "/Applications/AgentDeck Host.app"`. Для полноценной подписи и нотаризации передайте `CSC_LINK`/`CSC_KEY_PASSWORD` и `APPLE_ID`/`APPLE_APP_SPECIFIC_PASSWORD`/`APPLE_TEAM_ID`. |
| Windows | `AgentDeck-Host-Setup-<version>-x64.exe` (NSIS) | Установка в пользовательский каталог, выбор папки установки, ярлыки, автозапуск, без прав администратора. Неподписанный exe может вызвать SmartScreen («Подробнее → Выполнить в любом случае»). |
| Linux | `AgentDeck-Host-<version>-x86_64.AppImage`, `AgentDeck-Host-<version>-amd64.deb` | AppImage: `chmod +x` и запуск. deb: `sudo apt install ./AgentDeck-Host-<version>-amd64.deb` (подтянет зависимости Electron). |

Внутри установщика лежат:

- собранный renderer и main Electron (`app.asar`);
- встроенный Host Agent (`resources/host-agent/bin/agentdeck-host.mjs`, `dist/host-agent.mjs`, `node_modules/ws`);
- иконки приложения и трея (`resources/assets`).

Установщик не трогает `~/.agentdeck` при обновлении: привязка, папки и журнал сохраняются.

### Headless-режим для серверов

Для Linux-сервера без графической оболочки остаются скрипты `scripts/install-linux.sh` и `scripts/install-windows.ps1`, а также команды `agentdeck-host pair/run/install-service`; они требуют установленный Node.js ≥ 22 и настраивают systemd/Планировщик заданий. Настольное приложение — рекомендуемый способ для рабочего компьютера.

## Данные и безопасность

- Каталог данных: `~/.agentdeck` или `AGENTDECK_HOME`:
  - `config.json` — Relay URL, ID хоста, токен, разрешённые папки;
  - `status.json` — PID, состояние туннеля и список агентов (обновляет демон);
  - `logs/host.log` — журнал с редактированием токена;
  - `desktop-prefs.json` — настройки окна и автозапуска;
  - `desktop/` — служебные данные Electron.
- Renderer работает с `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`, локальным CSP и загружается только из файла приложения. Наружу доступен только `preload` API через `contextBridge`.
- Наружу приложение открывает только `http/https` ссылки через системный браузер.
- Токен хоста не передаётся в renderer; он остаётся в `config.json` и процессе демона.

## Сборка и проверка

```bash
npm install
npm run build
npm run typecheck
npm test

# macOS-установщик (arm64 текущей машины)
cd apps/host-desktop
CSC_IDENTITY_AUTO_DISCOVERY=false npm run dist:mac

# Windows / Linux собираются на соответствующих ОС или в GitHub Actions
npm run dist:win
npm run dist:linux
```

Иконки генерируются скриптом `node scripts/generate-host-icons.mjs` в `apps/host-desktop/assets` и `apps/host-desktop/build`.

Структура:

```text
apps/host-desktop/src/main.ts          Electron main: окно, трей, IPC, deep link, автозапуск
apps/host-desktop/src/host.ts          HostController: конфиг, пара, демон, статус, логи
apps/host-desktop/src/preload.ts       contextBridge API
apps/host-desktop/src/renderer/        HTML/CSS/TS интерфейса
apps/host-desktop/electron-builder.yml конфигурация установщиков всех ОС
apps/host-desktop/test/                юнит-тесты утилит
scripts/generate-host-icons.mjs        генератор PNG-иконок
.github/workflows/desktop-apps.yml     сборка и публикация установщиков
```
