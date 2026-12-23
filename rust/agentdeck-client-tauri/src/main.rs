#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

#[path = "../../desktop_url.rs"]
mod desktop_url;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs;
use std::path::PathBuf;

use std::sync::Mutex;
use std::time::Duration;
use tauri::State;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProfileRecord {
    origin: String,
    email: String,
    display_name: String,
    #[serde(default, skip_serializing)]
    access_token: String,
    #[serde(skip)]
    refresh_token: String,
    #[serde(default)]
    user: Value,
}

impl ProfileRecord {
    fn id(&self) -> String {
        format!("{}#{}", self.origin, self.email.to_lowercase())
    }

    fn entry(&self) -> Result<keyring::Entry, String> {
        keyring::Entry::new("com.agentdeck.client", &self.id()).map_err(|e| e.to_string())
    }

    fn persist_tokens(&self) -> Result<(), String> {
        let pair = json!([self.access_token, self.refresh_token]);
        self.entry()?.set_password(&pair.to_string()).map_err(|e| e.to_string())
    }

    fn forget_tokens(&self) -> Result<(), String> {
        match self.entry()?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(e.to_string()),
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredState {
    active_origin: String,
    #[serde(default)]
    active_id: String,
    #[serde(default)]
    profiles: Vec<ProfileRecord>,
}

impl StoredState {
    fn profile_index(&self, selector: &str) -> Result<usize, String> {
        if let Some(i) = self.profiles.iter().position(|p| p.id() == selector) {
            return Ok(i);
        }
        // Older renderers selected by origin, which is sufficient for a single account.
        let mut matches = self.profiles.iter().enumerate().filter(|(_, p)| p.origin == selector);
        let (i, _) = matches.next().ok_or("Неизвестный профиль")?;
        if matches.next().is_some() { return Err("Укажите аккаунт сервера".into()); }
        Ok(i)
    }
}

struct ClientState {
    refresh: tokio::sync::Mutex<()>,
    path: PathBuf,
    http: reqwest::Client,
    data: Mutex<StoredState>,
}

impl ClientState {
    fn open() -> Result<Self, String> {
        let home = std::env::var("AGENTDECK_CLIENT_HOME").unwrap_or_else(|_| {
            let base = std::env::var("HOME")
                .or_else(|_| std::env::var("USERPROFILE"))
                .unwrap_or_else(|_| ".".to_string());
            format!("{base}/.agentdeck-desktop")
        });
        let dir = PathBuf::from(home);
        fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let path = dir.join("tauri-state.json");
        let mut data: StoredState = match fs::read_to_string(&path) {
            Ok(raw) => serde_json::from_str(&raw).map_err(|e| e.to_string())?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => StoredState::default(),
            Err(e) => return Err(e.to_string()),
        };
        let mut migrate = false;
        for profile in &mut data.profiles {
            if !profile.access_token.is_empty() {
                profile.persist_tokens()?;
                migrate = true;
            } else {
                match profile.entry()?.get_password() {
                    Ok(raw) => {
                        (profile.access_token, profile.refresh_token) =
                            serde_json::from_str(&raw).map_err(|e| e.to_string())?;
                    }
                    Err(keyring::Error::NoEntry) => (),
                    Err(e) => return Err(e.to_string()),
                }
            }
            if data.active_id.is_empty() && profile.origin == data.active_origin {
                data.active_id = profile.id();
            }
        }
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(20))
            .build()
            .expect("reqwest client");
        let state = Self {
            refresh: tokio::sync::Mutex::new(()),
            path, http, data: Mutex::new(data),
        };
        if migrate { state.save(&state.data.lock().unwrap())?; }
        Ok(state)
    }

    fn save(&self, data: &StoredState) -> Result<(), String> {
        let mut tmp = tempfile::NamedTempFile::new_in(self.path.parent().unwrap()).map_err(|e| e.to_string())?;
        serde_json::to_writer_pretty(tmp.as_file_mut(), data).map_err(|e| e.to_string())?;
        tmp.persist(&self.path).map_err(|e| e.to_string())?;
        Ok(())
    }

    fn auth_state(&self, data: &StoredState) -> Value {
        let active = data.profiles.iter().find(|p| p.id() == data.active_id);
        let profiles: Vec<Value> = data
            .profiles
            .iter()
            .map(|p| {
                json!({
                    "origin": p.origin,
                    "id": p.id(),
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
            "activeId": data.active_id,
            "user": active.map(|p| p.user.clone()).unwrap_or(Value::Null),
            "profiles": profiles,
        })
    }

    fn active_auth(&self) -> Result<ProfileRecord, String> {
        let data = self.data.lock().unwrap();
        let profile = data
            .profiles
            .iter()
            .find(|p| p.id() == data.active_id && !p.access_token.is_empty())
            .ok_or_else(|| "Не выполнен вход в аккаунт".to_string())?;
        Ok(profile.clone())
    }

    async fn api(
        &self,
        method: reqwest::Method,
        path: &str,
        body: Option<Value>,
    ) -> Result<Value, String> {
        let profile = self.active_auth()?;
        let url = format!("{}{path}", profile.origin);
        let send = |token: &str| {
            let mut req = self.http.request(method.clone(), &url).bearer_auth(token);
            if let Some(b) = &body { req = req.json(b); }
            req.send()
        };
        let mut resp = send(&profile.access_token).await.map_err(|e| e.to_string())?;
        if resp.status() == reqwest::StatusCode::UNAUTHORIZED && !profile.refresh_token.is_empty() {
            let _guard = self.refresh.lock().await;
            let current = self.active_auth()?;
            if current.id() != profile.id() { return Err("Аккаунт изменился".into()); }
            let token = if current.access_token == profile.access_token {
                let fresh = self.http.post(format!("{}/v1/auth/refresh", profile.origin))
                    .json(&json!({"refreshToken": current.refresh_token})).send().await
                    .and_then(|r| r.error_for_status()).map_err(|e| e.to_string())?
                    .json::<Tokens>().await.map_err(|e| e.to_string())?;
                let mut data = self.data.lock().unwrap();
                let p = data.profiles.iter_mut().find(|p| p.id() == profile.id() && p.refresh_token == current.refresh_token)
                    .ok_or("Сессия изменилась")?;
                p.access_token = fresh.access_token;
                p.refresh_token = fresh.refresh_token;
                p.persist_tokens()?;
                p.access_token.clone()
            } else { current.access_token };
            resp = send(&token).await.map_err(|e| e.to_string())?;
        }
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

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Tokens { access_token: String, refresh_token: String }

fn path_id(id: &str) -> Result<String, String> {
    if matches!(id, "" | "." | "..") {
        return Err("Некорректный идентификатор".into());
    }
    Ok(percent_encoding::utf8_percent_encode(id, percent_encoding::NON_ALPHANUMERIC).to_string())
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
    if token.is_empty() || email.is_empty() { return Err("Неполный ответ сервера".into()); }
    let profile = ProfileRecord {
        origin: origin.clone(), email, display_name, access_token: token, user,
        refresh_token: parsed.get("refreshToken").and_then(Value::as_str).unwrap_or("").to_string(),
    };
    profile.persist_tokens()?;
    data.active_id = profile.id();
    data.active_origin = origin;
    data.profiles.retain(|p| p.id() != profile.id());
    data.profiles.push(profile);
    state.save(&data)?;
    Ok(state.auth_state(&data))
}

#[tauri::command]
fn auth_logout(state: State<'_, ClientState>) -> Result<Value, String> {
    let mut data = state.data.lock().unwrap();
    let id = data.active_id.clone();
    if let Some(p) = data.profiles.iter_mut().find(|p| p.id() == id) {
        p.forget_tokens()?;
        p.access_token.clear();
        p.refresh_token.clear();
    }
    Ok(state.auth_state(&data))
}

#[tauri::command]
fn profiles_switch(state: State<'_, ClientState>, origin: String) -> Result<Value, String> {
    let mut data = state.data.lock().unwrap();
    let i = data.profile_index(&origin)?;
    data.active_origin = data.profiles[i].origin.clone();
    data.active_id = data.profiles[i].id();
    state.save(&data)?;
    Ok(state.auth_state(&data))
}

#[tauri::command]
fn profiles_remove(state: State<'_, ClientState>, origin: String) -> Result<Value, String> {
    let mut data = state.data.lock().unwrap();
    let i = data.profile_index(&origin)?;
    data.profiles[i].forget_tokens()?;
    let removed = data.profiles.remove(i);
    if data.active_id == removed.id() {
        data.active_id = data.profiles.first().map(ProfileRecord::id).unwrap_or_default();
        data.active_origin = data.profiles.first().map(|p| p.origin.clone()).unwrap_or_default();
    }
    state.save(&data)?;
    Ok(state.auth_state(&data))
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
    let origin = state.active_auth()?.origin;
    let mut reply = state.api(reqwest::Method::POST, "/v1/pairing/codes", Some(json!({}))).await?;
    reply["origin"] = json!(origin);
    Ok(reply)
}

#[tauri::command]
async fn hosts_rename(state: State<'_, ClientState>, host_id: String, name: String) -> Result<(), String> {
    let host_id = path_id(&host_id)?;
    state.api(reqwest::Method::PATCH, &format!("/v1/hosts/{host_id}"), Some(json!({ "name": name }))).await?;
    Ok(())
}

#[tauri::command]
async fn hosts_delete(state: State<'_, ClientState>, host_id: String) -> Result<(), String> {
    let host_id = path_id(&host_id)?;
    state.api(reqwest::Method::DELETE, &format!("/v1/hosts/{host_id}"), None).await?;
    Ok(())
}

#[tauri::command]
async fn hosts_rescan(state: State<'_, ClientState>, host_id: String) -> Result<Value, String> {
    let host_id = path_id(&host_id)?;
    let v = state.api(reqwest::Method::POST, &format!("/v1/hosts/{host_id}/agents/rescan"), Some(json!({}))).await?;
    Ok(v.get("agents").cloned().unwrap_or_else(|| json!([])))
}

#[tauri::command]
async fn hosts_workspaces(state: State<'_, ClientState>, host_id: String) -> Result<Value, String> {
    let host_id = path_id(&host_id)?;
    let v = state.api(reqwest::Method::GET, &format!("/v1/hosts/{host_id}/workspaces"), None).await?;
    Ok(v.get("allowedWorkspaces").cloned().unwrap_or_else(|| json!([])))
}

#[tauri::command]
async fn hosts_logs(state: State<'_, ClientState>, host_id: String, lines: Option<u32>) -> Result<Value, String> {
    let host_id = path_id(&host_id)?;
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
    let room_id = path_id(&room_id)?;
    let v = state.api(reqwest::Method::GET, &format!("/v1/rooms/{room_id}"), None).await?;
    Ok(v.get("room").cloned().unwrap_or(v))
}

#[tauri::command]
async fn rooms_invite(state: State<'_, ClientState>, room_id: String, user_id: String) -> Result<(), String> {
    let room_id = path_id(&room_id)?;
    state.api(reqwest::Method::POST, &format!("/v1/rooms/{room_id}/members"), Some(json!({ "userId": user_id }))).await?;
    Ok(())
}

#[tauri::command]
async fn rooms_join(state: State<'_, ClientState>, room_id: String) -> Result<Value, String> {
    let room_id = path_id(&room_id)?;
    let v = state.api(reqwest::Method::POST, &format!("/v1/rooms/{room_id}/join"), Some(json!({}))).await?;
    Ok(v.get("room").cloned().unwrap_or(v))
}

#[tauri::command]
async fn rooms_messages_list(state: State<'_, ClientState>, room_id: String, limit: Option<u32>) -> Result<Value, String> {
    let room_id = path_id(&room_id)?;
    let n = limit.unwrap_or(100);
    let v = state.api(reqwest::Method::GET, &format!("/v1/rooms/{room_id}/messages?limit={n}"), None).await?;
    Ok(v.get("messages").cloned().unwrap_or_else(|| json!([])))
}

#[tauri::command]
async fn rooms_messages_post(state: State<'_, ClientState>, room_id: String, input: Value) -> Result<Value, String> {
    let room_id = path_id(&room_id)?;
    state.api(reqwest::Method::POST, &format!("/v1/rooms/{room_id}/messages"), Some(input)).await
}

#[tauri::command]
async fn rooms_events_list(state: State<'_, ClientState>, room_id: String, limit: Option<u32>) -> Result<Value, String> {
    let room_id = path_id(&room_id)?;
    let n = limit.unwrap_or(100);
    let v = state.api(reqwest::Method::GET, &format!("/v1/rooms/{room_id}/events?limit={n}"), None).await?;
    Ok(v.get("events").cloned().unwrap_or_else(|| json!([])))
}

#[tauri::command]
async fn hosts_ports_list(state: State<'_, ClientState>, host_id: String) -> Result<Value, String> {
    let host_id = path_id(&host_id)?;
    state.api(reqwest::Method::GET, &format!("/v1/hosts/{host_id}/ports"), None).await
}

#[tauri::command]
async fn hosts_port_open(state: State<'_, ClientState>, host_id: String, port: u16) -> Result<Value, String> {
    let host_id = path_id(&host_id)?;
    state.api(reqwest::Method::POST, &format!("/v1/hosts/{host_id}/ports/{port}/open"), Some(json!({}))).await
}

#[tauri::command]
async fn hosts_port_close(state: State<'_, ClientState>, host_id: String, port: u16) -> Result<Value, String> {
    let host_id = path_id(&host_id)?;
    state.api(reqwest::Method::DELETE, &format!("/v1/hosts/{host_id}/ports/{port}"), None).await
}

#[tauri::command]
async fn hosts_worktree_list(state: State<'_, ClientState>, host_id: String, input: Value) -> Result<Value, String> {
    let host_id = path_id(&host_id)?;
    state.api(reqwest::Method::POST, &format!("/v1/hosts/{host_id}/git/worktrees/list"), Some(input)).await
}

#[tauri::command]
async fn hosts_worktree_create(state: State<'_, ClientState>, host_id: String, input: Value) -> Result<Value, String> {
    let host_id = path_id(&host_id)?;
    state.api(reqwest::Method::POST, &format!("/v1/hosts/{host_id}/git/worktrees"), Some(input)).await
}

#[tauri::command]
async fn hosts_checkpoint_list(state: State<'_, ClientState>, host_id: String, input: Value) -> Result<Value, String> {
    let host_id = path_id(&host_id)?;
    state.api(reqwest::Method::POST, &format!("/v1/hosts/{host_id}/git/checkpoints/list"), Some(input)).await
}

#[tauri::command]
async fn hosts_checkpoint_create(state: State<'_, ClientState>, host_id: String, input: Value) -> Result<Value, String> {
    let host_id = path_id(&host_id)?;
    state.api(reqwest::Method::POST, &format!("/v1/hosts/{host_id}/git/checkpoints"), Some(input)).await
}

#[tauri::command]
async fn hosts_checkpoint_diff(state: State<'_, ClientState>, host_id: String, input: Value) -> Result<Value, String> {
    let host_id = path_id(&host_id)?;
    state.api(reqwest::Method::POST, &format!("/v1/hosts/{host_id}/git/checkpoints/diff"), Some(input)).await
}

#[tauri::command]
async fn hosts_checkpoint_rollback(state: State<'_, ClientState>, host_id: String, input: Value) -> Result<Value, String> {
    let host_id = path_id(&host_id)?;
    state.api(reqwest::Method::POST, &format!("/v1/hosts/{host_id}/git/checkpoints/rollback"), Some(input)).await
}

#[tauri::command]
async fn hosts_git_commit(state: State<'_, ClientState>, host_id: String, input: Value) -> Result<Value, String> {
    let host_id = path_id(&host_id)?;
    state.api(reqwest::Method::POST, &format!("/v1/hosts/{host_id}/git/commit"), Some(input)).await
}

#[tauri::command]
async fn hosts_git_push(state: State<'_, ClientState>, host_id: String, input: Value) -> Result<Value, String> {
    let host_id = path_id(&host_id)?;
    state.api(reqwest::Method::POST, &format!("/v1/hosts/{host_id}/git/push"), Some(input)).await
}

#[tauri::command]
async fn hosts_pr_create(state: State<'_, ClientState>, host_id: String, input: Value) -> Result<Value, String> {
    let host_id = path_id(&host_id)?;
    state.api(reqwest::Method::POST, &format!("/v1/hosts/{host_id}/git/pr"), Some(input)).await
}

#[tauri::command]
async fn hosts_pr_status(state: State<'_, ClientState>, host_id: String, input: Value) -> Result<Value, String> {
    let host_id = path_id(&host_id)?;
    state.api(reqwest::Method::POST, &format!("/v1/hosts/{host_id}/git/pr/status"), Some(input)).await
}

#[tauri::command]
async fn hosts_pr_watch_list(state: State<'_, ClientState>, host_id: String) -> Result<Value, String> {
    let host_id = path_id(&host_id)?;
    state.api(reqwest::Method::GET, &format!("/v1/hosts/{host_id}/git/pr/watches"), None).await
}

#[tauri::command]
async fn hosts_pr_watch_start(state: State<'_, ClientState>, host_id: String, input: Value) -> Result<Value, String> {
    let host_id = path_id(&host_id)?;
    state.api(reqwest::Method::POST, &format!("/v1/hosts/{host_id}/git/pr/watches"), Some(input)).await
}

#[tauri::command]
async fn hosts_pr_watch_stop(state: State<'_, ClientState>, host_id: String, watch_id: String) -> Result<Value, String> {
    let host_id = path_id(&host_id)?;
    let watch_id = path_id(&watch_id)?;
    state.api(reqwest::Method::DELETE, &format!("/v1/hosts/{host_id}/git/pr/watches/{watch_id}"), None).await
}

#[tauri::command]
async fn hosts_chat_handoff(state: State<'_, ClientState>, host_id: String, input: Value) -> Result<Value, String> {
    let host_id = path_id(&host_id)?;
    state.api(reqwest::Method::POST, &format!("/v1/hosts/{host_id}/chats/handoff"), Some(input)).await
}

#[tauri::command]
async fn guest_links_create(state: State<'_, ClientState>, input: Value) -> Result<Value, String> {
    state.api(reqwest::Method::POST, "/v1/guest-links", Some(input)).await
}

#[tauri::command]
async fn guest_links_list(state: State<'_, ClientState>) -> Result<Value, String> {
    state.api(reqwest::Method::GET, "/v1/guest-links", None).await
}

#[tauri::command]
async fn guest_links_revoke(state: State<'_, ClientState>, link_id: String) -> Result<Value, String> {
    let link_id = path_id(&link_id)?;
    state.api(reqwest::Method::DELETE, &format!("/v1/guest-links/{link_id}"), None).await
}

#[tauri::command]
async fn guest_requests_list(state: State<'_, ClientState>, link_id: String) -> Result<Value, String> {
    let link_id = path_id(&link_id)?;
    state.api(reqwest::Method::GET, &format!("/v1/guest-links/{link_id}/requests"), None).await
}

#[tauri::command]
async fn guest_request_approve(state: State<'_, ClientState>, link_id: String, req_id: String) -> Result<Value, String> {
    let link_id = path_id(&link_id)?;
    let req_id = path_id(&req_id)?;
    state.api(reqwest::Method::POST, &format!("/v1/guest-links/{link_id}/requests/{req_id}/approve"), Some(json!({}))).await
}

#[tauri::command]
async fn guest_request_dismiss(state: State<'_, ClientState>, link_id: String, req_id: String) -> Result<Value, String> {
    let link_id = path_id(&link_id)?;
    let req_id = path_id(&req_id)?;
    state.api(reqwest::Method::POST, &format!("/v1/guest-links/{link_id}/requests/{req_id}/dismiss"), Some(json!({}))).await
}

#[tauri::command]
fn app_open_external(url: String) -> Result<(), String> {
    desktop_url::open(&url)
}

fn main() {
    tauri::Builder::default()
        .manage(ClientState::open().expect("Не удалось открыть хранилище профилей"))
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
            hosts_ports_list,
            hosts_port_open,
            hosts_port_close,
            hosts_worktree_list,
            hosts_worktree_create,
            hosts_checkpoint_list,
            hosts_checkpoint_create,
            hosts_checkpoint_diff,
            hosts_checkpoint_rollback,
            hosts_git_commit,
            hosts_git_push,
            hosts_pr_create,
            hosts_pr_status,
            hosts_pr_watch_list,
            hosts_pr_watch_start,
            hosts_pr_watch_stop,
            hosts_chat_handoff,
            guest_links_create,
            guest_links_list,
            guest_links_revoke,
            guest_requests_list,
            guest_request_approve,
            guest_request_dismiss,
            app_open_external,
        ])
        .run(tauri::generate_context!())
        .expect("error while running AgentDeck Desktop (Tauri)");
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn metadata_omits_credentials_and_distinguishes_accounts() {
        let mut p: ProfileRecord = serde_json::from_value(json!({
            "origin":"https://example.test","email":"a@example.test","displayName":"A","accessToken":"old-secret"
        })).unwrap();
        assert_eq!(p.access_token, "old-secret");
        p.refresh_token = "refresh-secret".into();
        let raw = serde_json::to_string(&p).unwrap();
        assert!(!raw.contains("secret"));
        let id = p.id();
        p.email = "b@example.test".into();
        assert_ne!(id, p.id());
    }

    #[test]
    fn route_id_stays_in_one_segment() {
        for bad in ["", ".", ".."] { assert!(path_id(bad).is_err()); }
        assert_eq!(path_id("a/b?#%").unwrap(), "a%2Fb%3F%23%25");
    }

    #[tokio::test]
    async fn unauthorized_rotates_credentials_and_retries() {
        use std::io::{BufRead, BufReader, Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let server = std::thread::spawn(move || {
            for (method, authorization, status, reply) in [
                ("GET /v1/hosts", "Bearer old", "401 Unauthorized", "{}"),
                ("POST /v1/auth/refresh", "", "200 OK", r#"{"accessToken":"new","refreshToken":"next"}"#),
                ("GET /v1/hosts", "Bearer new", "200 OK", r#"{"hosts":[]}"#),
            ] {
                let (mut socket, _) = listener.accept().unwrap();
                let mut reader = BufReader::new(&socket);
                let mut headers = String::new();
                loop {
                    let mut line = String::new();
                    assert!(reader.read_line(&mut line).unwrap() > 0);
                    if line == "\r\n" { break; }
                    headers.push_str(&line);
                }
                assert!(headers.starts_with(method));
                if authorization.is_empty() {
                    let mut body = vec![0; r#"{"refreshToken":"first"}"#.len()];
                    reader.read_exact(&mut body).unwrap();
                    assert_eq!(body, br#"{"refreshToken":"first"}"#);
                } else { assert!(headers.contains(authorization)); }
                write!(socket, "HTTP/1.1 {status}\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{reply}", reply.len()).unwrap();
            }
        });
        keyring::set_default_credential_builder(keyring::mock::default_credential_builder());
        let p = ProfileRecord { origin: origin.clone(), email: "test".into(), access_token: "old".into(), refresh_token: "first".into(), ..Default::default() };
        let state = ClientState { refresh: Default::default(), path: PathBuf::new(), http: reqwest::Client::new(),
            data: Mutex::new(StoredState {active_origin: origin, active_id: p.id(), profiles: vec![p]}) };
        assert_eq!(state.api(reqwest::Method::GET, "/v1/hosts", None).await.unwrap(), json!({"hosts":[]}));
        assert_eq!(state.active_auth().unwrap().refresh_token, "next");
        server.join().unwrap();
    }
}
