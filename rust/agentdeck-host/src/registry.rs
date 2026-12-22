use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use tokio::process::Command;

use crate::config::{save_config, HostConfig};
use crate::protocol::{AgentCapabilities, AgentInfo};
use crate::tools::validate_cwd;

struct BuiltinSpec {
    id: &'static str,
    name: &'static str,
    kind: &'static str,
    bins: &'static [&'static str],
    args: &'static [&'static str],
    acp: bool,
    web_ui: bool,
    chat: bool,
    exec: bool,
}

const BUILTINS: &[BuiltinSpec] = &[
    BuiltinSpec {
        id: "dsh",
        name: "DeepSeek Harness",
        kind: "acp",
        bins: &["dsh"],
        args: &["--profile", "acp"],
        acp: true,
        web_ui: true,
        chat: true,
        exec: false,
    },
    BuiltinSpec {
        id: "antigravity",
        name: "Antigravity",
        kind: "acp",
        bins: &["agy", "antigravity"],
        args: &["acp"],
        acp: true,
        web_ui: true,
        chat: true,
        exec: false,
    },
    BuiltinSpec {
        id: "opencode",
        name: "OpenCode",
        kind: "acp",
        bins: &["opencode"],
        args: &["acp"],
        acp: true,
        web_ui: true,
        chat: true,
        exec: false,
    },
    BuiltinSpec {
        id: "codex",
        name: "Codex",
        kind: "exec",
        bins: &["codex"],
        args: &["exec", "--json", "--skip-git-repo-check", "{prompt}"],
        acp: false,
        web_ui: false,
        chat: true,
        exec: true,
    },
    BuiltinSpec {
        id: "claude",
        name: "Claude",
        kind: "exec",
        bins: &["claude"],
        args: &["-p", "--output-format", "stream-json", "--verbose", "{prompt}"],
        acp: false,
        web_ui: false,
        chat: true,
        exec: true,
    },
    BuiltinSpec {
        id: "gemini",
        name: "Gemini",
        kind: "exec",
        bins: &["gemini"],
        args: &["-p", "{prompt}"],
        acp: false,
        web_ui: false,
        chat: false,
        exec: true,
    },
    BuiltinSpec {
        id: "zcode",
        name: "ZCode",
        kind: "exec",
        bins: &["zcode"],
        args: &[],
        acp: false,
        web_ui: false,
        chat: true,
        exec: true,
    },
];

fn search_dirs() -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Ok(path) = std::env::var("PATH") {
        for p in std::env::split_paths(&path) {
            dirs.push(p);
        }
    }
    if let Ok(home) = std::env::var("HOME") {
        let base = PathBuf::from(home);
        dirs.push(base.join(".local").join("bin"));
        dirs.push(base.join(".cargo").join("bin"));
    }
    dirs
}

pub fn find_executable(name: &str) -> Option<PathBuf> {
    let as_path = Path::new(name);
    if as_path.is_absolute() && as_path.is_file() {
        return Some(as_path.to_path_buf());
    }
    for dir in search_dirs() {
        let candidate = dir.join(name);
        if candidate.is_file() {
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                if let Ok(meta) = candidate.metadata() {
                    if meta.permissions().mode() & 0o111 != 0 {
                        return Some(candidate);
                    }
                }
            }
            #[cfg(not(unix))]
            {
                return Some(candidate);
            }
        }
        #[cfg(windows)]
        {
            for ext in ["exe", "cmd", "bat"] {
                let with_ext = dir.join(format!("{name}.{ext}"));
                if with_ext.is_file() {
                    return Some(with_ext);
                }
            }
        }
    }
    None
}

async fn probe_version(cmd: &Path) -> Option<String> {
    let out = tokio::time::timeout(
        std::time::Duration::from_secs(3),
        Command::new(cmd).arg("--version").output(),
    )
    .await
    .ok()?
    .ok()?;
    let text = String::from_utf8_lossy(&out.stdout);
    let first = text.lines().next().unwrap_or("").trim();
    if first.is_empty() {
        None
    } else {
        Some(first.chars().take(64).collect())
    }
}

pub fn slugify_agent_id(name: &str) -> Result<String, String> {
    let mut out = String::new();
    let mut last_dash = false;
    for ch in name.chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
            last_dash = false;
        } else if !out.is_empty() && !last_dash {
            out.push('-');
            last_dash = true;
        }
    }
    while out.ends_with('-') {
        out.pop();
    }
    if out.is_empty() {
        return Err("Agent name must contain a Latin letter or digit".to_string());
    }
    Ok(out)
}

pub async fn discover_agents(allowed_workspaces: &[String]) -> Vec<AgentInfo> {
    let mut found = Vec::new();
    for spec in BUILTINS {
        let Some(cmd) = spec.bins.iter().find_map(|b| find_executable(b)) else {
            continue;
        };
        let version = probe_version(&cmd).await;
        found.push(AgentInfo {
            id: spec.id.to_string(),
            name: spec.name.to_string(),
            kind: spec.kind.to_string(),
            status: "stopped".to_string(),
            builtin: true,
            version,
            last_error: None,
            capabilities: AgentCapabilities {
                acp: spec.acp,
                web_ui: spec.web_ui,
                remote_control: None,
                chat: if spec.chat { Some(true) } else { None },
                exec: if spec.exec { Some(true) } else { None },
            },
            cwd: None,
            allowed_workspaces: Some(allowed_workspaces.to_vec()),
            command: Some(cmd.to_string_lossy().to_string()),
            args: Some(spec.args.iter().map(|s| (*s).to_string()).collect()),
        });
    }
    found
}

