use base64::{engine::general_purpose::STANDARD as B64, Engine};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;
use tokio::sync::oneshot;

use crate::config::HostConfig;
use crate::proxy::OutTx;
use crate::tools::validate_cwd;

static TASK_COUNTER: AtomicU64 = AtomicU64::new(1);

pub fn apply_model_arg(agent_id: &str, args: &[String], model: Option<&str>) -> Vec<String> {
    let Some(clean) = model.map(str::trim).filter(|m| !m.is_empty()) else {
        return args.to_vec();
    };
    if clean.len() > 120
        || !clean
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._:/-".contains(&b))
    {
        return args.to_vec();
    }
    if args
        .iter()
        .any(|a| a == "-m" || a == "--model" || a.starts_with("--model="))
    {
        return args.to_vec();
    }
    let mut next = args.to_vec();
    match agent_id {
        "codex" => {
            let pos = next.iter().position(|a| a == "exec").map(|i| i + 1).unwrap_or(0);
            next.insert(pos, clean.to_string());
            next.insert(pos, "-m".to_string());
        }
        "claude" => {
            next.insert(0, clean.to_string());
            next.insert(0, "--model".to_string());
        }
        "gemini" => {
            next.insert(0, clean.to_string());
            next.insert(0, "-m".to_string());
        }
        "zcode" => {
            let pos = next.iter().position(|a| a == "--prompt").unwrap_or(next.len());
            next.insert(pos, clean.to_string());
            next.insert(pos, "--model".to_string());
        }
        _ => {}
    }
    next
}

fn send_event(out: &OutTx, topic: &str, payload: Value) {
    let frame = json!({ "type": "event", "topic": topic, "payload": payload });
    if let Ok(line) = serde_json::to_string(&frame) {
        let _ = out.send(line);
    }
}

fn resolve_agent_spec(cfg: &HostConfig, agent_id: &str) -> Result<(String, Vec<String>), String> {
    for raw in &cfg.agents {
        if raw.get("id").and_then(Value::as_str) != Some(agent_id) {
            continue;
        }
        if raw.get("removed").and_then(Value::as_bool) == Some(true) {
            return Err("Agent is removed".to_string());
        }
        if raw.get("enabled").and_then(Value::as_bool) == Some(false) {
            return Err("Agent is disabled".to_string());
        }
        let command = raw
            .get("command")
            .and_then(Value::as_str)
            .ok_or_else(|| "Agent has no command configured".to_string())?
            .to_string();
        let args = raw
            .get("args")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(|v| v.as_str().map(str::to_string))
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        return Ok((command, args));
    }
    Err(format!("Agent '{agent_id}' is not configured in config.json"))
}

pub struct ExecManager {
    out: OutTx,
    running: Arc<Mutex<HashMap<String, oneshot::Sender<()>>>>,
}

