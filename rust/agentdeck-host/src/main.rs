mod acp;
mod chats;
mod config;
mod exec;
mod git_ops;
mod handoff;
mod ports;
mod pr_watch;
mod protocol;
mod proxy;
mod registry;
mod room_space;
mod tools;

use anyhow::{anyhow, bail, Context, Result};
use clap::{Parser, Subcommand};
use futures_util::{SinkExt, StreamExt};
use http::header::{HeaderValue, AUTHORIZATION};
use serde_json::{json, Value};
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::{client::IntoClientRequest, Message};
use url::Url;

use crate::acp::AcpManager;
use crate::config::{agentdeck_home, default_workspaces, load_config, save_config, HostConfig};
use crate::exec::ExecManager;
use crate::git_ops::{
    create_checkpoint, create_worktree, git_commit, git_push, list_checkpoints, list_worktrees,
    remove_worktree, rollback_checkpoint, turn_diff,
};
use crate::handoff::handoff_from_payload;
use crate::ports::{discover_listening_ports, is_valid_preview_port};
use crate::pr_watch::{create_pull_request, pr_status, PrWatchManager};
use crate::protocol::{
    now_iso_utc_approx, ui_mount_for, CmdResultFrame, HelloFrame, HostInfo, PairingClaimRequest,
    PairingClaimResponse, PairingHostLite, PongFrame, CONTRACT_VERSION, HOST_ID_HEADER,
    VERSION_HEADER,
};
use crate::proxy::LocalProxy;
use crate::registry::{add_agent, merge_agents, remove_agent};
use crate::room_space::RoomSpace;
use crate::tools::{browse_workspaces, git_summary, read_host_logs, validate_workspace_roots};

const HEARTBEAT_INTERVAL: Duration = Duration::from_secs(25);
const IDLE_TIMEOUT: Duration = Duration::from_secs(75);
const MAX_BACKOFF: Duration = Duration::from_secs(30);

#[derive(Parser)]
#[command(name = "agentdeck-host", about = "AgentDeck Host daemon (Rust)")]
struct Cli {
    #[command(subcommand)]
    command: Commands,
}

#[derive(Subcommand)]
enum Commands {
    /// Pair this computer with a Relay server using a one-time pairing code.
    Pair {
        code: String,
        #[arg(long)]
        relay: String,
        #[arg(long)]
        name: Option<String>,
    },
    /// Run the outbound WSS tunnel daemon using ~/.agentdeck/config.json.
    Run,
    /// Show the current host config summary without exposing the host token.
    Status,
    /// Discover installed AI agents on this computer.
    Rescan,
    /// Run diagnostics against config, Relay health, and discovered agents.
    Doctor,
}

fn platform_name() -> String {
    format!("{}-{}", std::env::consts::OS, std::env::consts::ARCH)
}

async fn host_info(cfg: &HostConfig) -> HostInfo {
    let agents = merge_agents(cfg).await;
    HostInfo {
        name: cfg.host_name.clone(),
        platform: platform_name(),
        version: cfg.version.clone(),
        agents,
        allowed_workspaces: cfg.allowed_workspaces.clone(),
    }
}

fn normalize_origin(raw: &str) -> Result<String> {
    let parsed = Url::parse(raw.trim()).with_context(|| format!("Invalid relay URL: {raw}"))?;
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        bail!("Relay URL must use http:// or https://");
    }
    let mut origin = format!(
        "{}://{}",
        parsed.scheme(),
        parsed.host_str().context("Missing host")?
    );
    if let Some(port) = parsed.port() {
        origin.push_str(&format!(":{port}"));
    }
    Ok(origin)
}

fn tunnel_url(relay_url: &str) -> Result<Url> {
    let mut url = Url::parse(relay_url)?.join("/v1/tunnel")?;
    let ws_scheme = if url.scheme() == "https" { "wss" } else { "ws" };
    url.set_scheme(ws_scheme)
        .map_err(|_| anyhow!("Failed to convert relay URL to WebSocket scheme"))?;
    Ok(url)
}

