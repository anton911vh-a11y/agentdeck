use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};

/// Unified JSONL chat history store supporting `x/chats/list` and `x/chats/open`.
/// Mirrors the wire contract of `packages/protocol/src/index.ts`.
pub fn chat_roots(source: &str) -> Vec<PathBuf> {
    let home = std::env::var("HOME")
        .or_else(|_| std::env::var("USERPROFILE"))
        .unwrap_or_else(|_| ".".to_string());
    let base = PathBuf::from(home);
    match source {
        "codex" => vec![base.join(".codex").join("sessions")],
        "claude" => vec![base.join(".claude").join("projects")],
        "dsh" => vec![base.join(".dsh").join("sessions"), base.join(".dsh").join("chats")],
        "antigravity" => vec![base.join(".antigravity").join("sessions"), base.join(".gemini").join("antigravity")],
        "zcode" => vec![base.join(".zcode").join("sessions")],
        "opencode" => vec![base.join(".local").join("share").join("opencode")],
        _ => Vec::new(),
    }
}

fn collect_jsonl(dir: &Path, depth: usize, out: &mut Vec<PathBuf>) {
    if depth == 0 || !dir.is_dir() {
        return;
    }
    let Ok(rd) = fs::read_dir(dir) else { return };
    for entry in rd.flatten() {
        let path = entry.path();
        if path.is_dir() {
            collect_jsonl(&path, depth - 1, out);
        } else if path.extension().and_then(|e| e.to_str()) == Some("jsonl") {
            out.push(path);
        }
    }
}

pub fn parse_chat_summary(path: &Path, source: &str, agent_id: &str) -> Option<Value> {
    let raw = fs::read_to_string(path).ok()?;
    let id = path.file_stem()?.to_string_lossy().to_string();
    let mut title = id.clone();
    let mut cwd = String::new();
    let mut preview = String::new();
    for line in raw.lines().take(40) {
        let Ok(v) = serde_json::from_str::<Value>(line) else { continue };
        if cwd.is_empty() {
            if let Some(c) = v.get("cwd").and_then(Value::as_str) {
                cwd = c.to_string();
            }
        }
        let role = v.get("role").and_then(Value::as_str).unwrap_or("");
        if preview.is_empty() && role == "user" {
            if let Some(text) = v.get("text").or_else(|| v.get("content")).and_then(Value::as_str) {
                let trimmed = text.trim();
                if !trimmed.is_empty() {
                    title = trimmed.lines().next().unwrap_or(trimmed).chars().take(80).collect();
                    preview = trimmed.chars().take(160).collect();
                }
            }
        }
    }
    Some(json!({
        "id": id,
        "title": title,
        "preview": preview,
        "cwd": cwd,
        "source": source,
        "agentId": agent_id,
        "main": true,
    }))
}

pub fn list_chats_in_dir(dir: &Path, source: &str, agent_id: &str, limit: usize) -> Vec<Value> {
    let mut files = Vec::new();
    collect_jsonl(dir, 4, &mut files);
    files.sort_by_key(|p| {
        p.metadata()
            .and_then(|m| m.modified())
            .ok()
            .map(std::cmp::Reverse)
    });
    files
        .into_iter()
        .take(limit)
        .filter_map(|p| parse_chat_summary(&p, source, agent_id))
        .collect()
}

pub fn open_chat_file(path: &Path, session_id: &str) -> Result<Value, String> {
    let raw = fs::read_to_string(path).map_err(|_| "Chat session not found".to_string())?;
    let mut messages = Vec::new();
    let mut cwd = String::new();
    for (idx, line) in raw.lines().enumerate() {
        let Ok(v) = serde_json::from_str::<Value>(line) else { continue };
        if cwd.is_empty() {
            if let Some(c) = v.get("cwd").and_then(Value::as_str) {
                cwd = c.to_string();
            }
        }
        let role = v.get("role").and_then(Value::as_str).unwrap_or("");
        if role != "user" && role != "assistant" && role != "system" && role != "tool" {
            continue;
        }
        let text = v
            .get("text")
            .or_else(|| v.get("content"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        if text.is_empty() {
            continue;
        }
        let id = v
            .get("id")
            .and_then(Value::as_str)
            .map(str::to_string)
            .unwrap_or_else(|| format!("m_{idx}"));
        messages.push(json!({
            "id": id,
            "role": role,
            "text": text,
        }));
    }
    Ok(json!({
        "sessionId": session_id,
        "cwd": cwd,
        "messages": messages,
    }))
}

#[allow(dead_code)]
pub fn handle_local_chat_rpc(source: &str, method: &str, params: &Value) -> Option<Value> {
    match method {
        "x/chats/list" => {
            let mut chats = Vec::new();
            for root in chat_roots(source) {
                if root.exists() {
                    chats.extend(list_chats_in_dir(&root, source, source, 50));
                }
            }
            Some(json!({ "chats": chats }))
        }
        "x/chats/open" => {
            let chat_id = params.get("chatId").and_then(Value::as_str)?;
            if chat_id.contains('/') || chat_id.contains('\\') || chat_id.contains("..") {
                return None;
            }
            for root in chat_roots(source) {
                let mut files = Vec::new();
                collect_jsonl(&root, 4, &mut files);
                if let Some(found) = files.into_iter().find(|p| p.file_stem().and_then(|s| s.to_str()) == Some(chat_id)) {
                    if let Ok(result) = open_chat_file(&found, chat_id) {
                        return Some(result);
                    }
                }
            }
            None
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_jsonl_summary_and_messages() {
        let tmp = std::env::temp_dir().join(format!("ad_chats_test_{}", std::process::id()));
        let _ = fs::create_dir_all(&tmp);
        let file = tmp.join("sess_1.jsonl");
        let content = concat!(
            r#"{"cwd":"/tmp/proj","role":"user","text":"Fix login bug"}"#, "\n",
            r#"{"role":"assistant","text":"Done! Fixed token refresh."}"#, "\n"
        );
        fs::write(&file, content).unwrap();

        let list = list_chats_in_dir(&tmp, "codex", "codex", 10);
        assert_eq!(list.len(), 1);
        assert_eq!(list[0]["title"], "Fix login bug");
        assert_eq!(list[0]["cwd"], "/tmp/proj");

        let opened = open_chat_file(&file, "sess_1").unwrap();
        assert_eq!(opened["messages"].as_array().unwrap().len(), 2);
        assert_eq!(opened["messages"][1]["role"], "assistant");

        let _ = fs::remove_dir_all(&tmp);
    }
}
