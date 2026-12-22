#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs;
use std::path::PathBuf;
use std::process::Command;
use std::sync::Mutex;
use std::time::Duration;
use tauri::State;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProfileRecord {
    origin: String,
    email: String,
    display_name: String,
    #[serde(default)]
    access_token: String,
    #[serde(default)]
    user: Value,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredState {
    active_origin: String,
    #[serde(default)]
    profiles: Vec<ProfileRecord>,
}

struct ClientState {
    path: PathBuf,
    http: reqwest::Client,
    data: Mutex<StoredState>,
}

impl ClientState {
    fn open() -> Self {
        let home = std::env::var("AGENTDECK_CLIENT_HOME").unwrap_or_else(|_| {
            let base = std::env::var("HOME")
                .or_else(|_| std::env::var("USERPROFILE"))
                .unwrap_or_else(|_| ".".to_string());
            format!("{base}/.agentdeck-desktop")
        });
        let dir = PathBuf::from(home);
        let _ = fs::create_dir_all(&dir);
        let path = dir.join("tauri-state.json");
        let data = fs::read_to_string(&path)
            .ok()
            .and_then(|raw| serde_json::from_str::<StoredState>(&raw).ok())
            .unwrap_or_default();
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(20))
            .build()
            .expect("reqwest client");
        Self {
            path,
            http,
            data: Mutex::new(data),
        }
    }

    fn save(&self, data: &StoredState) {
        if let Ok(raw) = serde_json::to_string_pretty(data) {
            let tmp = self.path.with_extension("tmp");
            if fs::write(&tmp, raw).is_ok() {
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
                }
                let _ = fs::rename(&tmp, &self.path);
            }
        }
    }

    fn auth_state(&self, data: &StoredState) -> Value {
        let active = data.profiles.iter().find(|p| p.origin == data.active_origin);
        let profiles: Vec<Value> = data
            .profiles
            .iter()
            .map(|p| {
                json!({
                    "origin": p.origin,
                    "email": p.email,
                    "displayName": p.display_name,
                    "authenticated": !p.access_token.is_empty(),
                    "user": p.user,
                })
            })
            .collect();
        json!({
            "authenticated": active.map(|p| !p.access_token.is_empty()).unwrap_or(false),
            "origin": data.active_origin,
            "user": active.map(|p| p.user.clone()).unwrap_or(Value::Null),
            "profiles": profiles,
        })
    }

    fn active_auth(&self) -> Result<(String, String), String> {
        let data = self.data.lock().unwrap();
        let profile = data
            .profiles
            .iter()
            .find(|p| p.origin == data.active_origin && !p.access_token.is_empty())
            .ok_or_else(|| "Не выполнен вход в аккаунт".to_string())?;
        Ok((profile.origin.clone(), profile.access_token.clone()))
    }

    async fn api(
        &self,
        method: reqwest::Method,
        path: &str,
        body: Option<Value>,
    ) -> Result<Value, String> {
        let (origin, token) = self.active_auth()?;
        let url = format!("{}{}", origin.trim_end_matches('/'), path);
        let mut req = self.http.request(method, &url).bearer_auth(token);
        if let Some(b) = body {
            req = req.json(&b);
        }
        let resp = req.send().await.map_err(|e| e.to_string())?;
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        if status.as_u16() == 204 {
            return Ok(json!({ "ok": true }));
        }
        let parsed: Value = serde_json::from_str(&text).unwrap_or_else(|_| json!({}));
        if !status.is_success() {
            let msg = parsed
                .pointer("/error/message")
                .and_then(Value::as_str)
                .map(str::to_string)
                .unwrap_or_else(|| format!("HTTP {}", status.as_u16()));
            return Err(msg);
        }
        Ok(parsed)
    }
}

fn normalize_origin(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    let with_scheme = if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
        trimmed.to_string()
    } else {
        format!("https://{trimmed}")
    };
    let parsed = url::Url::parse(&with_scheme).map_err(|_| "Некорректный адрес сервера".to_string())?;
    let host = parsed.host_str().ok_or_else(|| "Не указан хост сервера".to_string())?;
    let mut out = format!("{}://{host}", parsed.scheme());
    if let Some(port) = parsed.port() {
        out.push_str(&format!(":{port}"));
    }
    Ok(out)
}

#[tauri::command]
fn app_info() -> Value {
    json!({
        "appVersion": env!("CARGO_PKG_VERSION"),
        "platform": format!("{}-{}", std::env::consts::OS, std::env::consts::ARCH),
        "runtime": "tauri-v2",
    })
}

#[tauri::command]
fn app_bootstrap(state: State<'_, ClientState>) -> Value {
    let data = state.data.lock().unwrap();
    json!({
        "appVersion": env!("CARGO_PKG_VERSION"),
        "platform": format!("{}-{}", std::env::consts::OS, std::env::consts::ARCH),
        "auth": state.auth_state(&data),
    })
}

