use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};
use tokio::process::Command;

use crate::tools::validate_cwd;

const MAX_DIFF_BYTES: usize = 96_000;

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

pub fn safe_slug(raw: &str) -> Result<String, String> {
    let mut slug = String::new();
    for ch in raw.trim().chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' || ch == '-' || ch == '.' {
            slug.push(ch);
        } else if (ch == ' ' || ch == '/') && !slug.ends_with('-') && !slug.is_empty() {
            slug.push('-');
        }
    }
    let trimmed = slug.trim_matches(|c| c == '.' || c == '-').to_string();
    if trimmed.is_empty() || trimmed.len() > 64 || trimmed.contains("..") {
        return Err("Invalid identifier slug".to_string());
    }
    Ok(trimmed)
}

async fn git_out(cwd: &Path, args: &[&str], extra_env: &[(&str, &Path)]) -> Result<String, String> {
    let mut cmd = Command::new("git");
    cmd.args(args).current_dir(cwd);
    for (k, v) in extra_env {
        cmd.env(k, v);
    }
    let out = cmd
        .output()
        .await
        .map_err(|e| format!("Failed to invoke git: {e}"))?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
        return Err(if !stderr.is_empty() { stderr } else { stdout });
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim_end().to_string())
}

/// Captures the entire working directory (including untracked non-ignored files)
/// into a Git tree object using a temporary `GIT_INDEX_FILE` so the user's index is untouched.
async fn snapshot_working_tree(cwd: &Path) -> Result<String, String> {
    let git_index_rel = git_out(cwd, &["rev-parse", "--git-path", "index"], &[]).await?;
    let real_index = cwd.join(git_index_rel.trim());
    let tmp_index = std::env::temp_dir().join(format!(
        "ad_git_idx_{}_{}",
        std::process::id(),
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos()
    ));
    if real_index.is_file() {
        let _ = fs::copy(&real_index, &tmp_index);
    }
    let env_pair = [("GIT_INDEX_FILE", tmp_index.as_path())];
    let add_res = git_out(cwd, &["add", "-A"], &env_pair).await;
    let tree_res = match add_res {
        Ok(_) => git_out(cwd, &["write-tree"], &env_pair).await,
        Err(e) => Err(e),
    };
    let _ = fs::remove_file(&tmp_index);
    tree_res.map(|s| s.trim().to_string())
}

pub async fn create_checkpoint(
    cwd_raw: &str,
    allowed_roots: &[String],
    session_id: &str,
    label: Option<&str>,
) -> Result<Value, String> {
    let cwd = validate_cwd(cwd_raw, allowed_roots)?;
    let slug = safe_slug(session_id)?;
    let tree_oid = snapshot_working_tree(&cwd).await?;
    let head_oid = git_out(&cwd, &["rev-parse", "--verify", "HEAD"], &[])
        .await
        .ok()
        .map(|s| s.trim().to_string());

    let msg = label
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("checkpoint");
    let commit_oid = if let Some(ref parent) = head_oid {
        git_out(&cwd, &["commit-tree", &tree_oid, "-p", parent, "-m", msg], &[]).await?
    } else {
        git_out(&cwd, &["commit-tree", &tree_oid, "-m", msg], &[]).await?
    }
    .trim()
    .to_string();

    let prefix = format!("refs/agentdeck/checkpoints/{slug}/");
    let existing = git_out(
        &cwd,
        &["for-each-ref", "--format=%(refname:short)", &prefix],
        &[],
    )
    .await
    .unwrap_or_default();
    let mut max_seq: u64 = 0;
    for line in existing.lines() {
        if let Some(tail) = line.rsplit('/').next() {
            if let Ok(n) = tail.parse::<u64>() {
                max_seq = max_seq.max(n);
            }
        }
    }
    let seq = max_seq + 1;
    let ref_name = format!("{prefix}{seq:04}");
    git_out(&cwd, &["update-ref", &ref_name, &commit_oid], &[]).await?;

    Ok(json!({
        "sessionId": slug,
        "seq": seq,
        "oid": commit_oid,
        "treeOid": tree_oid,
        "refName": ref_name,
        "label": msg,
        "createdAt": now_secs(),
    }))
}

