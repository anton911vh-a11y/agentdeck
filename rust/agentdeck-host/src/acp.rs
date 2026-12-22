use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;
use tokio::sync::mpsc;

use crate::config::HostConfig;
use crate::protocol::now_iso_utc_approx;
use crate::proxy::OutTx;
use crate::registry::merge_agents;

static NEXT_RPC_ID: AtomicU64 = AtomicU64::new(1);

fn send_json(out: &OutTx, value: Value) {
    if let Ok(line) = serde_json::to_string(&value) {
        let _ = out.send(line);
    }
}

struct PendingRoute {
    channel_id: String,
    original_id: Value,
}

struct AgentHub {
    stdin_tx: mpsc::UnboundedSender<String>,
    channels: Arc<Mutex<HashSet<String>>>,
    routes: Arc<Mutex<HashMap<u64, PendingRoute>>>,
    shutdown_tx: Option<tokio::sync::oneshot::Sender<()>>,
}

impl AgentHub {
    fn detach(&self, channel_id: &str) {
        self.channels.lock().unwrap().remove(channel_id);
        self.routes
            .lock()
            .unwrap()
            .retain(|_, route| route.channel_id != channel_id);
    }

    fn stop(&mut self) {
        if let Some(tx) = self.shutdown_tx.take() {
            let _ = tx.send(());
        }
        let channels = std::mem::take(&mut *self.channels.lock().unwrap());
        self.routes.lock().unwrap().clear();
        drop(channels);
    }
}

/// Multi-client JSON-RPC 2.0 ACP hub over stdio child processes.
pub struct AcpManager {
    out: OutTx,
    hubs: Arc<Mutex<HashMap<String, AgentHub>>>,
    channel_agent: Arc<Mutex<HashMap<String, String>>>,
}

