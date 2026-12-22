use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const CONTRACT_VERSION: u32 = 1;
pub const HOST_ID_HEADER: &str = "x-agentdeck-host-id";
pub const VERSION_HEADER: &str = "x-agentdeck-version";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AgentCapabilities {
    pub acp: bool,
    #[serde(rename = "webUi")]
    pub web_ui: bool,
    #[serde(rename = "remoteControl", skip_serializing_if = "Option::is_none")]
    pub remote_control: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub chat: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exec: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AgentInfo {
    pub id: String,
    pub name: String,
    pub kind: String,
    pub status: String,
    pub builtin: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(rename = "lastError", skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
    pub capabilities: AgentCapabilities,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(rename = "allowedWorkspaces", skip_serializing_if = "Option::is_none")]
    pub allowed_workspaces: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub args: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HostInfo {
    pub name: String,
    pub platform: String,
    pub version: String,
    pub agents: Vec<AgentInfo>,
    #[serde(rename = "allowedWorkspaces")]
    pub allowed_workspaces: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct PairingClaimRequest {
    pub code: String,
    pub host: PairingHostLite,
}

#[derive(Debug, Clone, Serialize)]
pub struct PairingHostLite {
    pub name: String,
    pub platform: String,
    pub version: String,
    pub agents: Vec<AgentInfo>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct PairingClaimResponse {
    #[serde(rename = "hostId")]
    pub host_id: String,
    #[serde(rename = "hostToken")]
    pub host_token: String,
    #[serde(rename = "publicUrl")]
    pub public_url: String,
    pub owner: PairingOwner,
}

#[derive(Debug, Clone, Deserialize)]
pub struct PairingOwner {
    pub id: String,
    #[serde(rename = "displayName")]
    pub display_name: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct HelloFrame {
    #[serde(rename = "type")]
    pub kind: &'static str,
    #[serde(rename = "hostId")]
    pub host_id: String,
    pub version: String,
    pub host: HostInfo,
}

#[derive(Debug, Clone, Serialize)]
pub struct PongFrame {
    #[serde(rename = "type")]
    pub kind: &'static str,
    pub t: u64,
}

#[derive(Debug, Clone, Serialize)]
pub struct CmdError {
    pub code: String,
    pub message: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct CmdResultFrame {
    #[serde(rename = "type")]
    pub kind: &'static str,
    pub id: String,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub payload: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<CmdError>,
}

impl CmdResultFrame {
    pub fn ok(id: String, payload: Value) -> Self {
        Self {
            kind: "cmd.result",
            id,
            ok: true,
            payload: Some(payload),
            error: None,
        }
    }

    pub fn err(id: String, code: &str, message: impl Into<String>) -> Self {
        Self {
            kind: "cmd.result",
            id,
            ok: false,
            payload: None,
            error: Some(CmdError {
                code: code.to_string(),
                message: message.into(),
            }),
        }
    }
}

pub fn ui_mount_for(host_id: &str) -> String {
    format!("/ui/{host_id}/")
}

pub fn now_iso_utc_approx() -> String {
    use std::time::{SystemTime, UNIX_EPOCH};
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    format!("{secs}")
}
