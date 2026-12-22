use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::fs;
use std::path::{Path, PathBuf};

/// Mirrors `HostConfig` in `apps/host-agent/src/config.ts` so the Rust PoC
/// shares `~/.agentdeck/config.json` with the existing Node.js daemon.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HostConfig {
    #[serde(rename = "relayUrl")]
    pub relay_url: String,
    #[serde(rename = "hostId")]
    pub host_id: String,
    #[serde(rename = "hostToken")]
    pub host_token: String,
    #[serde(rename = "hostName")]
    pub host_name: String,
    pub version: String,
    #[serde(rename = "allowedWorkspaces", default)]
    pub allowed_workspaces: Vec<String>,
    #[serde(default)]
    pub agents: Vec<Value>,
    #[serde(rename = "pairedAt", default)]
    pub paired_at: String,
}

pub fn agentdeck_home() -> PathBuf {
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

pub fn config_path(home: &Path) -> PathBuf {
    home.join("config.json")
}

pub fn load_config(home: &Path) -> Result<Option<HostConfig>> {
    let path = config_path(home);
    if !path.exists() {
        return Ok(None);
    }
    let raw = fs::read_to_string(&path)
        .with_context(|| format!("Failed to read {}", path.display()))?;
    let parsed: HostConfig = serde_json::from_str(&raw)
        .with_context(|| format!("Failed to parse {}", path.display()))?;
    Ok(Some(parsed))
}

pub fn save_config(home: &Path, cfg: &HostConfig) -> Result<()> {
    fs::create_dir_all(home)
        .with_context(|| format!("Failed to create {}", home.display()))?;
    let path = config_path(home);
    let tmp = home.join(format!("config.json.{}.tmp", std::process::id()));
    let json = serde_json::to_string_pretty(cfg)?;
    fs::write(&tmp, json).with_context(|| format!("Failed to write {}", tmp.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
    }
    fs::rename(&tmp, &path).with_context(|| format!("Failed to move {}", path.display()))?;
    Ok(())
}

pub fn default_workspaces() -> Vec<String> {
    let home = std::env::var("HOME")
        .or_else(|_| std::env::var("USERPROFILE"))
        .unwrap_or_else(|_| ".".to_string());
    let base = PathBuf::from(home);
    ["Documents", "Desktop", "Projects"]
        .into_iter()
        .map(|name| base.join(name).to_string_lossy().to_string())
        .collect()
}