async fn cmd_pair(code: String, relay: String, name: Option<String>) -> Result<()> {
    let origin = normalize_origin(&relay)?;
    let host_name = name
        .filter(|n| !n.trim().is_empty())
        .or_else(|| std::env::var("HOSTNAME").ok())
        .unwrap_or_else(|| "AgentDeck-Host-Rust".to_string());
    let version = env!("CARGO_PKG_VERSION").to_string();
    let workspaces = default_workspaces();
    let discovered = registry::discover_agents(&workspaces).await;

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(20))
        .build()?;
    let req_body = PairingClaimRequest {
        code: code.trim().to_string(),
        host: PairingHostLite {
            name: host_name.clone(),
            platform: platform_name(),
            version: version.clone(),
            agents: discovered,
        },
    };
    let resp = client
        .post(format!("{origin}/v1/pairing/claim"))
        .json(&req_body)
        .send()
        .await
        .context("Failed to reach Relay pairing endpoint")?;
    if !resp.status().is_success() {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        bail!("Pairing failed (HTTP {status}): {body}");
    }
    let claimed: PairingClaimResponse = resp.json().await?;
    let home = agentdeck_home();
    let cfg = HostConfig {
        relay_url: claimed.public_url,
        host_id: claimed.host_id.clone(),
        host_token: claimed.host_token,
        host_name,
        version,
        allowed_workspaces: workspaces,
        agents: Vec::new(),
        paired_at: now_iso_utc_approx(),
    };
    save_config(&home, &cfg)?;
    println!(
        "Paired host {} for owner {} ({})",
        cfg.host_id, claimed.owner.display_name, claimed.owner.id
    );
    Ok(())
}

async fn cmd_rescan() -> Result<()> {
    let home = agentdeck_home();
    let roots = load_config(&home)?
        .map(|c| c.allowed_workspaces)
        .unwrap_or_else(default_workspaces);
    let agents = registry::discover_agents(&roots).await;
    if agents.is_empty() {
        println!("No built-in agents found in PATH.");
    } else {
        for a in agents {
            println!(
                "- {} ({}) [{}] {}",
                a.name,
                a.id,
                a.kind,
                a.version.unwrap_or_default()
            );
        }
    }
    Ok(())
}

async fn cmd_doctor() -> Result<()> {
    let home = agentdeck_home();
    println!("home:     {}", home.display());
    println!("platform: {}", platform_name());
    let Some(cfg) = load_config(&home)? else {
        println!("config:   MISSING (run `pair` first)");
        return Ok(());
    };
    println!("config:   OK ({})", cfg.host_id);
    println!("relay:    {}", cfg.relay_url);
    println!("roots:    {}", cfg.allowed_workspaces.len());

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .build()?;
    let health_url = format!("{}/v1/healthz", cfg.relay_url.trim_end_matches('/'));
    match client.get(&health_url).send().await {
        Ok(resp) if resp.status().is_success() => {
            println!("healthz:  OK (HTTP {})", resp.status().as_u16());
        }
        Ok(resp) => println!("healthz:  WARN (HTTP {})", resp.status().as_u16()),
        Err(err) => println!("healthz:  FAIL ({err})"),
    }

    let agents = merge_agents(&cfg).await;
    println!("agents:   {} found", agents.len());
    for a in agents {
        println!(
            "  - {} ({}) [{}] {}",
            a.name,
            a.id,
            a.kind,
            a.version.unwrap_or_default()
        );
    }
    Ok(())
}