pub async fn list_checkpoints(
    cwd_raw: &str,
    allowed_roots: &[String],
    session_id: &str,
) -> Result<Value, String> {
    let cwd = validate_cwd(cwd_raw, allowed_roots)?;
    let slug = safe_slug(session_id)?;
    let prefix = format!("refs/agentdeck/checkpoints/{slug}/");
    let raw = git_out(
        &cwd,
        &[
            "for-each-ref",
            "--sort=refname",
            "--format=%(refname)|%(objectname)|%(creatordate:unix)|%(subject)",
            &prefix,
        ],
        &[],
    )
    .await
    .unwrap_or_default();

    let mut items = Vec::new();
    for line in raw.lines() {
        if line.trim().is_empty() {
            continue;
        }
        let parts: Vec<&str> = line.splitn(4, '|').collect();
        if parts.len() < 4 {
            continue;
        }
        let tail = parts[0].rsplit('/').next().unwrap_or("");
        items.push(json!({
            "refName": parts[0],
            "name": tail,
            "oid": parts[1],
            "createdAt": parts[2].parse::<u64>().unwrap_or(0),
            "label": parts[3],
        }));
    }
    Ok(json!({ "sessionId": slug, "checkpoints": items }))
}

pub async fn turn_diff(
    cwd_raw: &str,
    allowed_roots: &[String],
    from_oid: &str,
    to_oid: Option<&str>,
) -> Result<Value, String> {
    let cwd = validate_cwd(cwd_raw, allowed_roots)?;
    let from_clean = safe_slug(from_oid)?;
    let target_to = match to_oid.map(str::trim).filter(|s| !s.is_empty()) {
        Some(explicit) => safe_slug(explicit)?,
        None => snapshot_working_tree(&cwd).await?,
    };

    let stat = git_out(&cwd, &["diff", "--stat", &from_clean, &target_to], &[]).await?;
    let name_status = git_out(&cwd, &["diff", "--name-status", &from_clean, &target_to], &[]).await?;
    let mut diff = git_out(&cwd, &["diff", &from_clean, &target_to], &[]).await?;
    let truncated = diff.len() > MAX_DIFF_BYTES;
    if truncated {
        let mut end = MAX_DIFF_BYTES;
        while !diff.is_char_boundary(end) {
            end -= 1;
        }
        diff.truncate(end);
    }
    let files: Vec<Value> = name_status
        .lines()
        .filter_map(|l| {
            let mut it = l.split_whitespace();
            let status = it.next()?;
            let path = it.next()?;
            Some(json!({ "status": status, "path": path }))
        })
        .collect();

    Ok(json!({
        "fromOid": from_clean,
        "toOid": target_to,
        "stat": stat,
        "files": files,
        "diff": diff,
        "truncated": truncated,
    }))
}

pub async fn rollback_checkpoint(
    cwd_raw: &str,
    allowed_roots: &[String],
    session_id: &str,
    target_oid: &str,
) -> Result<Value, String> {
    let cwd = validate_cwd(cwd_raw, allowed_roots)?;
    let slug = safe_slug(session_id)?;
    let target = safe_slug(target_oid)?;
    let target_tree = git_out(&cwd, &["rev-parse", "--verify", &format!("{target}^{{tree}}")], &[])
        .await
        .map_err(|_| format!("Checkpoint '{target}' not found"))?;
    let target_tree = target_tree.trim();

    // Save a pre-rollback backup ref before modifying workspace files.
    let current_tree = snapshot_working_tree(&cwd).await?;
    let backup_commit = git_out(&cwd, &["commit-tree", &current_tree, "-m", "pre-rollback"], &[])
        .await?
        .trim()
        .to_string();
    let backup_ref = format!("refs/agentdeck/checkpoints/{slug}/pre-rollback");
    git_out(&cwd, &["update-ref", &backup_ref, &backup_commit], &[]).await?;

    // Find files added since target_tree (excluding ignored files such as .env or node_modules).
    let added = git_out(
        &cwd,
        &["diff", "--name-only", "--diff-filter=A", target_tree, &current_tree],
        &[],
    )
    .await
    .unwrap_or_default();

    // Restore files from target_tree into working directory.
    git_out(&cwd, &["read-tree", target_tree], &[]).await?;
    git_out(&cwd, &["checkout-index", "-a", "-f"], &[]).await?;

    for rel in added.lines() {
        let trimmed = rel.trim();
        if trimmed.is_empty() || trimmed.contains("..") {
            continue;
        }
        let candidate = cwd.join(trimmed);
        if candidate.starts_with(&cwd) && candidate.is_file() {
            let _ = fs::remove_file(&candidate);
        }
    }

    // Re-align git index with HEAD (if branch has commits) while keeping restored working files.
    let _ = git_out(&cwd, &["reset", "--mixed", "HEAD"], &[]).await;

    Ok(json!({
        "ok": true,
        "restoredOid": target,
        "backupRef": backup_ref,
        "backupOid": backup_commit,
    }))
}

