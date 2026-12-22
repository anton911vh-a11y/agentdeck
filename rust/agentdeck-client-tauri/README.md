# AgentDeck Desktop (Tauri v2)

Лёгкая нативная оболочка для клиентского приложения **AgentDeck Desktop** на **Tauri v2**, переиспользующая существующий фронтенд `apps/client-desktop/dist/renderer`.

## Сборка
```bash
npm run build -w @agentdeck/client-desktop
cd rust/agentdeck-client-tauri
cargo build --release
```

## Профили

Каждый аккаунт определяется парой «адрес сервера, email». Метаданные сохраняются в `tauri-state.json`, а токены — в macOS Keychain, Windows Credential Manager или Linux Secret Service. При первом запуске клиент переносит ранее сохранённый токен в системное хранилище. Старому профилю нужен повторный вход для получения refresh-токена. При ответе HTTP 401 клиент обновляет токены через Node.js Relay и повторяет запрос один раз.