async fn handle_command(
    home: &Path,
    cfg: &mut HostConfig,
    proxy: &LocalProxy,
    exec: &Arc<ExecManager>,
    pr_watch: &PrWatchManager,
    id: String,
    cmd: &str,
    payload: &Value,
) -> CmdResultFrame {
    if cmd.starts_with("rooms.") {
        let room_id = payload.get("roomId").and_then(Value::as_str).unwrap_or("");
        let space = match RoomSpace::open(home, room_id) {
            Ok(s) => s,
            Err((code, msg)) => return CmdResultFrame::err(id, code, msg),
        };
        return match space.dispatch(cmd, payload) {
            Ok(res) => CmdResultFrame::ok(id, res),
            Err((code, msg)) => CmdResultFrame::err(id, code, msg),
        };
    }

    match cmd {
        "host.info" => match serde_json::to_value(host_info(cfg).await) {
            Ok(payload) => CmdResultFrame::ok(id, payload),
            Err(err) => CmdResultFrame::err(id, "internal", err.to_string()),
        },
        "agents.list" | "agents.rescan" => {
            let agents = merge_agents(cfg).await;
            CmdResultFrame::ok(id, json!({ "agents": agents }))
        }
        "agents.add" => match add_agent(home, cfg, payload).await {
            Ok(res) => CmdResultFrame::ok(id, res),
            Err((code, msg)) => CmdResultFrame::err(id, code, msg),
        },
        "agents.remove" => {
            let agent_id = payload.get("agentId").and_then(Value::as_str).unwrap_or("");
            match remove_agent(home, cfg, agent_id) {
                Ok(res) => CmdResultFrame::ok(id, res),
                Err((code, msg)) => CmdResultFrame::err(id, code, msg),
            }
        }
        "workspaces.list" => {
            CmdResultFrame::ok(id, json!({ "allowedWorkspaces": cfg.allowed_workspaces }))
        }
        "workspaces.update" => match validate_workspace_roots(&payload["allowedWorkspaces"]) {
            Ok(next) => {
                cfg.allowed_workspaces = next.clone();
                if let Err(err) = save_config(home, cfg) {
                    return CmdResultFrame::err(id, "internal", err.to_string());
                }
                CmdResultFrame::ok(id, json!({ "allowedWorkspaces": next }))
            }
            Err(msg) => CmdResultFrame::err(id, "bad-request", msg),
        },
        "workspaces.browse" => {
            let requested = payload.get("path").and_then(Value::as_str);
            match browse_workspaces(&cfg.allowed_workspaces, requested) {
                Ok(res) => CmdResultFrame::ok(id, res),
                Err(msg) => CmdResultFrame::err(id, "bad-request", msg),
            }
        }
        "host.logs" => {
            let lines = payload.get("lines").and_then(Value::as_u64).unwrap_or(200) as usize;
            let data = read_host_logs(home, lines, &[cfg.host_token.as_str()]);
            CmdResultFrame::ok(id, data)
        }
        "git.summary" => {
            let cwd = payload.get("cwd").and_then(Value::as_str).unwrap_or("");
            match git_summary(cwd, &cfg.allowed_workspaces).await {
                Ok(res) => CmdResultFrame::ok(id, res),
                Err(msg) => CmdResultFrame::err(id, "bad-request", msg),
            }
        }
        "ports.list" => {
            let allowed = proxy.list_allowed_ports();
            let ports = discover_listening_ports(&allowed).await;
            CmdResultFrame::ok(id, json!({ "ports": ports, "allowedPorts": allowed }))
        }
        "ports.open" => {
            let port = payload.get("port").and_then(Value::as_u64).unwrap_or(0) as u16;
            if !is_valid_preview_port(port) {
                return CmdResultFrame::err(id, "bad-request", "Port must be between 1024 and 65535");
            }
            proxy.allow_port(port);
            CmdResultFrame::ok(id, json!({
                "ok": true,
                "port": port,
                "previewUrl": format!("http://localhost:{port}"),
                "allowedPorts": proxy.list_allowed_ports(),
            }))
        }
        "ports.close" => {
            let port = payload.get("port").and_then(Value::as_u64).unwrap_or(0) as u16;
            proxy.disallow_port(port);
            CmdResultFrame::ok(id, json!({
                "ok": true,
                "port": port,
                "allowedPorts": proxy.list_allowed_ports(),
            }))
        }
        "git.worktree.list" => {
            let cwd = payload.get("cwd").and_then(Value::as_str).unwrap_or("");
            match list_worktrees(cwd, &cfg.allowed_workspaces).await {
                Ok(res) => CmdResultFrame::ok(id, res),
                Err(msg) => CmdResultFrame::err(id, "bad-request", msg),
            }
        }
        "git.worktree.create" => {
            let cwd = payload.get("cwd").and_then(Value::as_str).unwrap_or("");
            let name = payload.get("name").and_then(Value::as_str).unwrap_or("");
            let base = payload.get("baseBranch").and_then(Value::as_str);
            match create_worktree(home, cwd, &mut cfg.allowed_workspaces, name, base).await {
                Ok(res) => {
                    let _ = save_config(home, cfg);
                    CmdResultFrame::ok(id, res)
                }
                Err(msg) => CmdResultFrame::err(id, "bad-request", msg),
            }
        }
        "git.worktree.remove" => {
            let cwd = payload.get("cwd").and_then(Value::as_str).unwrap_or("");
            let wt_path = payload.get("worktreePath").and_then(Value::as_str).unwrap_or("");
            match remove_worktree(home, cwd, &cfg.allowed_workspaces, wt_path).await {
                Ok(res) => CmdResultFrame::ok(id, res),
                Err(msg) => CmdResultFrame::err(id, "bad-request", msg),
            }
        }
        "git.checkpoint.create" => {
            let cwd = payload.get("cwd").and_then(Value::as_str).unwrap_or("");
            let session_id = payload.get("sessionId").and_then(Value::as_str).unwrap_or("default");
            let label = payload.get("label").and_then(Value::as_str);
            match create_checkpoint(cwd, &cfg.allowed_workspaces, session_id, label).await {
                Ok(res) => CmdResultFrame::ok(id, res),
                Err(msg) => CmdResultFrame::err(id, "bad-request", msg),
            }
        }
        "git.checkpoint.list" => {
            let cwd = payload.get("cwd").and_then(Value::as_str).unwrap_or("");
            let session_id = payload.get("sessionId").and_then(Value::as_str).unwrap_or("default");
            match list_checkpoints(cwd, &cfg.allowed_workspaces, session_id).await {
                Ok(res) => CmdResultFrame::ok(id, res),
                Err(msg) => CmdResultFrame::err(id, "bad-request", msg),
            }
        }
        "git.checkpoint.diff" => {
            let cwd = payload.get("cwd").and_then(Value::as_str).unwrap_or("");
            let from_oid = payload.get("fromOid").and_then(Value::as_str).unwrap_or("");
            let to_oid = payload.get("toOid").and_then(Value::as_str);
            match turn_diff(cwd, &cfg.allowed_workspaces, from_oid, to_oid).await {
                Ok(res) => CmdResultFrame::ok(id, res),
                Err(msg) => CmdResultFrame::err(id, "bad-request", msg),
            }
        }
        "git.checkpoint.rollback" => {
            let cwd = payload.get("cwd").and_then(Value::as_str).unwrap_or("");
            let session_id = payload.get("sessionId").and_then(Value::as_str).unwrap_or("default");
            let target_oid = payload.get("targetOid").and_then(Value::as_str).unwrap_or("");
            match rollback_checkpoint(cwd, &cfg.allowed_workspaces, session_id, target_oid).await {
                Ok(res) => CmdResultFrame::ok(id, res),
                Err(msg) => CmdResultFrame::err(id, "bad-request", msg),
            }
        }
        "git.commit" => {
            let cwd = payload.get("cwd").and_then(Value::as_str).unwrap_or("");
            let message = payload.get("message").and_then(Value::as_str).unwrap_or("");
            let add_all = payload.get("addAll").and_then(Value::as_bool).unwrap_or(true);
            match git_commit(cwd, &cfg.allowed_workspaces, message, add_all).await {
                Ok(res) => CmdResultFrame::ok(id, res),
                Err(msg) => CmdResultFrame::err(id, "bad-request", msg),
            }
        }
        "git.push" => {
            let cwd = payload.get("cwd").and_then(Value::as_str).unwrap_or("");
            let remote = payload.get("remote").and_then(Value::as_str);
            let branch = payload.get("branch").and_then(Value::as_str);
            let set_upstream = payload.get("setUpstream").and_then(Value::as_bool).unwrap_or(false);
            match git_push(cwd, &cfg.allowed_workspaces, remote, branch, set_upstream).await {
                Ok(res) => CmdResultFrame::ok(id, res),
                Err(msg) => CmdResultFrame::err(id, "bad-request", msg),
            }
        }
        "git.pr.create" => {
            let cwd = payload.get("cwd").and_then(Value::as_str).unwrap_or("");
            let title = payload.get("title").and_then(Value::as_str).unwrap_or("");
            let body = payload.get("body").and_then(Value::as_str);
            let base = payload.get("base").and_then(Value::as_str);
            let draft = payload.get("draft").and_then(Value::as_bool).unwrap_or(false);
            match create_pull_request(cwd, &cfg.allowed_workspaces, title, body, base, draft).await {
                Ok(res) => CmdResultFrame::ok(id, res),
                Err(msg) => CmdResultFrame::err(id, "agent-error", msg),
            }
        }
        "git.pr.status" => {
            let cwd = payload.get("cwd").and_then(Value::as_str).unwrap_or("");
            let pr = payload.get("pr").and_then(Value::as_str);
            match pr_status(cwd, &cfg.allowed_workspaces, pr).await {
                Ok(res) => CmdResultFrame::ok(id, res),
                Err(msg) => CmdResultFrame::err(id, "agent-error", msg),
            }
        }
        "git.pr.watch.start" => match pr_watch.start(cfg, exec.clone(), payload) {
            Ok(res) => CmdResultFrame::ok(id, res),
            Err(msg) => CmdResultFrame::err(id, "bad-request", msg),
        },
        "git.pr.watch.list" => CmdResultFrame::ok(id, pr_watch.list()),
        "git.pr.watch.stop" => {
            let watch_id = payload.get("watchId").and_then(Value::as_str).unwrap_or("");
            match pr_watch.stop(watch_id) {
                Ok(res) => CmdResultFrame::ok(id, res),
                Err(msg) => CmdResultFrame::err(id, "not-found", msg),
            }
        }
        "chats.handoff" => match handoff_from_payload(payload) {
            Ok(pkt) => {
                let run_now = payload.get("run").and_then(Value::as_bool).unwrap_or(false);
                if run_now {
                    let mut req = json!({
                        "agentId": pkt.to_agent,
                        "prompt": pkt.handoff_prompt,
                    });
                    if let Some(cwd) = payload.get("cwd").and_then(Value::as_str) {
                        req["cwd"] = Value::String(cwd.to_string());
                    }
                    if let Some(model) = payload.get("model").and_then(Value::as_str) {
                        req["model"] = Value::String(model.to_string());
                    }
                    match exec.create(cfg, &req) {
                        Ok(task) => CmdResultFrame::ok(id, json!({ "handoff": pkt, "task": task })),
                        Err((code, msg)) => CmdResultFrame::err(id, code, msg),
                    }
                } else {
                    match serde_json::to_value(pkt) {
                        Ok(v) => CmdResultFrame::ok(id, v),
                        Err(e) => CmdResultFrame::err(id, "internal", e.to_string()),
                    }
                }
            }
            Err(msg) => CmdResultFrame::err(id, "bad-request", msg),
        },
        "task.create" => match exec.create(cfg, payload) {
            Ok(res) => CmdResultFrame::ok(id, res),
            Err((code, msg)) => CmdResultFrame::err(id, code, msg),
        },
        "task.cancel" => {
            let task_id = payload.get("taskId").and_then(Value::as_str).unwrap_or("");
            match exec.cancel(task_id) {
                Ok(res) => CmdResultFrame::ok(id, res),
                Err((code, msg)) => CmdResultFrame::err(id, code, msg),
            }
        }
        _ => CmdResultFrame::err(id, "not-implemented", format!("Command '{cmd}' is not implemented in Rust host-agent")),
    }
}