pub fn parse_worktree_porcelain(raw: &str) -> Vec<Value> {
    let mut list = Vec::new();
    let mut path = String::new();
    let mut head = String::new();
    let mut branch: Option<String> = None;
    let mut detached = false;

    let flush = |list: &mut Vec<Value>,
                 path: &mut String,
                 head: &mut String,
                 branch: &mut Option<String>,
                 detached: &mut bool| {
        if !path.is_empty() {
            list.push(json!({
                "path": std::mem::take(path),
                "head": std::mem::take(head),
                "branch": branch.take(),
                "detached": *detached,
            }));
            *detached = false;
        }
    };

    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            flush(&mut list, &mut path, &mut head, &mut branch, &mut detached);
        } else if let Some(p) = trimmed.strip_prefix("worktree ") {
            flush(&mut list, &mut path, &mut head, &mut branch, &mut detached);
            path = p.to_string();
        } else if let Some(h) = trimmed.strip_prefix("HEAD ") {
            head = h.to_string();
        } else if let Some(b) = trimmed.strip_prefix("branch ") {
            branch = Some(b.trim_start_matches("refs/heads/").to_string());
        } else if trimmed == "detached" {
            detached = true;
        }
    }
    flush(&mut list, &mut path, &mut head, &mut branch, &mut detached);
    list
}

pub async fn list_worktrees(cwd_raw: &str, allowed_roots: &[String]) -> Result<Value, String> {
    let cwd = validate_cwd(cwd_raw, allowed_roots)?;
    let out = git_out(&cwd, &["worktree", "list", "--porcelain"], &[]).await?;
    Ok(json!({ "worktrees": parse_worktree_porcelain(&out) }))
}

pub async fn create_worktree(
    home: &Path,
    cwd_raw: &str,
    allowed_roots: &mut Vec<String>,
    name: &str,
    base_branch: Option<&str>,
) -> Result<Value, String> {
    let cwd = validate_cwd(cwd_raw, allowed_roots)?;
    let slug = safe_slug(name)?;
    let repo_name = cwd
        .file_name()
        .and_then(|s| s.to_str())
        .and_then(|s| safe_slug(s).ok())
        .unwrap_or_else(|| "repo".to_string());
    let wt_root = home.join("worktrees");
    fs::create_dir_all(&wt_root).map_err(|e| e.to_string())?;
    let wt_path = wt_root.join(format!("{repo_name}-{slug}"));
    let branch_name = format!("agentdeck/{slug}");
    let wt_str = wt_path.to_string_lossy().to_string();

    let mut args = vec!["worktree", "add", "-B", &branch_name, &wt_str];
    let base_clean;
    if let Some(base) = base_branch.map(str::trim).filter(|s| !s.is_empty()) {
        base_clean = safe_slug(base)?;
        args.push(&base_clean);
    }
    git_out(&cwd, &args, &[]).await?;

    let canon_root = fs::canonicalize(&wt_root)
        .unwrap_or_else(|_| wt_root.clone())
        .to_string_lossy()
        .to_string();
    if !allowed_roots.contains(&canon_root) {
        allowed_roots.push(canon_root);
    }
    let head = git_out(&wt_path, &["rev-parse", "HEAD"], &[])
        .await
        .unwrap_or_default();

    Ok(json!({
        "path": fs::canonicalize(&wt_path).unwrap_or(wt_path).to_string_lossy().to_string(),
        "branch": branch_name,
        "head": head.trim(),
    }))
}

pub async fn remove_worktree(
    home: &Path,
    cwd_raw: &str,
    allowed_roots: &[String],
    worktree_path: &str,
) -> Result<Value, String> {
    let cwd = validate_cwd(cwd_raw, allowed_roots)?;
    let wt_root = fs::canonicalize(home.join("worktrees"))
        .map_err(|_| "No managed worktrees directory found".to_string())?;
    let target: PathBuf = fs::canonicalize(worktree_path)
        .map_err(|_| "Worktree path does not exist".to_string())?;
    if !target.starts_with(&wt_root) {
        return Err("Refusing to remove worktree outside managed worktrees root".to_string());
    }
    let target_str = target.to_string_lossy().to_string();
    git_out(&cwd, &["worktree", "remove", "--force", &target_str], &[]).await?;
    Ok(json!({ "ok": true, "removed": target_str }))
}

pub async fn git_commit(
    cwd_raw: &str,
    allowed_roots: &[String],
    message: &str,
    add_all: bool,
) -> Result<Value, String> {
    let cwd = validate_cwd(cwd_raw, allowed_roots)?;
    let msg = message.trim();
    if msg.is_empty() {
        return Err("Commit message cannot be empty".to_string());
    }
    if add_all {
        git_out(&cwd, &["add", "-A"], &[]).await?;
    }
    git_out(&cwd, &["commit", "-m", msg], &[]).await?;
    let oid = git_out(&cwd, &["rev-parse", "HEAD"], &[]).await?;
    let branch = git_out(&cwd, &["branch", "--show-current"], &[])
        .await
        .unwrap_or_default();
    Ok(json!({
        "oid": oid.trim(),
        "branch": branch.trim(),
        "message": msg,
    }))
}