impl ExecManager {
    pub fn new(out: OutTx) -> Self {
        Self {
            out,
            running: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub fn create(&self, cfg: &HostConfig, payload: &Value) -> Result<Value, (&'static str, String)> {
        let agent_id = payload
            .get("agentId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or(("bad-request", "Missing agentId".to_string()))?;
        let prompt = payload
            .get("prompt")
            .and_then(Value::as_str)
            .ok_or(("bad-request", "Missing prompt".to_string()))?
            .to_string();
        let default_cwd = cfg
            .allowed_workspaces
            .first()
            .map(String::as_str)
            .unwrap_or(".");
        let cwd_raw = payload
            .get("cwd")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .unwrap_or(default_cwd);
        let cwd = validate_cwd(cwd_raw, &cfg.allowed_workspaces)
            .map_err(|msg| ("forbidden", msg))?;
        let (command, raw_args) = resolve_agent_spec(cfg, agent_id)
            .map_err(|msg| ("not-found", msg))?;
        let model = payload.get("model").and_then(Value::as_str);
        let with_model = apply_model_arg(agent_id, &raw_args, model);
        let from_args = with_model.iter().any(|arg| arg.contains("{prompt}"));
        let args: Vec<String> = with_model
            .into_iter()
            .map(|arg| arg.replace("{prompt}", &prompt))
            .collect();

        let seq = TASK_COUNTER.fetch_add(1, Ordering::Relaxed);
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let task_id = format!("t_rs_{seq}_{nanos:x}");

        let mut child = Command::new(&command)
            .args(&args)
            .current_dir(&cwd)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .map_err(|err| ("agent-error", format!("Failed to spawn '{command}': {err}")))?;

        let (cancel_tx, mut cancel_rx) = oneshot::channel::<()>();
        self.running.lock().unwrap().insert(task_id.clone(), cancel_tx);

        let out = self.out.clone();
        let running = self.running.clone();
        let tid = task_id.clone();

        tokio::spawn(async move {
            send_event(&out, "task.status", json!({ "taskId": tid, "status": "running", "exitCode": null }));

            if let Some(mut stdin) = child.stdin.take() {
                if !from_args {
                    let _ = stdin.write_all(prompt.as_bytes()).await;
                }
                drop(stdin);
            }

            let stdout = child.stdout.take();
            let stderr = child.stderr.take();

            let out_stdout = out.clone();
            let tid_stdout = tid.clone();
            let t_stdout = tokio::spawn(async move {
                if let Some(mut reader) = stdout {
                    let mut buf = [0u8; 8192];
                    while let Ok(n) = reader.read(&mut buf).await {
                        if n == 0 { break; }
                        send_event(&out_stdout, "task.output", json!({
                            "taskId": tid_stdout,
                            "stream": "stdout",
                            "data": B64.encode(&buf[..n]),
                        }));
                    }
                }
            });

            let out_stderr = out.clone();
            let tid_stderr = tid.clone();
            let t_stderr = tokio::spawn(async move {
                if let Some(mut reader) = stderr {
                    let mut buf = [0u8; 8192];
                    while let Ok(n) = reader.read(&mut buf).await {
                        if n == 0 { break; }
                        send_event(&out_stderr, "task.output", json!({
                            "taskId": tid_stderr,
                            "stream": "stderr",
                            "data": B64.encode(&buf[..n]),
                        }));
                    }
                }
            });

            let (status, exit_code) = tokio::select! {
                _ = &mut cancel_rx => {
                    let _ = child.kill().await;
                    let _ = child.wait().await;
                    ("cancelled", None)
                }
                res = child.wait() => match res {
                    Ok(code) => {
                        let c = code.code();
                        (if c == Some(0) { "done" } else { "error" }, c)
                    }
                    Err(_) => ("error", None),
                }
            };

            let _ = tokio::join!(t_stdout, t_stderr);
            running.lock().unwrap().remove(&tid);
            send_event(&out, "task.status", json!({
                "taskId": tid,
                "status": status,
                "exitCode": exit_code,
            }));
        });

        Ok(json!({ "taskId": task_id }))
    }

    pub fn cancel(&self, task_id: &str) -> Result<Value, (&'static str, String)> {
        if let Some(cancel_tx) = self.running.lock().unwrap().remove(task_id) {
            let _ = cancel_tx.send(());
            Ok(json!({ "ok": true }))
        } else {
            Err(("not-found", "Task not found".to_string()))
        }
    }

    pub fn stop_all(&self) {
        let pending = std::mem::take(&mut *self.running.lock().unwrap());
        for (_, tx) in pending {
            let _ = tx.send(());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::sync::mpsc;

    #[test]
    fn applies_model_flags_for_known_agents() {
        let codex = vec!["exec".to_string(), "--json".to_string(), "{prompt}".to_string()];
        assert_eq!(
            apply_model_arg("codex", &codex, Some("gpt-5")),
            vec!["exec", "-m", "gpt-5", "--json", "{prompt}"]
        );
        let claude = vec!["-p".to_string(), "{prompt}".to_string()];
        assert_eq!(
            apply_model_arg("claude", &claude, Some("claude-sonnet-4.6")),
            vec!["--model", "claude-sonnet-4.6", "-p", "{prompt}"]
        );
        // Reject unsafe characters in model flag.
        assert_eq!(apply_model_arg("claude", &claude, Some("bad;rm -rf")), claude);
    }

    #[tokio::test]
    async fn executes_command_and_streams_output() {
        let tmp = std::env::temp_dir().join(format!("ad_exec_test_{}", std::process::id()));
        let _ = std::fs::create_dir_all(&tmp);
        let root = std::fs::canonicalize(&tmp).unwrap().to_string_lossy().to_string();
        let cfg = HostConfig {
            relay_url: "http://127.0.0.1:8787".to_string(),
            host_id: "h_test".to_string(),
            host_token: "tok".to_string(),
            host_name: "test".to_string(),
            version: "0.0.41".to_string(),
            allowed_workspaces: vec![root.clone()],
            agents: vec![json!({
                "id": "echo-agent",
                "name": "Echo",
                "kind": "exec",
                "command": "/bin/sh",
                "args": ["-c", "echo hello-$1", "--", "{prompt}"],
            })],
            paired_at: "0".to_string(),
        };
        let (tx, mut rx) = mpsc::unbounded_channel();
        let exec = ExecManager::new(tx);
        let res = exec
            .create(&cfg, &json!({ "agentId": "echo-agent", "prompt": "rust", "cwd": root }))
            .unwrap();
        let task_id = res["taskId"].as_str().unwrap().to_string();

        let mut saw_output = false;
        let mut saw_done = false;
        while let Ok(Some(line)) = tokio::time::timeout(std::time::Duration::from_secs(5), rx.recv()).await {
            let v: Value = serde_json::from_str(&line).unwrap();
            if v["topic"] == "task.output" && v["payload"]["taskId"] == task_id {
                let raw = B64.decode(v["payload"]["data"].as_str().unwrap()).unwrap();
                if String::from_utf8_lossy(&raw).contains("hello-rust") {
                    saw_output = true;
                }
            }
            if v["topic"] == "task.status" && v["payload"]["status"] == "done" {
                saw_done = true;
                break;
            }
        }
        assert!(saw_output, "expected hello-rust output");
        assert!(saw_done, "expected done status");
        let _ = std::fs::remove_dir_all(&tmp);
    }
}