async fn run_once(home: &Path, cfg: &mut HostConfig) -> Result<()> {
    let url = tunnel_url(&cfg.relay_url)?;
    let mut request = url.as_str().into_client_request()?;
    let headers = request.headers_mut();
    headers.insert(
        AUTHORIZATION,
        HeaderValue::from_str(&format!("Bearer {}", cfg.host_token))?,
    );
    headers.insert(HOST_ID_HEADER, HeaderValue::from_str(&cfg.host_id)?);
    headers.insert(
        VERSION_HEADER,
        HeaderValue::from_str(&CONTRACT_VERSION.to_string())?,
    );

    let (ws, _) = tokio_tungstenite::connect_async(request)
        .await
        .with_context(|| format!("Failed to connect tunnel to {url}"))?;
    let (mut write, mut read) = ws.split();

    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<String>();
    let proxy = LocalProxy::new(out_tx.clone());
    let exec = Arc::new(ExecManager::new(out_tx.clone()));
    let pr_watch = PrWatchManager::new(out_tx.clone());
    let acp = AcpManager::new(out_tx.clone());

    let hello = HelloFrame {
        kind: "hello",
        host_id: cfg.host_id.clone(),
        version: cfg.version.clone(),
        host: host_info(cfg).await,
    };
    let _ = out_tx.send(serde_json::to_string(&hello)?);

    let mut last_activity = Instant::now();
    let mut heartbeat = tokio::time::interval(HEARTBEAT_INTERVAL);
    heartbeat.tick().await;
    let expected_mount = ui_mount_for(&cfg.host_id);
    let mut online = false;

    let run_result: Result<()> = loop {
        tokio::select! {
            outgoing = out_rx.recv() => {
                if let Some(text) = outgoing {
                    if let Err(err) = write.send(Message::Text(text)).await {
                        break Err(err.into());
                    }
                }
            }
            _ = heartbeat.tick() => {
                if last_activity.elapsed() > IDLE_TIMEOUT {
                    break Err(anyhow!("Tunnel idle timeout"));
                }
                if let Err(err) = write.send(Message::Ping(Vec::new())).await {
                    break Err(err.into());
                }
            }
            next = read.next() => {
                let Some(msg) = next else {
                    break Ok(());
                };
                match msg {
                    Ok(Message::Text(text)) => {
                        last_activity = Instant::now();
                        let Ok(frame) = serde_json::from_str::<Value>(&text) else { continue; };
                        let frame_type = frame.get("type").and_then(Value::as_str).unwrap_or("");
                        match frame_type {
                            "hello-ok" => {
                                let mount = frame.get("uiMountBase").and_then(Value::as_str).unwrap_or("");
                                if mount != expected_mount {
                                    break Err(anyhow!("Unexpected uiMountBase from Relay: {mount}"));
                                }
                                if !online {
                                    online = true;
                                    eprintln!("Relay tunnel online (hostId={})", cfg.host_id);
                                }
                            }
                            "ping" => {
                                let t = frame.get("t").and_then(Value::as_u64).unwrap_or(0);
                                let pong = PongFrame { kind: "pong", t };
                                if let Ok(line) = serde_json::to_string(&pong) {
                                    let _ = out_tx.send(line);
                                }
                            }
                            "cmd" => {
                                let id = frame.get("id").and_then(Value::as_str).unwrap_or("").to_string();
                                let cmd = frame.get("cmd").and_then(Value::as_str).unwrap_or("");
                                let payload = frame.get("payload").unwrap_or(&Value::Null);
                                let result = handle_command(home, cfg, &proxy, &exec, &pr_watch, id, cmd, payload).await;
                                if let Ok(line) = serde_json::to_string(&result) {
                                    let _ = out_tx.send(line);
                                }
                            }
                            "http.open" | "http.data" | "http.end" | "http.abort"
                            | "ws.open" | "ws.frame" | "ws.close" => {
                                proxy.handle(frame_type, &frame);
                            }
                            "acp.open" => {
                                let channel_id = frame.get("channelId").and_then(Value::as_str).unwrap_or("");
                                let agent_id = frame.get("agentId").and_then(Value::as_str).unwrap_or("");
                                acp.open(cfg, agent_id, channel_id).await;
                            }
                            "acp.frame" => {
                                let channel_id = frame.get("channelId").and_then(Value::as_str).unwrap_or("");
                                let data = frame.get("data").and_then(Value::as_str).unwrap_or("");
                                acp.send_frame(channel_id, data);
                            }
                            "acp.close" => {
                                let channel_id = frame.get("channelId").and_then(Value::as_str).unwrap_or("");
                                acp.close(channel_id);
                            }
                            _ => {}
                        }
                    }
                    Ok(Message::Ping(data)) => {
                        last_activity = Instant::now();
                        let _ = write.send(Message::Pong(data)).await;
                    }
                    Ok(Message::Pong(_)) => {
                        last_activity = Instant::now();
                    }
                    Ok(Message::Close(_)) => break Ok(()),
                    Ok(Message::Binary(_) | Message::Frame(_)) => {}
                    Err(err) => break Err(err.into()),
                }
            }
        }
    };

    proxy.disconnect();
    exec.stop_all();
    pr_watch.stop_all();
    acp.disconnect();
    run_result
}