pub async fn git_push(
    cwd_raw: &str,
    allowed_roots: &[String],
    remote: Option<&str>,
    branch: Option<&str>,
    set_upstream: bool,
) -> Result<Value, String> {
    let cwd = validate_cwd(cwd_raw, allowed_roots)?;
    let remote_name = safe_slug(remote.unwrap_or("origin"))?;
    let branch_name = match branch.map(str::trim).filter(|s| !s.is_empty()) {
        Some(b) => safe_slug(b)?,
        None => {
            let cur = git_out(&cwd, &["branch", "--show-current"], &[]).await?;
            if cur.trim().is_empty() {
                return Err("Cannot determine current branch for push".to_string());
            }
            cur.trim().to_string()
        }
    };
    let mut args = vec!["push"];
    if set_upstream {
        args.push("-u");
    }
    args.push(&remote_name);
    args.push(&branch_name);
    let output = git_out(&cwd, &args, &[]).await?;
    Ok(json!({
        "ok": true,
        "remote": remote_name,
        "branch": branch_name,
        "output": output,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn hidden_checkpoints_turn_diff_rollback_and_worktree_lifecycle() {
        let base = std::env::temp_dir().join(format!("ad_git_ops_{}_{}", std::process::id(), now_secs()));
        let repo = base.join("repo");
        let home = base.join("home");
        fs::create_dir_all(&repo).unwrap();
        fs::create_dir_all(&home).unwrap();

        git_out(&repo, &["init"], &[]).await.unwrap();
        git_out(&repo, &["config", "user.email", "test@agentdeck.local"], &[]).await.unwrap();
        git_out(&repo, &["config", "user.name", "AgentDeck Test"], &[]).await.unwrap();

        fs::write(repo.join("app.txt"), "v1\n").unwrap();
        let mut roots = vec![fs::canonicalize(&repo).unwrap().to_string_lossy().to_string()];
        let repo_str = roots[0].clone();

        let first_commit = git_commit(&repo_str, &roots, "initial commit", true).await.unwrap();
        let head_before = first_commit["oid"].as_str().unwrap().to_string();

        // Checkpoint 1 (baseline)
        let cp1 = create_checkpoint(&repo_str, &roots, "sess_1", Some("turn-0")).await.unwrap();
        let oid1 = cp1["oid"].as_str().unwrap().to_string();

        // Agent modifies app.txt and creates extra.txt without committing
        fs::write(repo.join("app.txt"), "v2-by-agent\n").unwrap();
        fs::write(repo.join("extra.txt"), "new-file\n").unwrap();

        // Checkpoint 2 (after turn) — user branch HEAD must NOT move!
        let cp2 = create_checkpoint(&repo_str, &roots, "sess_1", Some("turn-1")).await.unwrap();
        let oid2 = cp2["oid"].as_str().unwrap().to_string();
        let head_after = git_out(&repo, &["rev-parse", "HEAD"], &[]).await.unwrap();
        assert_eq!(head_before, head_after.trim(), "hidden checkpoint must never add commits to branch");

        // Turn diff shows exact files changed in turn 1
        let diff = turn_diff(&repo_str, &roots, &oid1, Some(&oid2)).await.unwrap();
        assert!(diff["diff"].as_str().unwrap().contains("v2-by-agent"));
        assert_eq!(diff["files"].as_array().unwrap().len(), 2);

        // Rollback to checkpoint 1 restores app.txt and deletes extra.txt
        rollback_checkpoint(&repo_str, &roots, "sess_1", &oid1).await.unwrap();
        assert_eq!(fs::read_to_string(repo.join("app.txt")).unwrap(), "v1\n");
        assert!(!repo.join("extra.txt").exists());

        // Worktree isolation
        let wt = create_worktree(&home, &repo_str, &mut roots, "feat-auth", None).await.unwrap();
        let wt_path = wt["path"].as_str().unwrap().to_string();
        assert_eq!(wt["branch"], "agentdeck/feat-auth");
        let wts = list_worktrees(&repo_str, &roots).await.unwrap();
        assert!(wts["worktrees"].as_array().unwrap().len() >= 2);
        remove_worktree(&home, &repo_str, &roots, &wt_path).await.unwrap();

        let _ = fs::remove_dir_all(&base);
    }
}
