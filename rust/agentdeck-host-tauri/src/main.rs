#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

#[path = "../../desktop_url.rs"]
mod desktop_url;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs;
use std::collections::VecDeque;
use std::io::{BufRead, BufReader};
use std::sync::Arc;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use tauri::{
    menu::{Menu, MenuItem},
    tray::TrayIconBuilder,
    AppHandle, Emitter, Manager, State,
};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DesktopPrefs {
    auto_start: bool,
    minimize_to_tray: bool,
    start_minimized: bool,
}

impl Default for DesktopPrefs {
    fn default() -> Self {
        Self {
            auto_start: false,
            minimize_to_tray: true,
            start_minimized: false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ActionResult {
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

struct AppState {
    changes: Mutex<()>,
    monitor: Mutex<Arc<Mutex<Monitor>>>,
    home: PathBuf,
    prefs: Mutex<DesktopPrefs>,
    busy: Mutex<Option<String>>,
    last_error: Mutex<Option<String>>,
    daemon: Mutex<Option<Child>>,
}

fn find_daemon_binary() -> Option<PathBuf> {
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let sibling = dir.join(if cfg!(windows) { "agentdeck-host.exe" } else { "agentdeck-host" });
            if sibling.is_file() {
                return Some(sibling);
            }
            // Dev layout: rust/agentdeck-host-tauri/target/release/ -> rust/agentdeck-host/target/release/
            let dev = dir.join("../../../agentdeck-host/target/release/agentdeck-host");
            if dev.is_file() {
                return Some(dev);
            }
        }
    }
    None
}

#[derive(Default)]
struct Monitor {
    online: bool,
    logs: VecDeque<String>,
}

impl Monitor {
    fn record(&mut self, line: String) {
        if line.starts_with("Relay tunnel online (hostId=") {
            self.online = true;
        } else if line.starts_with("Tunnel disconnected:") || line.starts_with("Reconnecting in ") {
            self.online = false;
        }
        if self.logs.len() == 200 { self.logs.pop_front(); }
        self.logs.push_back(line);
    }
}

fn ensure_daemon(state: &AppState) {
    let mut guard = state.daemon.lock().unwrap();
    if let Some(child) = guard.as_mut() {
        if let Ok(None) = child.try_wait() {
            return;
        }
    }
    *guard = None;
    if !state.home.join("config.json").exists() {
        return;
    }
    if let Some(bin) = find_daemon_binary() {
        if let Ok(mut child) = Command::new(bin)
            .arg("run")
            .env("AGENTDECK_HOME", &state.home)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
        {
            let monitor = Arc::new(Mutex::new(Monitor::default()));
            *state.monitor.lock().unwrap() = monitor.clone();
            if let Some(stderr) = child.stderr.take() {
                std::thread::spawn(move || {
                    for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                        monitor.lock().unwrap().record(line);
                    }
                });
            }
            *guard = Some(child);
        }
    }
}

fn stop_daemon(state: &AppState) -> Result<bool, String> {
    let mut guard = state.daemon.lock().unwrap();
    let Some(child) = guard.as_mut() else { return Ok(false); };
    let running = child.try_wait().map_err(|e| e.to_string())?.is_none();
    if running {
        child.kill().map_err(|e| e.to_string())?;
        child.wait().map_err(|e| e.to_string())?;
    }
    *guard = None;
    Ok(running)
}

fn agentdeck_home() -> PathBuf {
    if let Ok(custom) = std::env::var("AGENTDECK_HOME") {
        if !custom.trim().is_empty() {
            return PathBuf::from(custom);
        }
    }
    let home = std::env::var("HOME")
        .or_else(|_| std::env::var("USERPROFILE"))
        .unwrap_or_else(|_| ".".to_string());
    PathBuf::from(home).join(".agentdeck")
}

fn read_config(home: &PathBuf) -> Option<Value> {
    let raw = fs::read_to_string(home.join("config.json")).ok()?;
    serde_json::from_str(&raw).ok()
}

fn write_config(home: &PathBuf, value: &Value) -> Result<(), String> {
    fs::create_dir_all(home).map_err(|e| e.to_string())?;
    let path = home.join("config.json");
    let tmp = home.join(format!("config.json.{}.tmp", std::process::id()));
    let data = serde_json::to_string_pretty(value).map_err(|e| e.to_string())?;
    fs::write(&tmp, data).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
    }
    fs::rename(&tmp, &path).map_err(|e| e.to_string())?;
    Ok(())
}

