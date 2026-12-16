# AgentDeck Host Agent

Демон запускается на компьютере с агентами и открывает исходящий туннель к Relay. Для публичного Relay укажите HTTPS. Для локального теста можно явно указать HTTP. На хосте входящий порт AgentDeck не нужен.

## Быстрый старт

Из корня репозитория после установки зависимостей workspace:

```sh
npm run build -w @agentdeck/host-agent
./apps/host-agent/bin/agentdeck-host.mjs pair 7K4M-9Q2P --relay https://relay.example.com --name "Рабочий Mac"
./apps/host-agent/bin/agentdeck-host.mjs run
```

Возьмите одноразовый код в приложении. Команда `pair` печатает ID хоста. В другом терминале команда `status` покажет параметры пары, состояние туннеля и список агентов. Для остановки демона на переднем плане нажмите Ctrl+C. При кратком разрыве связи демон переподключается и сохраняет запущенные ACP-процессы и задачи.

`unpair` удаляет локальную пару, после чего запущенный демон завершает работу. Чтобы отозвать токен на Relay, удалите хост в приложении.

## Автозапуск

```sh
./apps/host-agent/bin/agentdeck-host.mjs install-service --start
./apps/host-agent/bin/agentdeck-host.mjs uninstall-service
```

На macOS используется пользовательский LaunchAgent `~/Library/LaunchAgents/com.agentdeck.host.plist`. В Linux используется `~/.config/systemd/user/agentdeck-host.service`. На Windows регистрируется фоновая задача `AgentDeckHost` в Планировщике заданий (при входе в систему, без консольного окна и без прав администратора). Без `--start` установка готовит запуск при следующем входе. Устанавливайте службу из постоянного каталога репозитория. Служба использует текущие `PATH`, `AGENTDECK_HOME` и `DSH_HOME`, если они заданы.

## Windows (быстрая установка)

```powershell
powershell -ExecutionPolicy Bypass -File scripts\install-windows.ps1 -Code 7K4M-9Q2P -Relay https://relay.example.com:8444
```

Скрипт проверит Node.js ≥ 22, установит зависимости, соберёт `host-agent`, привяжет компьютер и запустит фоновую службу.

## Агенты и данные

- DeepSeek Harness обнаруживается по CLI внутри приложения macOS, в каталогах Windows (`%LOCALAPPDATA%\Programs\DeepSeek Harness`, `%ProgramFiles%\DeepSeek Harness`, прямой Electron-раннер) или по `dsh` в `PATH`. Поддерживаются ACP, модели из профиля Desktop и полный Web UI. Web UI запускается при запросе на свободном локальном порту.
- Antigravity обнаруживается в `~/.gemini/bin/agy` (на Windows также `%LOCALAPPDATA%\Programs\Antigravity`) или в `PATH`. ACP доступен через `agy acp`. Для Web UI требуется уже работающий локальный hub Antigravity. Доступность официального remote control определяется по справке CLI.
- Codex и Claude Code поддерживают полноценный чат с историей и продолжением (`codex app-server`, `~/.claude/projects` + `claude -p --resume`), а также задачи (exec).
- OpenCode обнаруживается в `~/Library/Application Support/ai.opencode.desktop/cli/*/opencode-cli` (macOS), `~/.opencode/bin`, `~/.local/bin` или `PATH`; `opencode acp` даёт полную историю, продолжение, выбор модели/effort/mode, ветки и копии чатов.
- MultiTool (GigaTool Desktop) использует встроенный движок OpenCode: host запускает его sidecar в headless-режиме (`ELECTRON_RUN_AS_NODE`), читает список сессий из `~/.local/share/gigatool/opencode.db`, а для запросов берёт GigaTool install token из локального хранилища (Keychain на macOS) и передаёт его только дочернему процессу. Поддерживаются история, новые сообщения, ветки, копии и выбор модели.
- Gemini обнаруживается в `PATH` и запускается как exec-задача. Свой агент можно добавить через API Relay или поле `agents` локального конфига.
- `allowedWorkspaces` задаёт разрешённые корни для рабочих каталогов. По умолчанию это домашний каталог, его `Documents`, `Desktop` и `Projects`, а также каталог, из которого выполнена привязка. После ручной правки конфига перезапустите демон.

Данные хранятся в `~/.agentdeck` или в каталоге из `AGENTDECK_HOME`. Конфиг `config.json` содержит токен и сохраняется с правами `0600`. Логи находятся в `logs/host.log`, транскрипты в `transcripts/`, последние 50 exec-задач в `tasks.json`.

```sh
cd apps/host-agent
npx vitest run
npx tsc -p tsconfig.json
```
