use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};
use tokio::process::Command;

const SENSITIVE_SEGMENTS: &[&str] = &[
    ".ssh",
    ".gnupg",
    ".aws",
    ".agentdeck",
    ".dsh",
    ".kube",
    ".claude",
    ".codex",
    ".docker",
];

pub fn has_sensitive_segment(path: &Path) -> bool {
    let mut prev = String::new();
    for comp in path.components() {
        let seg = comp.as_os_str().to_string_lossy().to_ascii_lowercase();
        if SENSITIVE_SEGMENTS.contains(&seg.as_str()) {
            return true;
        }
        if prev == ".git" && (seg == "hooks" || seg == "config") {
            return true;
        }
        prev = seg;
    }
    false
}

pub fn validate_cwd(raw: &str, allowed_roots: &[String]) -> Result<PathBuf, String> {
    let target = fs::canonicalize(raw)
        .map_err(|_| format!("Working directory does not exist: {raw}"))?;
    if !target.is_dir() {
        return Err(format!("Working directory is not a directory: {raw}"));
    }
    if has_sensitive_segment(&target) {
        return Err("Access to sensitive directory is denied".to_string());
    }
    let allowed = allowed_roots.iter().any(|root| {
        fs::canonicalize(Path::new(root))
            .map(|r| target.starts_with(r))
            .unwrap_or(false)
    });
    if !allowed {
        return Err("Working directory is outside allowedWorkspaces".to_string());
    }
    Ok(target)
}

pub fn validate_workspace_roots(raw: &Value) -> Result<Vec<String>, String> {
    let arr = raw
        .as_array()
        .ok_or_else(|| "allowedWorkspaces must be an array".to_string())?;
    let mut out = Vec::new();
    for item in arr {
        let s = item
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "Invalid workspace path".to_string())?;
        let canon = fs::canonicalize(s)
            .map_err(|_| format!("Workspace directory does not exist: {s}"))?;
        if !canon.is_dir() {
            return Err(format!("Workspace path is not a directory: {s}"));
        }
        if has_sensitive_segment(&canon) {
            return Err(format!("Workspace path is restricted: {s}"));
        }
        let s_canon = canon.to_string_lossy().to_string();
        if !out.contains(&s_canon) {
            out.push(s_canon);
        }
    }
    Ok(out)
}

pub fn browse_workspaces(allowed_roots: &[String], requested: Option<&str>) -> Result<Value, String> {
    let default_root = allowed_roots.first().map(String::as_str).unwrap_or(".");
    let target_raw = requested.filter(|s| !s.trim().is_empty()).unwrap_or(default_root);
    let target = validate_cwd(target_raw, allowed_roots)?;

    let mut entries = Vec::new();
    let rd = fs::read_dir(&target).map_err(|e| format!("Failed to read directory: {e}"))?;
    for entry in rd.flatten() {
        let path = entry.path();
        let file_type = match entry.file_type() {
            Ok(ft) => ft,
            Err(_) => continue,
        };
        if !file_type.is_dir() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().to_string();
        if name.starts_with('.') {
            continue;
        }
        if has_sensitive_segment(&path) {
            continue;
        }
        entries.push(json!({
            "name": name,
            "path": path.to_string_lossy().to_string(),
            "isDir": true,
        }));
    }
    entries.sort_by(|a, b| {
        a.get("name")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_lowercase()
            .cmp(&b.get("name").and_then(Value::as_str).unwrap_or("").to_lowercase())
    });

    let parent = target.parent().and_then(|p| {
        let ok = allowed_roots.iter().any(|root| {
            fs::canonicalize(Path::new(root))
                .map(|r| p.starts_with(r))
                .unwrap_or(false)
        });
        if ok {
            Some(p.to_string_lossy().to_string())
        } else {
            None
        }
    });

    Ok(json!({
        "path": target.to_string_lossy().to_string(),
        "parent": parent,
        "entries": entries,
        "roots": allowed_roots,
    }))
}

