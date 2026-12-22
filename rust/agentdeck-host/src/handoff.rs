use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

pub const DEFAULT_HANDOFF_TOKEN_CAP: usize = 16_000;
pub const MIN_HANDOFF_TOKEN_CAP: usize = 1_024;
pub const MAX_HANDOFF_TOKEN_CAP: usize = 64_000;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HandoffTurn {
    pub role: String,
    pub text: String,
    #[serde(default)]
    pub tool_outcomes: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HandoffPacket {
    pub from_agent: String,
    pub to_agent: String,
    pub handoff_prompt: String,
    pub included_turns: usize,
    pub omitted_turns: usize,
    pub estimated_tokens: usize,
    pub token_cap: usize,
}

/// Conservative token estimate (~1 token per 3 UTF-8 bytes; safe for code + Russian + English).
pub fn estimate_tokens(text: &str) -> usize {
    text.len().div_ceil(3).max(1)
}

fn truncate_chars(text: &str, max_chars: usize) -> String {
    let count = text.chars().count();
    if count <= max_chars {
        return text.to_string();
    }
    let head: String = text.chars().take(max_chars.saturating_sub(1)).collect();
    format!("{head}…")
}

/// Extracts sanitized `HandoffTurn`s from raw chat messages, stripping heavy thinking traces
/// and keeping only concise tool outcomes.
pub fn extract_turns_from_json(messages: &[Value]) -> Vec<HandoffTurn> {
    let mut out = Vec::new();
    for msg in messages {
        let role = msg.get("role").and_then(Value::as_str).unwrap_or("").trim();
        if role != "user" && role != "assistant" && role != "tool" {
            continue;
        }
        // Intentionally skip `thinking` / reasoning traces and raw image blobs per portable-handoff spec.
        let text = msg
            .get("text")
            .or_else(|| msg.get("content"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        let mut tool_outcomes = Vec::new();
        if let Some(tools) = msg.get("tools").and_then(Value::as_array) {
            for t in tools.iter().take(8) {
                let name = t.get("name").and_then(Value::as_str).unwrap_or("tool");
                let status = t.get("status").and_then(Value::as_str).unwrap_or("done");
                let title = t.get("title").or_else(|| t.get("input")).and_then(Value::as_str).unwrap_or("");
                let short_title = truncate_chars(title.trim(), 120);
                if short_title.is_empty() {
                    tool_outcomes.push(format!("{name} [{status}]"));
                } else {
                    tool_outcomes.push(format!("{name} [{status}]: {short_title}"));
                }
            }
        }
        if text.is_empty() && tool_outcomes.is_empty() {
            continue;
        }
        out.push(HandoffTurn {
            role: role.to_string(),
            text,
            tool_outcomes,
        });
    }
    out
}

fn format_turn(turn: &HandoffTurn, max_chars: usize) -> String {
    let tag = match turn.role.as_str() {
        "user" => "User",
        "assistant" => "Assistant",
        _ => "Activity",
    };
    let mut block = String::new();
    if !turn.text.is_empty() {
        block.push_str(&format!("{tag}: {}", truncate_chars(&turn.text, max_chars)));
    }
    if !turn.tool_outcomes.is_empty() {
        if !block.is_empty() {
            block.push('\n');
        }
        block.push_str(&format!("Tools: {}", turn.tool_outcomes.join("; ")));
    }
    block
}

/// Builds a token-budgeted portable handoff prompt when switching providers mid-thread.
/// Never truncates `new_prompt`; prioritizes original user goal + newest turns.
pub fn build_handoff_packet(
    from_agent: &str,
    to_agent: &str,
    turns: &[HandoffTurn],
    new_prompt: &str,
    requested_cap: Option<usize>,
) -> HandoffPacket {
    let token_cap = requested_cap
        .unwrap_or(DEFAULT_HANDOFF_TOKEN_CAP)
        .clamp(MIN_HANDOFF_TOKEN_CAP, MAX_HANDOFF_TOKEN_CAP);

    let clean_prompt = new_prompt.trim();
    if turns.is_empty() {
        let estimated = estimate_tokens(clean_prompt);
        return HandoffPacket {
            from_agent: from_agent.to_string(),
            to_agent: to_agent.to_string(),
            handoff_prompt: clean_prompt.to_string(),
            included_turns: 0,
            omitted_turns: 0,
            estimated_tokens: estimated,
            token_cap,
        };
    }

    let header_overhead = 160;
    let prompt_tokens = estimate_tokens(clean_prompt);
    let history_budget = token_cap.saturating_sub(prompt_tokens + header_overhead);

    let first_user_idx = turns.iter().position(|t| t.role == "user").unwrap_or(0);
    let mut selected_indices: Vec<usize> = Vec::new();
    let mut formatted_by_idx: std::collections::BTreeMap<usize, String> = std::collections::BTreeMap::new();
    let mut used_tokens = 0usize;

    // 1) Pin the original request so the new agent always knows the root goal.
    let first_formatted = format_turn(&turns[first_user_idx], 4_000);
    let first_cost = estimate_tokens(&first_formatted);
    if first_cost <= history_budget {
        used_tokens += first_cost;
        selected_indices.push(first_user_idx);
        formatted_by_idx.insert(first_user_idx, first_formatted);
    }

    // 2) Pack newest turns backwards until budget is reached.
    for idx in (0..turns.len()).rev() {
        if idx == first_user_idx {
            continue;
        }
        let formatted = format_turn(&turns[idx], 4_000);
        let cost = estimate_tokens(&formatted);
        if used_tokens + cost > history_budget {
            break;
        }
        used_tokens += cost;
        selected_indices.push(idx);
        formatted_by_idx.insert(idx, formatted);
    }

    let included_turns = formatted_by_idx.len();
    let omitted_turns = turns.len().saturating_sub(included_turns);

    let mut sections = Vec::new();
    sections.push(format!(
        "<portable_handoff from=\"{from_agent}\" to=\"{to_agent}\" included_turns=\"{included_turns}\" omitted_turns=\"{omitted_turns}\">"
    ));
    let mut prev_idx: Option<usize> = None;
    for (&idx, block) in &formatted_by_idx {
        if let Some(prev) = prev_idx {
            if idx > prev + 1 {
                sections.push(format!("[... {} earlier turn(s) omitted ...]", idx - prev - 1));
            }
        }
        sections.push(block.clone());
        prev_idx = Some(idx);
    }
    sections.push("</portable_handoff>".to_string());
    if !clean_prompt.is_empty() {
        sections.push(clean_prompt.to_string());
    }

    let handoff_prompt = sections.join("\n\n");
    let estimated_tokens = estimate_tokens(&handoff_prompt);

    HandoffPacket {
        from_agent: from_agent.to_string(),
        to_agent: to_agent.to_string(),
        handoff_prompt,
        included_turns,
        omitted_turns,
        estimated_tokens,
        token_cap,
    }
}

pub fn handoff_from_payload(payload: &Value) -> Result<HandoffPacket, String> {
    let from_agent = payload
        .get("fromAgent")
        .and_then(Value::as_str)
        .unwrap_or("previous-agent");
    let to_agent = payload
        .get("toAgent")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| "Missing toAgent".to_string())?;
    let new_prompt = payload
        .get("prompt")
        .and_then(Value::as_str)
        .unwrap_or("");
    let cap = payload
        .get("tokenCap")
        .and_then(Value::as_u64)
        .map(|n| n as usize);

    let messages_val: Vec<Value> = if let Some(arr) = payload.get("messages").and_then(Value::as_array) {
        arr.clone()
    } else if let (Some(source), Some(chat_id)) = (
        payload.get("source").and_then(Value::as_str),
        payload.get("chatId").and_then(Value::as_str),
    ) {
        crate::chats::handle_local_chat_rpc(source, "x/chats/open", &json!({ "chatId": chat_id }))
            .and_then(|v| v.get("messages").and_then(Value::as_array).cloned())
            .unwrap_or_default()
    } else {
        Vec::new()
    };

    let turns = extract_turns_from_json(&messages_val);
    Ok(build_handoff_packet(from_agent, to_agent, &turns, new_prompt, cap))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn short_history_transfers_intact_and_strips_thinking() {
        let msgs = vec![
            json!({ "role": "user", "text": "Design auth module" }),
            json!({
                "role": "assistant",
                "text": "Created JWT service.",
                "thinking": "VERY LONG INTERNAL REASONING THAT MUST NOT LEAK",
                "tools": [{ "name": "write_file", "status": "completed", "title": "src/auth.rs" }]
            }),
        ];
        let turns = extract_turns_from_json(&msgs);
        let pkt = build_handoff_packet("claude", "codex", &turns, "Now write unit tests", Some(4096));
        assert_eq!(pkt.included_turns, 2);
        assert_eq!(pkt.omitted_turns, 0);
        assert!(pkt.handoff_prompt.contains("Design auth module"));
        assert!(pkt.handoff_prompt.contains("write_file [completed]: src/auth.rs"));
        assert!(pkt.handoff_prompt.contains("Now write unit tests"));
        assert!(!pkt.handoff_prompt.contains("VERY LONG INTERNAL REASONING"));
    }

    #[test]
    fn long_history_preserves_original_request_newest_turns_and_full_new_prompt() {
        let mut turns = Vec::new();
        turns.push(HandoffTurn {
            role: "user".into(),
            text: "ROOT GOAL: migrate billing service to Rust".into(),
            tool_outcomes: vec![],
        });
        for i in 1..40 {
            turns.push(HandoffTurn {
                role: if i % 2 == 0 { "user".into() } else { "assistant".into() },
                text: format!("Intermediate turn #{i}: {}", "x".repeat(300)),
                tool_outcomes: vec![],
            });
        }
        let new_prompt = "FINAL PROMPT: fix failing invoice rounding test without touching schema";
        let pkt = build_handoff_packet("dsh", "codex", &turns, new_prompt, Some(1024));
        assert!(pkt.omitted_turns > 0);
        assert!(pkt.handoff_prompt.contains("ROOT GOAL: migrate billing service to Rust"));
        assert!(pkt.handoff_prompt.contains("Turn #39") || pkt.handoff_prompt.contains("Intermediate turn #39"));
        assert!(pkt.handoff_prompt.ends_with(new_prompt));
    }
}