impl AcpManager {
    pub fn new(out: OutTx) -> Self {
        Self {
            out,
            hubs: Arc::new(Mutex::new(HashMap::new())),
            channel_agent: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub async fn open(&self, cfg: &HostConfig, agent_id: &str, channel_id: &str) {
        if self.channel_agent.lock().unwrap().contains_key(channel_id) {
            send_json(&self.out, json!({ "type": "acp.ready", "channelId": channel_id }));
            return;
        }

        let has_hub = self.hubs.lock().unwrap().contains_key(agent_id);
        if !has_hub {
            let agents = merge_agents(cfg).await;
            let Some(agent) = agents.into_iter().find(|a| a.id == agent_id) else {
                send_json(&self.out, json!({
                    "type": "acp.error",
                    "channelId": channel_id,
                    "error": { "code": "not-found", "message": format!("Agent '{agent_id}' not found") }
                }));
                return;
            };
            if !agent.capabilities.acp {
                send_json(&self.out, json!({
                    "type": "acp.error",
                    "channelId": channel_id,
                    "error": { "code": "bad-request", "message": format!("Agent '{agent_id}' does not support ACP") }
                }));
                return;
            }
            let Some(cmd) = agent.command else {
                send_json(&self.out, json!({
                    "type": "acp.error",
                    "channelId": channel_id,
                    "error": { "code": "agent-error", "message": "Agent command is missing" }
                }));
                return;
            };
            let args = agent.args.unwrap_or_default();
            if let Err(err) = self.spawn_hub(agent_id, &cmd, &args) {
                send_json(&self.out, json!({
                    "type": "acp.error",
                    "channelId": channel_id,
                    "error": { "code": "agent-error", "message": err }
                }));
                return;
            }
        }

        if let Some(hub) = self.hubs.lock().unwrap().get(agent_id) {
            hub.channels.lock().unwrap().insert(channel_id.to_string());
        }
        self.channel_agent
            .lock()
            .unwrap()
            .insert(channel_id.to_string(), agent_id.to_string());
        send_json(&self.out, json!({ "type": "acp.ready", "channelId": channel_id }));
    }

    pub fn spawn_hub(&self, agent_id: &str, command: &str, args: &[String]) -> Result<(), String> {
        let mut child = Command::new(command)
            .args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .map_err(|e| format!("Failed to spawn ACP agent '{command}': {e}"))?;

        let mut stdin = child
            .stdin
            .take()
            .ok_or_else(|| "Failed to open ACP stdin".to_string())?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| "Failed to open ACP stdout".to_string())?;

        let (stdin_tx, mut stdin_rx) = mpsc::unbounded_channel::<String>();
        let (shutdown_tx, mut shutdown_rx) = tokio::sync::oneshot::channel::<()>();
        let channels: Arc<Mutex<HashSet<String>>> = Arc::new(Mutex::new(HashSet::new()));
        let routes: Arc<Mutex<HashMap<u64, PendingRoute>>> = Arc::new(Mutex::new(HashMap::new()));

        let out_writer = self.out.clone();
        let channels_reader = channels.clone();
        let routes_reader = routes.clone();
        let hubs_cleanup = self.hubs.clone();
        let chan_agent_cleanup = self.channel_agent.clone();
        let aid = agent_id.to_string();

        tokio::spawn(async move {
            let mut lines = BufReader::new(stdout).lines();
            loop {
                tokio::select! {
                    _ = &mut shutdown_rx => {
                        let _ = child.kill().await;
                        break;
                    }
                    outgoing = stdin_rx.recv() => match outgoing {
                        Some(line) => {
                            if stdin.write_all(line.as_bytes()).await.is_err()
                                || stdin.write_all(b"\n").await.is_err()
                                || stdin.flush().await.is_err()
                            {
                                break;
                            }
                        }
                        None => break,
                    },
                    incoming = lines.next_line() => match incoming {
                        Ok(Some(line)) => {
                            let trimmed = line.trim();
                            if trimmed.is_empty() { continue; }
                            let Ok(mut msg) = serde_json::from_str::<Value>(trimmed) else { continue; };
                            let is_response = msg.get("method").is_none()
                                && (msg.get("result").is_some() || msg.get("error").is_some());
                            if is_response {
                                if let Some(internal_id) = msg.get("id").and_then(Value::as_u64) {
                                    let route = routes_reader.lock().unwrap().remove(&internal_id);
                                    if let Some(route) = route {
                                        msg["id"] = route.original_id;
                                        if let Ok(data) = serde_json::to_string(&msg) {
                                            send_json(&out_writer, json!({
                                                "type": "acp.frame",
                                                "channelId": route.channel_id,
                                                "data": data,
                                            }));
                                        }
                                    }
                                }
                            } else {
                                // Notification or agent-initiated request: broadcast to attached channels.
                                let targets: Vec<String> = channels_reader.lock().unwrap().iter().cloned().collect();
                                for ch in targets {
                                    send_json(&out_writer, json!({
                                        "type": "acp.frame",
                                        "channelId": ch,
                                        "data": trimmed,
                                    }));
                                }
                            }
                        }
                        Ok(None) | Err(_) => break,
                    }
                }
            }

            let closed: Vec<String> = channels_reader.lock().unwrap().drain().collect();
            routes_reader.lock().unwrap().clear();
            {
                let mut map = chan_agent_cleanup.lock().unwrap();
                for ch in &closed {
                    map.remove(ch);
                }
            }
            hubs_cleanup.lock().unwrap().remove(&aid);
            for ch in closed {
                send_json(&out_writer, json!({ "type": "acp.close", "channelId": ch }));
            }
        });

        self.hubs.lock().unwrap().insert(
            agent_id.to_string(),
            AgentHub {
                stdin_tx,
                channels,
                routes,
                shutdown_tx: Some(shutdown_tx),
            },
        );
        Ok(())
    }

    pub fn send_frame(&self, channel_id: &str, data: &str) {
        let Ok(mut msg) = serde_json::from_str::<Value>(data) else {
            return;
        };
        // Fast-path local health check.
        if msg.get("method").and_then(Value::as_str) == Some("x/ping") {
            if let Some(id) = msg.get("id").cloned() {
                let resp = json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": { "pong": true, "now": now_iso_utc_approx() },
                });
                if let Ok(line) = serde_json::to_string(&resp) {
                    send_json(&self.out, json!({ "type": "acp.frame", "channelId": channel_id, "data": line }));
                }
            }
            return;
        }