fn build_state_json(state: &AppState) -> Value {
    let cfg = read_config(&state.home);
    let paired = cfg.is_some();
    let config_view = cfg.as_ref().map(|c| {
        json!({
            "relayUrl": c.get("relayUrl").and_then(Value::as_str).unwrap_or(""),
            "hostId": c.get("hostId").and_then(Value::as_str).unwrap_or(""),
            "hostName": c.get("hostName").and_then(Value::as_str).unwrap_or(""),
            "version": c.get("version").and_then(Value::as_str).unwrap_or(env!("CARGO_PKG_VERSION")),
            "allowedWorkspaces": c.get("allowedWorkspaces").cloned().unwrap_or_else(|| json!([])),
            "pairedAt": c.get("pairedAt").and_then(Value::as_str).unwrap_or(""),
        })
    });
    let agents = cfg
        .as_ref()
        .and_then(|c| c.get("agents"))
        .cloned()
        .unwrap_or_else(|| json!([]));
    let prefs = state.prefs.lock().unwrap().clone();
    let busy = state.busy.lock().unwrap().clone();
    let last_error = state.last_error.lock().unwrap().clone();

    let daemon_running = state
        .daemon
        .lock()
        .unwrap()
        .as_mut()
        .map(|c| matches!(c.try_wait(), Ok(None)))
        .unwrap_or(false);

    let monitor = state.monitor.lock().unwrap();
    let monitor = monitor.lock().unwrap();
    json!({
        "paired": paired,
        "appVersion": env!("CARGO_PKG_VERSION"),
        "platform": format!("{}-{}", std::env::consts::OS, std::env::consts::ARCH),
        "home": state.home.to_string_lossy(),
        "config": config_view,
        "daemon": {
            "running": daemon_running,
            "owned": daemon_running,
            "tunnel": if daemon_running && monitor.online { "online" } else if daemon_running { "connecting" } else if paired { "offline" } else { "stopped" }
        },
        "agents": agents,
        "logs": monitor.logs,
        "prefs": prefs,
        "busy": busy,
        "lastError": last_error,
    })
}

fn emit_state(app: &AppHandle, state: &AppState) {
    let _ = app.emit("state", build_state_json(state));
}

#[tauri::command]
fn state_get(state: State<'_, AppState>) -> Value {
    build_state_json(&state)
}

fn edit_config(state: &AppState, edit: impl FnOnce(&mut Value)) -> Result<(), String> {
    let restart = stop_daemon(state)?;
    let result = (|| {
        let mut cfg = read_config(&state.home).ok_or("Компьютер не привязан")?;
        edit(&mut cfg);
        write_config(&state.home, &cfg)
    })();
    if restart { ensure_daemon(state); }
    result
}

#[tauri::command]
fn host_rename(app: AppHandle, state: State<'_, AppState>, name: String) -> ActionResult {
    let clean = name.trim();
    if clean.is_empty() {
        return ActionResult { ok: false, message: None, error: Some("Укажите имя компьютера".into()) };
    }
    let _change = state.changes.lock().unwrap();
    let result = edit_config(&state, |cfg| cfg["hostName"] = Value::String(clean.to_string()));
    if let Err(err) = result { return ActionResult { ok: false, message: None, error: Some(err) }; }
    emit_state(&app, &state);
    ActionResult { ok: true, message: Some("Имя сохранено".into()), error: None }
}