#[tauri::command]
async fn server_health(state: State<'_, ClientState>, origin: String) -> Result<Value, String> {
    let norm = normalize_origin(&origin)?;
    let resp = state
        .http
        .get(format!("{norm}/v1/healthz"))
        .send()
        .await
        .map_err(|e| e.to_string())?;
    if !resp.status().is_success() {
        return Err(format!("HTTP {}", resp.status().as_u16()));
    }
    resp.json::<Value>().await.map_err(|e| e.to_string())
}

#[tauri::command]
async fn auth_login(state: State<'_, ClientState>, input: Value) -> Result<Value, String> {
    let origin = normalize_origin(input.get("origin").and_then(Value::as_str).unwrap_or(""))?;
    let register = input.get("register").and_then(Value::as_bool).unwrap_or(false);
    let path = if register { "/v1/auth/register" } else { "/v1/auth/login" };
    let resp = state
        .http
        .post(format!("{origin}{path}"))
        .json(&input)
        .send()
        .await
        .map_err(|e| e.to_string())?;
    let status = resp.status();
    let parsed: Value = resp.json().await.map_err(|e| e.to_string())?;
    if !status.is_success() {
        let msg = parsed
            .pointer("/error/message")
            .and_then(Value::as_str)
            .unwrap_or("Ошибка авторизации");
        return Err(msg.to_string());
    }
    let user = parsed.get("user").cloned().unwrap_or(Value::Null);
    let token = parsed.get("accessToken").and_then(Value::as_str).unwrap_or("").to_string();
    let email = user.get("email").and_then(Value::as_str).unwrap_or("").to_string();
    let display_name = user.get("displayName").and_then(Value::as_str).unwrap_or(&email).to_string();

    let mut data = state.data.lock().unwrap();
    data.active_origin = origin.clone();
    data.profiles.retain(|p| p.origin != origin);
    data.profiles.push(ProfileRecord {
        origin,
        email,
        display_name,
        access_token: token,
        user,
    });
    state.save(&data);
    Ok(state.auth_state(&data))
}

#[tauri::command]
fn auth_logout(state: State<'_, ClientState>) -> Value {
    let mut data = state.data.lock().unwrap();
    let active = data.active_origin.clone();
    if let Some(p) = data.profiles.iter_mut().find(|p| p.origin == active) {
        p.access_token.clear();
    }
    state.save(&data);
    state.auth_state(&data)
}

#[tauri::command]
fn profiles_switch(state: State<'_, ClientState>, origin: String) -> Value {
    let mut data = state.data.lock().unwrap();
    data.active_origin = origin;
    state.save(&data);
    state.auth_state(&data)
}

#[tauri::command]
fn profiles_remove(state: State<'_, ClientState>, origin: String) -> Value {
    let mut data = state.data.lock().unwrap();
    data.profiles.retain(|p| p.origin != origin);
    if data.active_origin == origin {
        data.active_origin = data.profiles.first().map(|p| p.origin.clone()).unwrap_or_default();
    }
    state.save(&data);
    state.auth_state(&data)
}

#[tauri::command]
async fn hosts_list(state: State<'_, ClientState>) -> Result<Value, String> {
    let v = state.api(reqwest::Method::GET, "/v1/hosts", None).await?;
    Ok(v.get("hosts").cloned().unwrap_or_else(|| json!([])))
}

#[tauri::command]
async fn admin_users(state: State<'_, ClientState>) -> Result<Value, String> {
    let v = state.api(reqwest::Method::GET, "/v1/admin/users", None).await?;
    Ok(v.get("users").cloned().unwrap_or_else(|| json!([])))
}

#[tauri::command]
async fn hosts_pairing_code(state: State<'_, ClientState>) -> Result<Value, String> {
    state.api(reqwest::Method::POST, "/v1/pairing/codes", Some(json!({}))).await
}

#[tauri::command]
async fn hosts_rename(state: State<'_, ClientState>, host_id: String, name: String) -> Result<(), String> {
    state.api(reqwest::Method::PATCH, &format!("/v1/hosts/{host_id}"), Some(json!({ "name": name }))).await?;
    Ok(())
}

#[tauri::command]
async fn hosts_delete(state: State<'_, ClientState>, host_id: String) -> Result<(), String> {
    state.api(reqwest::Method::DELETE, &format!("/v1/hosts/{host_id}"), None).await?;
    Ok(())
}

#[tauri::command]
async fn hosts_rescan(state: State<'_, ClientState>, host_id: String) -> Result<Value, String> {
    let v = state.api(reqwest::Method::POST, &format!("/v1/hosts/{host_id}/agents/rescan"), Some(json!({}))).await?;
    Ok(v.get("agents").cloned().unwrap_or_else(|| json!([])))
}