        let Some(agent_id) = self.channel_agent.lock().unwrap().get(channel_id).cloned() else {
            return;
        };
        if let (Some(method), Some(id)) = (msg.get("method").and_then(Value::as_str), msg.get("id").cloned()) {
            let params = msg.get("params").unwrap_or(&Value::Null);
            if method == "x/chats/handoff" {
                let resp = match crate::handoff::handoff_from_payload(params) {
                    Ok(pkt) => json!({ "jsonrpc": "2.0", "id": id, "result": pkt }),
                    Err(err) => json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32602, "message": err } }),
                };
                if let Ok(line) = serde_json::to_string(&resp) {
                    send_json(&self.out, json!({ "type": "acp.frame", "channelId": channel_id, "data": line }));
                }
                return;
            }
            if let Some(res) = crate::chats::handle_local_chat_rpc(&agent_id, method, params) {
                let resp = json!({ "jsonrpc": "2.0", "id": id, "result": res });
                if let Ok(line) = serde_json::to_string(&resp) {
                    send_json(&self.out, json!({ "type": "acp.frame", "channelId": channel_id, "data": line }));
                }
                return;
            }
        }
        let hubs = self.hubs.lock().unwrap();
        let Some(hub) = hubs.get(&agent_id) else {
            return;
        };

        if let (Some(_method), Some(original_id)) = (msg.get("method"), msg.get("id").cloned()) {
            let internal_id = NEXT_RPC_ID.fetch_add(1, Ordering::Relaxed);
            hub.routes.lock().unwrap().insert(
                internal_id,
                PendingRoute {
                    channel_id: channel_id.to_string(),
                    original_id,
                },
            );
            msg["id"] = Value::from(internal_id);
        }
        if let Ok(line) = serde_json::to_string(&msg) {
            let _ = hub.stdin_tx.send(line);
        }
    }

    pub fn close(&self, channel_id: &str) {
        if let Some(agent_id) = self.channel_agent.lock().unwrap().remove(channel_id) {
            if let Some(hub) = self.hubs.lock().unwrap().get(&agent_id) {
                hub.detach(channel_id);
            }
        }
    }

    pub fn disconnect(&self) {
        self.channel_agent.lock().unwrap().clear();
        let hubs = std::mem::take(&mut *self.hubs.lock().unwrap());
        for (_, mut hub) in hubs {
            hub.stop();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn remaps_duplicate_ids_and_handles_local_ping() {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let manager = AcpManager::new(tx);
        // Tiny fake ACP agent: reads each JSON line and echoes back a result with the same id.
        let script = r#"while IFS= read -r line; do
          id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
          if [ -n "$id" ]; then
            printf '{"jsonrpc":"2.0","id":%s,"result":{"echo":%s}}\n' "$id" "$id"
          fi
        done"#;
        manager
            .spawn_hub("fake", "/bin/sh", &["-c".to_string(), script.to_string()])
            .unwrap();
        {
            let hubs = manager.hubs.lock().unwrap();
            let hub = hubs.get("fake").unwrap();
            hub.channels.lock().unwrap().insert("c1".to_string());
            hub.channels.lock().unwrap().insert("c2".to_string());
        }
        {
            let mut map = manager.channel_agent.lock().unwrap();
            map.insert("c1".to_string(), "fake".to_string());
            map.insert("c2".to_string(), "fake".to_string());
        }

        // Local x/ping
        manager.send_frame("c1", r#"{"jsonrpc":"2.0","id":99,"method":"x/ping"}"#);
        let ping_line = rx.recv().await.unwrap();
        let ping_frame: Value = serde_json::from_str(&ping_line).unwrap();
        assert_eq!(ping_frame["channelId"], "c1");
        let ping_rpc: Value = serde_json::from_str(ping_frame["data"].as_str().unwrap()).unwrap();
        assert_eq!(ping_rpc["id"], 99);
        assert_eq!(ping_rpc["result"]["pong"], true);

        // Same client id=1 from two distinct channels
        manager.send_frame("c1", r#"{"jsonrpc":"2.0","id":1,"method":"session/list"}"#);
        manager.send_frame("c2", r#"{"jsonrpc":"2.0","id":1,"method":"session/list"}"#);

        let mut seen = HashSet::new();
        for _ in 0..2 {
            let raw = tokio::time::timeout(std::time::Duration::from_secs(3), rx.recv())
                .await
                .unwrap()
                .unwrap();
            let frame: Value = serde_json::from_str(&raw).unwrap();
            let ch = frame["channelId"].as_str().unwrap().to_string();
            let rpc: Value = serde_json::from_str(frame["data"].as_str().unwrap()).unwrap();
            assert_eq!(rpc["id"], 1);
            seen.insert(ch);
        }
        assert!(seen.contains("c1"));
        assert!(seen.contains("c2"));

        manager.close("c1");
        manager.disconnect();
    }
}
