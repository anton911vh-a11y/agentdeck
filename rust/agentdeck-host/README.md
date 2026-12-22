# AgentDeck Host (Rust)

Фоновый демон `agentdeck-host` на Rust — использует тот же контракт `@agentdeck/protocol` v1 и тот же файл `~/.agentdeck/config.json`, что и текущая Node.js-версия.

## Что уже реализовано
- `pair <code> --relay <url> [--name <name>]` — привязка компьютера к Relay через `POST /v1/pairing/claim` и атомарная запись `~/.agentdeck/config.json` с правами `0600`.
- `run` — исходящий WS/WSS-туннель на `/v1/tunnel` (Rustls, без OpenSSL), handshake `hello` / `hello-ok`, проверка `uiMountBase`, heartbeat `ping`/`pong`, таймаут простоя, экспоненциальный reconnect.
- Базовые команды `host.info`, `agents.list`, `workspaces.list`.
- `status` — сводка текущей конфигурации без вывода `hostToken`.

## Установка Rust и сборка
Для сборки нужны Rust и Cargo. При необходимости установите их через `rustup`.

```bash
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh
source "$HOME/.cargo/env"
```

Сборка release-бинарника (с `opt-level = "z"`, `lto = true`, `strip = true`):

```bash
cd rust/agentdeck-host
cargo build --release
ls -lh target/release/agentdeck-host
```

## Запуск
```bash
./target/release/agentdeck-host status
./target/release/agentdeck-host pair <КОД> --relay http://127.0.0.1:8787
./target/release/agentdeck-host run
```

## Сравнение с Node.js-версией
- Проверить размер бинарника: `ls -lh rust/agentdeck-host/target/release/agentdeck-host`
- Проверить RAM (RSS) на macOS/Linux: `ps -o rss,comm -p <PID>`

## Другие возможности демона

Обработчики туннеля обслуживают HTTP/WS-прокси, запуск и отмену exec-задач, мультиклиентный ACP и RoomSpace. Команда `rescan` выводит обнаруженные агенты. Настольная оболочка в соседнем каталоге `agentdeck-host-tauri` запускает демон отдельным процессом.
