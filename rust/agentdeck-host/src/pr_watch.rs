use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::process::Command;
use tokio::sync::oneshot;

use crate::config::HostConfig;
use crate::exec::ExecManager;
use crate::git_ops::safe_slug;
use crate::proxy::OutTx;
use crate::tools::validate_cwd;

static WATCH_SEQ: AtomicU64 = AtomicU64::new(1);

pub const MAX_CONSECUTIVE_FAILURES: u32 = 8;
pub const MAX_AUTO_WAKES: u32 = 10;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PrEvaluation {
    pub number: u64,
    pub title: String,
    pub url: String,
    pub state: String,
    pub merge_state: String,
    pub review_decision: String,
    pub failing_checks: Vec<String>,
    pub pending_checks: Vec<String>,
    pub passing_checks: usize,
    pub terminal: bool,
    pub wake_reason: Option<String>,
}

/// Pure evaluator for `gh pr view --json ...` output.
pub fn evaluate_pr_snapshot(v: &Value) -> PrEvaluation {
    let number = v.get("number").and_then(Value::as_u64).unwrap_or(0);
    let title = v.get("title").and_then(Value::as_str).unwrap_or("").to_string();
    let url = v.get("url").and_then(Value::as_str).unwrap_or("").to_string();
    let state = v.get("state").and_then(Value::as_str).unwrap_or("OPEN").to_uppercase();
    let merge_state = v
        .get("mergeStateStatus")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_uppercase();
    let review_decision = v
        .get("reviewDecision")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_uppercase();

    let mut failing_checks = Vec::new();
    let mut pending_checks = Vec::new();
    let mut passing_checks = 0usize;

    if let Some(checks) = v.get("statusCheckRollup").and_then(Value::as_array) {
        for c in checks {
            let name = c
                .get("name")
                .or_else(|| c.get("context"))
                .and_then(Value::as_str)
                .unwrap_or("check")
                .to_string();
            let conclusion = c
                .get("conclusion")
                .or_else(|| c.get("state"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_uppercase();
            let status = c
                .get("status")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_uppercase();

            match conclusion.as_str() {
                "FAILURE" | "ERROR" | "TIMED_OUT" | "CANCELLED" | "ACTION_REQUIRED" => {
                    failing_checks.push(name);
                }
                "SUCCESS" | "NEUTRAL" | "SKIPPED" => {
                    passing_checks += 1;
                }
                _ => {
                    if status == "IN_PROGRESS" || status == "QUEUED" || status == "PENDING" || conclusion == "PENDING" {
                        pending_checks.push(name);
                    }
                }
            }
        }
    }

    let terminal = state == "MERGED" || state == "CLOSED";
    let wake_reason = if terminal {
        None
    } else if !failing_checks.is_empty() {
        Some(format!("CI checks failed: {}", failing_checks.join(", ")))
    } else if merge_state == "DIRTY" {
        Some("Pull request has merge conflicts (DIRTY)".to_string())
    } else if review_decision == "CHANGES_REQUESTED" {
        Some("Reviewer requested changes".to_string())
    } else {
        None
    };

    PrEvaluation {
        number,
        title,
        url,
        state,
        merge_state,
        review_decision,
        failing_checks,
        pending_checks,
        passing_checks,
        terminal,
        wake_reason,
    }
}

async fn gh_out(cwd: &Path, args: &[&str]) -> Result<String, String> {
    let out = tokio::time::timeout(
        Duration::from_secs(25),
        Command::new("gh").args(args).current_dir(cwd).output(),
    )
    .await
    .map_err(|_| "gh CLI timed out".to_string())?
    .map_err(|e| format!("Failed to invoke gh CLI: {e}"))?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(if stderr.is_empty() {
            "gh command failed".to_string()
        } else {
            stderr
        });
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

pub async fn create_pull_request(
    cwd_raw: &str,
    allowed_roots: &[String],
    title: &str,
    body: Option<&str>,
    base: Option<&str>,
    draft: bool,
) -> Result<Value, String> {
    let cwd = validate_cwd(cwd_raw, allowed_roots)?;
    let clean_title = title.trim();
    if clean_title.is_empty() {
        return Err("PR title cannot be empty".to_string());
    }
    let clean_body = body.unwrap_or("");
    let mut args = vec!["pr", "create", "--title", clean_title, "--body", clean_body];
    if draft {
        args.push("--draft");
    }
    let base_clean;
    if let Some(b) = base.map(str::trim).filter(|s| !s.is_empty()) {
        base_clean = safe_slug(b)?;
        args.push("--base");
        args.push(&base_clean);
    }
    let url = gh_out(&cwd, &args).await?;
    Ok(json!({
        "url": url.lines().last().unwrap_or(&url),
        "title": clean_title,
        "draft": draft,
    }))
}

pub async fn fetch_pr_evaluation(cwd: &Path, pr: Option<&str>) -> Result<PrEvaluation, String> {
    let fields = "number,title,url,state,mergeStateStatus,statusCheckRollup,reviewDecision";
    let mut args = vec!["pr", "view"];
    let pr_clean;
    if let Some(p) = pr.map(str::trim).filter(|s| !s.is_empty()) {
        pr_clean = safe_slug(p)?;
        args.push(&pr_clean);
    }
    args.extend(["--json", fields]);
    let raw = gh_out(cwd, &args).await?;
    let val: Value = serde_json::from_str(&raw).map_err(|e| format!("Invalid gh JSON: {e}"))?;
    Ok(evaluate_pr_snapshot(&val))
}

pub async fn pr_status(cwd_raw: &str, allowed_roots: &[String], pr: Option<&str>) -> Result<Value, String> {
    let cwd = validate_cwd(cwd_raw, allowed_roots)?;
    let eval = fetch_pr_evaluation(&cwd, pr).await?;
    serde_json::to_value(eval).map_err(|e| e.to_string())
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WatchInfo {
    pub id: String,
    pub cwd: String,
    pub pr: String,
    pub agent_id: String,
    pub wakes: u32,
    pub status: String,
}

struct WatchEntry {
    info: WatchInfo,
    stop_tx: Option<oneshot::Sender<()>>,
}

pub struct PrWatchManager {
    out: OutTx,
    entries: Arc<Mutex<HashMap<String, WatchEntry>>>,
}

impl PrWatchManager {
    pub fn new(out: OutTx) -> Self {
        Self {
            out,
            entries: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub fn start(
        &self,
        cfg: &HostConfig,
        exec: Arc<ExecManager>,
        payload: &Value,
    ) -> Result<Value, String> {
        let cwd_raw = payload
            .get("cwd")
            .and_then(Value::as_str)
            .ok_or_else(|| "Missing cwd".to_string())?;
        let cwd = validate_cwd(cwd_raw, &cfg.allowed_workspaces)?;
        let pr = payload
            .get("pr")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        if !pr.is_empty() {
            let _ = safe_slug(&pr)?;
        }
        let agent_id = payload
            .get("agentId")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .ok_or_else(|| "Missing agentId".to_string())?
            .to_string();
        let model = payload
            .get("model")
            .and_then(Value::as_str)
            .map(str::to_string);
        let interval_secs = payload
            .get("intervalSecs")
            .and_then(Value::as_u64)
            .unwrap_or(120)
            .clamp(15, 600);

        let id = format!("prw_{}", WATCH_SEQ.fetch_add(1, Ordering::Relaxed));
        let info = WatchInfo {
            id: id.clone(),
            cwd: cwd.to_string_lossy().to_string(),
            pr: pr.clone(),
            agent_id: agent_id.clone(),
            wakes: 0,
            status: "watching".to_string(),
        };
        let (stop_tx, mut stop_rx) = oneshot::channel::<()>();
        self.entries.lock().unwrap().insert(
            id.clone(),
            WatchEntry {
                info: info.clone(),
                stop_tx: Some(stop_tx),
            },
        );

        let out = self.out.clone();
        let entries = self.entries.clone();
        let cfg_clone = cfg.clone();
        let wid = id.clone();

        tokio::spawn(async move {
            let mut ticker = tokio::time::interval(Duration::from_secs(interval_secs));
            let mut failures = 0u32;
            let mut wakes = 0u32;
            let mut last_wake_sig = String::new();

            loop {
                tokio::select! {
                    _ = &mut stop_rx => break,
                    _ = ticker.tick() => {
                        let pr_arg = if pr.is_empty() { None } else { Some(pr.as_str()) };
                        match fetch_pr_evaluation(&cwd, pr_arg).await {
                            Ok(eval) => {
                                failures = 0;
                                if eval.terminal {
                                    let _ = out.send(serde_json::to_string(&json!({
                                        "type": "event",
                                        "topic": "pr.settled",
                                        "payload": { "watchId": wid, "state": eval.state, "url": eval.url }
                                    })).unwrap_or_default());
                                    break;
                                }
                                if let Some(reason) = eval.wake_reason.clone() {
                                    if reason != last_wake_sig {
                                        last_wake_sig = reason.clone();
                                        wakes += 1;
                                        if let Some(entry) = entries.lock().unwrap().get_mut(&wid) {
                                            entry.info.wakes = wakes;
                                        }
                                        let fix_prompt = format!(
                                            "Watched PR #{} ({}) needs attention: {}.\nInspect failing checks/conflicts with `gh pr checks` or `git status`, fix the issue, run tests, and push the fix.",
                                            eval.number, eval.url, reason
                                        );
                                        let mut task_req = json!({
                                            "agentId": agent_id,
                                            "cwd": cwd.to_string_lossy(),
                                            "prompt": fix_prompt,
                                        });
                                        if let Some(ref m) = model {
                                            task_req["model"] = Value::String(m.clone());
                                        }
                                        let task_res = exec.create(&cfg_clone, &task_req).ok();
                                        let _ = out.send(serde_json::to_string(&json!({
                                            "type": "event",
                                            "topic": "pr.wake",
                                            "payload": {
                                                "watchId": wid,
                                                "pr": eval.number,
                                                "url": eval.url,
                                                "reason": reason,
                                                "wakes": wakes,
                                                "task": task_res,
                                            }
                                        })).unwrap_or_default());
                                        if wakes >= MAX_AUTO_WAKES {
                                            break;
                                        }
                                    }
                                } else {
                                    // Reset signature once checks go green again.
                                    last_wake_sig.clear();
                                }
                            }
                            Err(_) => {
                                failures += 1;
                                if failures >= MAX_CONSECUTIVE_FAILURES {
                                    break;
                                }
                            }
                        }
                    }
                }
            }
            entries.lock().unwrap().remove(&wid);
        });

        serde_json::to_value(info).map_err(|e| e.to_string())
    }

    pub fn list(&self) -> Value {
        let items: Vec<WatchInfo> = self
            .entries
            .lock()
            .unwrap()
            .values()
            .map(|e| e.info.clone())
            .collect();
        json!({ "watches": items })
    }

    pub fn stop(&self, watch_id: &str) -> Result<Value, String> {
        let Some(mut entry) = self.entries.lock().unwrap().remove(watch_id) else {
            return Err("PR watch not found".to_string());
        };
        if let Some(tx) = entry.stop_tx.take() {
            let _ = tx.send(());
        }
        Ok(json!({ "ok": true, "watchId": watch_id }))
    }

    pub fn stop_all(&self) {
        let all = std::mem::take(&mut *self.entries.lock().unwrap());
        for (_, mut e) in all {
            if let Some(tx) = e.stop_tx.take() {
                let _ = tx.send(());
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn evaluates_pr_checks_conflicts_reviews_and_terminal_states() {
        let failing = json!({
            "number": 42,
            "title": "Add Rust proxy",
            "url": "https://github.com/org/repo/pull/42",
            "state": "OPEN",
            "mergeStateStatus": "BLOCKED",
            "reviewDecision": "APPROVED",
            "statusCheckRollup": [
                { "name": "ci / build", "conclusion": "SUCCESS" },
                { "name": "ci / unit-test", "conclusion": "FAILURE" },
                { "name": "ci / lint", "status": "IN_PROGRESS" }
            ]
        });
        let eval = evaluate_pr_snapshot(&failing);
        assert!(!eval.terminal);
        assert_eq!(eval.passing_checks, 1);
        assert_eq!(eval.failing_checks, vec!["ci / unit-test"]);
        assert_eq!(eval.pending_checks, vec!["ci / lint"]);
        assert!(eval.wake_reason.unwrap().contains("ci / unit-test"));

        let merged = json!({
            "number": 42,
            "state": "MERGED",
            "statusCheckRollup": [{ "name": "ci / unit-test", "conclusion": "FAILURE" }]
        });
        let eval_merged = evaluate_pr_snapshot(&merged);
        assert!(eval_merged.terminal);
        assert!(eval_merged.wake_reason.is_none());
    }
}