pub async fn merge_agents(cfg: &HostConfig) -> Vec<AgentInfo> {
    let mut list = discover_agents(&cfg.allowed_workspaces).await;
    for raw in &cfg.agents {
        let Some(id) = raw.get("id").and_then(Value::as_str) else { continue };
        if raw.get("removed").and_then(Value::as_bool) == Some(true) {
            list.retain(|a| a.id != id);
            continue;
        }
        let kind = raw.get("kind").and_then(Value::as_str).unwrap_or("exec");
        let name = raw.get("name").and_then(Value::as_str).unwrap_or(id);
        let command = raw.get("command").and_then(Value::as_str).map(str::to_string);
        let args = raw
            .get("args")
            .and_then(Value::as_array)
            .map(|arr| arr.iter().filter_map(|v| v.as_str().map(str::to_string)).collect());
        let cwd = raw.get("cwd").and_then(Value::as_str).map(str::to_string);
        let info = AgentInfo {
            id: id.to_string(),
            name: name.to_string(),
            kind: kind.to_string(),
            status: "stopped".to_string(),
            builtin: raw.get("builtin").and_then(Value::as_bool).unwrap_or(false),
            version: None,
            last_error: None,
            capabilities: AgentCapabilities {
                acp: kind == "acp",
                web_ui: false,
                remote_control: None,
                chat: if kind == "acp" { Some(true) } else { None },
                exec: if kind == "exec" { Some(true) } else { None },
            },
            cwd,
            allowed_workspaces: Some(cfg.allowed_workspaces.clone()),
            command,
            args,
        };
        if let Some(existing) = list.iter_mut().find(|a| a.id == id) {
            *existing = info;
        } else {
            list.push(info);
        }
    }
    list
}

pub async fn add_agent(home: &Path, cfg: &mut HostConfig, payload: &Value) -> Result<Value, (&'static str, String)> {
    let name = payload
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or(("bad-request", "Missing agent name".to_string()))?;
    let kind = payload
        .get("kind")
        .and_then(Value::as_str)
        .filter(|k| *k == "acp" || *k == "exec")
        .ok_or(("bad-request", "Invalid agent kind".to_string()))?;
    let command = payload
        .get("command")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or(("bad-request", "Missing command".to_string()))?;
    let id = slugify_agent_id(name).map_err(|m| ("bad-request", m))?;
    if cfg.agents.iter().any(|a| a.get("id").and_then(Value::as_str) == Some(&id)) {
        return Err(("conflict", format!("Agent '{id}' already exists")));
    }
    let resolved_cmd = find_executable(command)
        .ok_or(("bad-request", "Agent executable was not found".to_string()))?;
    let cwd = if let Some(c) = payload.get("cwd").and_then(Value::as_str).filter(|s| !s.trim().is_empty()) {
        Some(validate_cwd(c, &cfg.allowed_workspaces).map_err(|m| ("bad-request", m))?.to_string_lossy().to_string())
    } else {
        None
    };
    let args: Vec<String> = payload
        .get("args")
        .and_then(Value::as_array)
        .map(|arr| arr.iter().filter_map(|v| v.as_str().map(str::to_string)).collect())
        .unwrap_or_default();

    let mut stored = json!({
        "id": id,
        "name": name,
        "kind": kind,
        "command": resolved_cmd.to_string_lossy().to_string(),
        "args": args,
        "enabled": true,
    });
    if let Some(c) = cwd {
        stored["cwd"] = Value::String(c);
    }
    cfg.agents.push(stored);
    save_config(home, cfg).map_err(|e| ("internal", e.to_string()))?;
    let list = merge_agents(cfg).await;
    let agent = list.into_iter().find(|a| a.id == id);
    Ok(json!({ "agent": agent }))
}

pub fn remove_agent(home: &Path, cfg: &mut HostConfig, agent_id: &str) -> Result<Value, (&'static str, String)> {
    if let Some(existing) = cfg.agents.iter_mut().find(|a| a.get("id").and_then(Value::as_str) == Some(agent_id)) {
        existing["removed"] = Value::Bool(true);
    } else if BUILTINS.iter().any(|b| b.id == agent_id) {
        cfg.agents.push(json!({ "id": agent_id, "removed": true, "builtin": true }));
    } else {
        return Err(("not-found", format!("Agent '{agent_id}' not found")));
    }
    save_config(home, cfg).map_err(|e| ("internal", e.to_string()))?;
    Ok(json!({ "ok": true }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn slugifies_agent_names() {
        assert_eq!(slugify_agent_id("My Custom Agent!").unwrap(), "my-custom-agent");
        assert_eq!(slugify_agent_id("Codex 2").unwrap(), "codex-2");
        assert!(slugify_agent_id("!!!").is_err());
    }
}
