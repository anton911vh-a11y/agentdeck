# AgentDeck Desktop (Tauri v2)

Лёгкая нативная оболочка для клиентского приложения **AgentDeck Desktop** на **Tauri v2**, переиспользующая существующий фронтенд `apps/client-desktop/dist/renderer`.

## Сборка
```bash
npm run build -w @agentdeck/client-desktop
cd rust/agentdeck-client-tauri
cargo build --release
```
