# AgentDeck Relay (Rust)

Лёгкий self-hosted Relay-сервер на **Rust (`axum` + `tokio` + WebSocket)**.

## Что реализовано
- `GET /v1/healthz`
- `POST /v1/auth/register` (первый аккаунт автоматически получает роль `admin`), `POST /v1/auth/login`, `GET /v1/me`
- `GET /v1/admin/users` (список пользователей сервера с количеством хостов, только для `admin`)
- `POST /v1/pairing/codes`, `POST /v1/pairing/claim` (одноразовые коды, хранение только SHA-256)
- `GET /v1/hosts` (изолировано по `ownerId`)
- `GET /v1/tunnel` (WebSocket туннель с `hello` → `hello-ok` и `ping`/`pong`)
- Атомарный JSON-store (`relay-state.json` с правами `0600`)

Relay также передаёт хосту команды сканирования агентов, чтения рабочих папок и журналов. Для комнат доступны создание, приглашение, вступление и чтение задач, сообщений, знаний и событий. Для ротации refresh-токенов клиента используйте Node.js Relay, где реализован `POST /v1/auth/refresh`.

## Сборка и запуск
```bash
cd rust/agentdeck-relay
cargo test
cargo build --release
./target/release/agentdeck-relay --host 127.0.0.1 --port 8787 --data-dir ./data
```