async fn cmd_run() -> Result<()> {
    let home = agentdeck_home();
    let mut cfg = load_config(&home)?
        .ok_or_else(|| anyhow!("No config found at {}/config.json. Run `pair` first.", home.display()))?;
    let mut attempt: u32 = 0;

    loop {
        let started = Instant::now();
        let result = tokio::select! {
            res = run_once(&home, &mut cfg) => res,
            _ = tokio::signal::ctrl_c() => {
                eprintln!("Shutting down...");
                return Ok(());
            }
        };
        if let Err(err) = result {
            eprintln!("Tunnel disconnected: {err:#}");
        }
        if started.elapsed() > Duration::from_secs(30) {
            attempt = 0;
        }
        attempt = attempt.saturating_add(1);
        let delay = Duration::from_secs(2u64.saturating_pow(attempt.min(5))).min(MAX_BACKOFF);
        eprintln!("Reconnecting in {}s...", delay.as_secs());
        tokio::select! {
            _ = tokio::time::sleep(delay) => {}
            _ = tokio::signal::ctrl_c() => return Ok(()),
        }
    }
}

#[tokio::main]
async fn main() -> Result<()> {
    let cli = Cli::parse();
    match cli.command {
        Commands::Pair { code, relay, name } => cmd_pair(code, relay, name).await,
        Commands::Run => cmd_run().await,
        Commands::Rescan => cmd_rescan().await,
        Commands::Doctor => cmd_doctor().await,
        Commands::Status => {
            let home = agentdeck_home();
            match load_config(&home)? {
                Some(cfg) => {
                    println!("home:   {}", home.display());
                    println!("relay:  {}", cfg.relay_url);
                    println!("hostId: {}", cfg.host_id);
                    println!("name:   {}", cfg.host_name);
                    println!("roots:  {}", cfg.allowed_workspaces.join(", "));
                }
                None => println!("Not paired ({}/config.json not found)", home.display()),
            }
            Ok(())
        }
    }
}