pub fn redact_secrets(input: &str, extra_secrets: &[&str]) -> String {
    let mut out = input.to_string();
    for secret in extra_secrets {
        if secret.len() >= 8 {
            out = out.replace(secret, "[REDACTED]");
        }
    }
    // Redact Bearer tokens and common key=value secrets.
    let mut result = String::with_capacity(out.len());
    for line in out.lines() {
        let lower = line.to_ascii_lowercase();
        if lower.contains("bearer ")
            || lower.contains("hosttoken")
            || lower.contains("apikey")
            || lower.contains("api_key")
            || lower.contains("password=")
        {
            if let Some(idx) = lower.find("bearer ") {
                result.push_str(&line[..idx + 7]);
                result.push_str("[REDACTED]");
            } else {
                result.push_str("[REDACTED LINE]");
            }
        } else {
            result.push_str(line);
        }
        result.push('\n');
    }
    if !out.ends_with('\n') && result.ends_with('\n') {
        result.pop();
    }
    result
}

pub fn read_host_logs(home: &Path, lines: usize, extra_secrets: &[&str]) -> Value {
    let clamped = lines.clamp(1, 2000);
    let candidate = [home.join("host.log"), home.join("logs").join("host.log")]
        .into_iter()
        .find(|p| p.exists())
        .unwrap_or_else(|| home.join("host.log"));
    let content = fs::read_to_string(&candidate).unwrap_or_default();
    let all_lines: Vec<&str> = content.lines().collect();
    let start = all_lines.len().saturating_sub(clamped);
    let tail: Vec<String> = all_lines[start..]
        .iter()
        .map(|l| redact_secrets(l, extra_secrets))
        .collect();
    json!({
        "path": candidate.to_string_lossy().to_string(),
        "lines": tail,
    })
}

async fn run_git(cwd: &Path, args: &[&str]) -> String {
    match Command::new("git").args(args).current_dir(cwd).output().await {
        Ok(out) => String::from_utf8_lossy(&out.stdout).trim_end().to_string(),
        Err(_) => String::new(),
    }
}

pub async fn git_summary(cwd_raw: &str, allowed_roots: &[String]) -> Result<Value, String> {
    let cwd = validate_cwd(cwd_raw, allowed_roots)?;
    let branch = run_git(&cwd, &["branch", "--show-current"]).await;
    let status = run_git(&cwd, &["status", "--short"]).await;
    let diff_stat = run_git(&cwd, &["diff", "--stat"]).await;
    let mut diff = run_git(&cwd, &["diff"]).await;
    const MAX_DIFF: usize = 64_000;
    let truncated = diff.len() > MAX_DIFF;
    if truncated {
        let mut end = MAX_DIFF;
        while !diff.is_char_boundary(end) {
            end -= 1;
        }
        diff.truncate(end);
    }
    let clean = status.trim().is_empty() && diff.trim().is_empty();
    Ok(json!({
        "branch": branch,
        "status": status,
        "diffStat": diff_stat,
        "diff": diff,
        "truncated": truncated,
        "clean": clean,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_sensitive_segments_and_outside_roots() {
        let tmp = std::env::temp_dir().join(format!("ad_tools_test_{}", std::process::id()));
        let ws = tmp.join("ws");
        let ssh = ws.join(".ssh");
        let _ = fs::create_dir_all(&ssh);
        let root_str = fs::canonicalize(&ws).unwrap().to_string_lossy().to_string();

        assert!(validate_cwd(&ws.to_string_lossy(), &[root_str.clone()]).is_ok());
        assert!(validate_cwd(&ssh.to_string_lossy(), &[root_str.clone()]).is_err());
        assert!(validate_cwd(&tmp.to_string_lossy(), &[root_str]).is_err());

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn redacts_tokens_and_extra_secrets() {
        let text = "ok line\nAuthorization: Bearer super_secret_token_123\nhostToken=abcdefgh1234";
        let out = redact_secrets(text, &["abcdefgh1234"]);
        assert!(out.contains("ok line"));
        assert!(!out.contains("super_secret_token_123"));
        assert!(!out.contains("abcdefgh1234"));
    }
}