#[tauri::command]
fn workspace_remove(app: AppHandle, state: State<'_, AppState>, path: String) -> ActionResult {
    let _change = state.changes.lock().unwrap();
    let result = edit_config(&state, |cfg| {
        if let Some(arr) = cfg.get_mut("allowedWorkspaces").and_then(Value::as_array_mut) {
            arr.retain(|v| v.as_str() != Some(path.as_str()));
        }
    });
    if let Err(err) = result { return ActionResult { ok: false, message: None, error: Some(err) }; }
    emit_state(&app, &state);
    ActionResult { ok: true, message: Some("Папка удалена".into()), error: None }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PairInput {
    relay_url: String,
    code: String,
    #[serde(default)]
    host_name: Option<String>,
}

#[tauri::command]
fn host_pair(app: AppHandle, state: State<'_, AppState>, input: PairInput) -> ActionResult {
    let _change = state.changes.lock().unwrap();
    let Some(bin) = find_daemon_binary() else {
        return ActionResult { ok: false, message: None, error: Some("Не найден бинарник agentdeck-host".into()) };
    };
    if let Err(err) = stop_daemon(&state) {
        return ActionResult { ok: false, message: None, error: Some(err) };
    }
    let mut cmd = Command::new(bin);
    cmd.args(["pair", input.code.trim(), "--relay", input.relay_url.trim()]);
    if let Some(name) = input.host_name.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        cmd.args(["--name", name]);
    }
    match cmd.output() {
        Ok(out) if out.status.success() => {
            ensure_daemon(&state);
            emit_state(&app, &state);
            ActionResult { ok: true, message: Some("Компьютер привязан".into()), error: None }
        }
        Ok(out) => {
            let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
            ActionResult { ok: false, message: None, error: Some(if err.is_empty() { "Ошибка привязки".into() } else { err }) }
        }
        Err(err) => ActionResult { ok: false, message: None, error: Some(err.to_string()) },
    }
}

#[tauri::command]
fn host_rescan(app: AppHandle, state: State<'_, AppState>) -> ActionResult {
    let _change = state.changes.lock().unwrap();
    let Some(bin) = find_daemon_binary() else {
        return ActionResult { ok: false, message: None, error: Some("Не найден бинарник agentdeck-host".into()) };
    };
    if let Err(err) = stop_daemon(&state) {
        return ActionResult { ok: false, message: None, error: Some(err) };
    }
    let scan = Command::new(bin).arg("rescan").output();
    ensure_daemon(&state);
    match scan {
        Ok(out) if out.status.success() => (),
        Ok(out) => return ActionResult { ok: false, message: None, error: Some(String::from_utf8_lossy(&out.stderr).into_owned()) },
        Err(e) => return ActionResult { ok: false, message: None, error: Some(e.to_string()) },
    }
    emit_state(&app, &state);
    ActionResult { ok: true, message: Some("Сканирование завершено".into()), error: None }
}

#[tauri::command]
fn app_open_external(url: String) -> ActionResult {
    let result = desktop_url::open(&url);
    ActionResult { ok: result.is_ok(), message: None, error: result.err() }
}

#[tauri::command]
fn host_unpair(app: AppHandle, state: State<'_, AppState>) -> ActionResult {
    let _change = state.changes.lock().unwrap();
    if let Err(err) = stop_daemon(&state) {
        return ActionResult { ok: false, message: None, error: Some(err) };
    }
    let _ = fs::remove_file(state.home.join("config.json"));
    emit_state(&app, &state);
    ActionResult { ok: true, message: Some("Компьютер отвязан".into()), error: None }
}

#[tauri::command]
fn settings_update(app: AppHandle, state: State<'_, AppState>, settings: DesktopPrefs) -> ActionResult {
    *state.prefs.lock().unwrap() = settings;
    emit_state(&app, &state);
    ActionResult { ok: true, message: Some("Настройки обновлены".into()), error: None }
}

