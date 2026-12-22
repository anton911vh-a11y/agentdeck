# AgentDeck Host (Tauri v2)

Лёгкая нативная оболочка для **AgentDeck Host** на **Tauri v2** поверх Rust-ядра `rust/agentdeck-host` (переиспользует готовый UI из `apps/host-desktop/dist/renderer`).

## Преимущество над Electron
- **Electron (`AgentDeck-Host`):** ~117–124 МБ установщик, ~150+ МБ RAM.
- **Tauri v2 (`agentdeck-host-tauri`):** ~8–15 МБ установщик, системный WebView, минимальное потребление RAM.

## Сборка
```bash
# 1. Собрать фронтенд (если ещё не собран)
npm run build -w @agentdeck/host-desktop

# 2. Собрать Tauri release-бинарник
cd rust/agentdeck-host-tauri
cargo build --release
```

## Что уже подключено
- Системный трей (`Открыть AgentDeck Host`, `Выйти`) и сворачивание в трей при закрытии окна.
- Tauri-команды: `state_get`, `host_rename`, `workspace_remove`, `host_unpair`, `settings_update`, `logs_open_folder`, `app_quit`.
- Общий конфиг `~/.agentdeck/config.json` (атомарная запись с правами `0600`).

## Следующие шаги
- Подключить запуск встроенного `agentdeck-host` (из `rust/agentdeck-host`) как дочернего процесса/задачи с живым статусом туннеля.
- Добавить JS-адаптер в `apps/host-desktop/src/renderer/` (`window.__TAURI__.core.invoke` вместо Electron IPC) для бесшовной работы одного UI и в Electron, и в Tauri.