#[tauri::command]
async fn hosts_workspaces(state: State<'_, ClientState>, host_id: String) -> Result<Value, String> {
    let v = state.api(reqwest::Method::GET, &format!("/v1/hosts/{host_id}/workspaces"), None).await?;
    Ok(v.get("allowedWorkspaces").cloned().unwrap_or_else(|| json!([])))
}

#[tauri::command]
async fn hosts_logs(state: State<'_, ClientState>, host_id: String, lines: Option<u32>) -> Result<Value, String> {
    let n = lines.unwrap_or(200);
    state.api(reqwest::Method::GET, &format!("/v1/hosts/{host_id}/logs?lines={n}"), None).await
}

#[tauri::command]
async fn rooms_list(state: State<'_, ClientState>) -> Result<Value, String> {
    let v = state.api(reqwest::Method::GET, "/v1/rooms", None).await?;
    Ok(v.get("rooms").cloned().unwrap_or_else(|| json!([])))
}

#[tauri::command]
async fn rooms_invitations(state: State<'_, ClientState>) -> Result<Value, String> {
    let v = state.api(reqwest::Method::GET, "/v1/rooms/invitations", None).await?;
    Ok(v.get("invitations").cloned().unwrap_or_else(|| json!([])))
}

#[tauri::command]
async fn rooms_create(state: State<'_, ClientState>, room: Value) -> Result<Value, String> {
    let v = state.api(reqwest::Method::POST, "/v1/rooms", Some(room)).await?;
    Ok(v.get("room").cloned().unwrap_or(v))
}

#[tauri::command]
async fn rooms_get(state: State<'_, ClientState>, room_id: String) -> Result<Value, String> {
    let v = state.api(reqwest::Method::GET, &format!("/v1/rooms/{room_id}"), None).await?;
    Ok(v.get("room").cloned().unwrap_or(v))
}

#[tauri::command]
async fn rooms_invite(state: State<'_, ClientState>, room_id: String, user_id: String) -> Result<(), String> {
    state.api(reqwest::Method::POST, &format!("/v1/rooms/{room_id}/members"), Some(json!({ "userId": user_id }))).await?;
    Ok(())
}

#[tauri::command]
async fn rooms_join(state: State<'_, ClientState>, room_id: String) -> Result<Value, String> {
    let v = state.api(reqwest::Method::POST, &format!("/v1/rooms/{room_id}/join"), Some(json!({}))).await?;
    Ok(v.get("room").cloned().unwrap_or(v))
}

#[tauri::command]
async fn rooms_messages_list(state: State<'_, ClientState>, room_id: String, limit: Option<u32>) -> Result<Value, String> {
    let n = limit.unwrap_or(100);
    let v = state.api(reqwest::Method::GET, &format!("/v1/rooms/{room_id}/messages?limit={n}"), None).await?;
    Ok(v.get("messages").cloned().unwrap_or_else(|| json!([])))
}

#[tauri::command]
async fn rooms_messages_post(state: State<'_, ClientState>, room_id: String, input: Value) -> Result<Value, String> {
    state.api(reqwest::Method::POST, &format!("/v1/rooms/{room_id}/messages"), Some(input)).await
}

#[tauri::command]
async fn rooms_events_list(state: State<'_, ClientState>, room_id: String, limit: Option<u32>) -> Result<Value, String> {
    let n = limit.unwrap_or(100);
    let v = state.api(reqwest::Method::GET, &format!("/v1/rooms/{room_id}/events?limit={n}"), None).await?;
    Ok(v.get("events").cloned().unwrap_or_else(|| json!([])))
}

#[tauri::command]
fn app_open_external(url: String) -> Result<(), String> {
    if !url.starts_with("https://") && !url.starts_with("http://") {
        return Err("Unsupported URL scheme".to_string());
    }
    #[cfg(target_os = "macos")]
    let _ = Command::new("open").arg(&url).spawn();
    #[cfg(target_os = "linux")]
    let _ = Command::new("xdg-open").arg(&url).spawn();
    #[cfg(target_os = "windows")]
    let _ = Command::new("cmd").args(["/C", "start", "", &url]).spawn();
    Ok(())
}

fn main() {
    tauri::Builder::default()
        .manage(ClientState::open())
        .invoke_handler(tauri::generate_handler![
            app_info,
            app_bootstrap,
            server_health,
            auth_login,
            auth_logout,
            profiles_switch,
            profiles_remove,
            hosts_list,
            admin_users,
            hosts_pairing_code,
            hosts_rename,
            hosts_delete,
            hosts_rescan,
            hosts_workspaces,
            hosts_logs,
            rooms_list,
            rooms_invitations,
            rooms_create,
            rooms_get,
            rooms_invite,
            rooms_join,
            rooms_messages_list,
            rooms_messages_post,
            rooms_events_list,
            app_open_external,
        ])
        .run(tauri::generate_context!())
        .expect("error while running AgentDeck Desktop (Tauri)");
}