#[tauri::command]
fn logs_open_folder(state: State<'_, AppState>) -> ActionResult {
    let _ = fs::create_dir_all(&state.home);
    #[cfg(target_os = "macos")]
    let _ = Command::new("open").arg(&state.home).spawn();
    #[cfg(target_os = "linux")]
    let _ = Command::new("xdg-open").arg(&state.home).spawn();
    #[cfg(target_os = "windows")]
    let _ = Command::new("explorer").arg(&state.home).spawn();
    ActionResult { ok: true, message: None, error: None }
}

#[tauri::command]
fn app_quit(app: AppHandle, state: State<'_, AppState>) {
    let _change = state.changes.lock().unwrap();
    let _ = stop_daemon(&state);
    app.exit(0);
}

fn show_main(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.show();
        let _ = win.set_focus();
    }
}

fn main() {
    let app_state = AppState {
        changes: Mutex::default(),
        monitor: Mutex::default(),
        home: agentdeck_home(),
        prefs: Mutex::new(DesktopPrefs::default()),
        busy: Mutex::new(None),
        last_error: Mutex::new(None),
        daemon: Mutex::new(None),
    };

    tauri::Builder::default()
        .manage(app_state)
        .invoke_handler(tauri::generate_handler![
            state_get,
            host_pair,
            host_rescan,
            host_rename,
            workspace_remove,
            host_unpair,
            settings_update,
            logs_open_folder,
            app_open_external,
            app_quit,
        ])
        .setup(|app| {
            let state = app.state::<AppState>();
            ensure_daemon(&state);
            let handle = app.handle().clone();
            std::thread::spawn(move || {
                let mut previous = Value::Null;
                loop {
                    std::thread::sleep(std::time::Duration::from_secs(2));
                    let current = build_state_json(&handle.state::<AppState>());
                    if current != previous {
                        let _ = handle.emit("state", &current);
                        previous = current;
                    }
                }
            });
            let open_item = MenuItem::with_id(app, "open", "Открыть AgentDeck Host", true, None::<&str>)?;
            let quit_item = MenuItem::with_id(app, "quit", "Выйти", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&open_item, &quit_item])?;

            let mut builder = TrayIconBuilder::new()
                .menu(&menu)
                .tooltip("AgentDeck Host")
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "open" => show_main(app),
                    "quit" => {
                        let state = app.state::<AppState>();
                        let _change = state.changes.lock().unwrap();
                        let _ = stop_daemon(&state);
                        app.exit(0);
                    }
                    _ => {}
                });
            if let Some(icon) = app.default_window_icon().cloned() {
                builder = builder.icon(icon);
            }
            let _ = builder.build(app)?;
            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                let state = window.state::<AppState>();
                if state.prefs.lock().unwrap().minimize_to_tray {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running AgentDeck Host (Tauri)");
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(unix)]
    #[test]
    fn config_edit_waits_for_the_owned_child() {
        let home = tempfile::tempdir().unwrap();
        write_config(&home.path().to_owned(), &json!({"hostName":"old","extra":42})).unwrap();
        let child = Command::new("sleep").arg("30").spawn().unwrap();
        let state = AppState {
            home: home.path().to_owned(), prefs: Mutex::default(), busy: Mutex::default(),
            changes: Mutex::default(), last_error: Mutex::default(), monitor: Mutex::default(),
            daemon: Mutex::new(Some(child)),
        };
        edit_config(&state, |cfg| {
            assert!(state.daemon.lock().unwrap().is_none());
            cfg["hostName"] = json!("new");
        }).unwrap();
        stop_daemon(&state).unwrap();
        assert_eq!(read_config(&state.home).unwrap(), json!({"hostName":"new","extra":42}));
    }

    #[test]
    fn tunnel_follows_handshake_and_reconnect() {
        let mut monitor = Monitor::default();
        assert!(!monitor.online);
        monitor.record("Relay tunnel online (hostId=test)".into());
        assert!(monitor.online);
        monitor.record("Reconnecting in 1s...".into());
        assert!(!monitor.online);
        for i in 0..210 { monitor.record(i.to_string()); }
        assert_eq!(monitor.logs.len(), 200);
        assert_eq!(monitor.logs.front().unwrap(), "10");
    }
}
