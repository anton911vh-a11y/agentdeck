use axum::{
    extract::{Path as AxumPath, State},
    http::{HeaderMap, StatusCode},
    response::{Html, IntoResponse, Response},
    Json,
};
use serde_json::{json, Value};
use std::sync::Arc;

use crate::store::{
    constant_time_eq, now_ms, random_id, random_token, sha256_hex, GuestLinkRecord,
    GuestMessageRequest,
};
use crate::{api_error, authenticate, send_cmd, AppState};

pub const DEFAULT_GUEST_TTL_MS: u64 = 24 * 3600 * 1000; // 24 hours
pub const MAX_GUEST_TTL_MS: u64 = 24 * 3600 * 1000;
pub const MAX_GUEST_PENDING: usize = 20;
pub const MAX_GUEST_TEXT_CHARS: usize = 4_000;

/// Owner creates a 24-hour guest link for a room or thread.
pub async fn create_guest_link(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let user = match authenticate(&state, &headers) {
        Ok(u) => u,
        Err(resp) => return resp,
    };
    let room_id = body
        .get("roomId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let thread_id = body
        .get("threadId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    if room_id.is_none() && thread_id.is_none() {
        return api_error(
            StatusCode::BAD_REQUEST,
            "bad-request",
            "Specify roomId or threadId to share",
        );
    }

    let ttl_ms = body
        .get("ttlHours")
        .and_then(Value::as_u64)
        .map(|h| h.saturating_mul(3600 * 1000))
        .unwrap_or(DEFAULT_GUEST_TTL_MS)
        .clamp(60_000, MAX_GUEST_TTL_MS);

    let mut store = state.store.lock().unwrap();
    let default_label = if let Some(ref rid) = room_id {
        let Some(room) = store.data.rooms.iter().find(|r| &r.id == rid) else {
            return api_error(StatusCode::NOT_FOUND, "not-found", "Room not found");
        };
        if room.owner_id != user.id {
            return api_error(
                StatusCode::FORBIDDEN,
                "forbidden",
                "Only room owner can create a guest link",
            );
        }
        room.name.clone()
    } else {
        format!("Thread {}", thread_id.as_deref().unwrap_or(""))
    };

    // Generating a new link for the same target automatically revokes older links (per guest-links spec).
    for existing in &mut store.data.guest_links {
        if existing.owner_id == user.id
            && existing.room_id == room_id
            && existing.thread_id == thread_id
            && !existing.revoked
        {
            existing.revoked = true;
            existing.pending_requests.clear();
        }
    }

    let label = body
        .get("label")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&default_label)
        .to_string();
    let raw_token = format!("gl_{}", random_token());
    let now = now_ms();
    let expires_at_ms = now + ttl_ms;
    let id = random_id("glink");

    let record = GuestLinkRecord {
        id: id.clone(),
        token_hash: sha256_hex(&raw_token),
        owner_id: user.id,
        room_id: room_id.clone(),
        thread_id: thread_id.clone(),
        label: label.clone(),
        created_at_ms: now,
        expires_at_ms,
        revoked: false,
        pending_requests: Vec::new(),
        shared_messages: Vec::new(),
    };
    store.data.guest_links.push(record);
    if let Err(err) = store.save() {
        return api_error(StatusCode::INTERNAL_SERVER_ERROR, "internal", &err.to_string());
    }

    let url = format!("{}/guest/{}", state.public_url.trim_end_matches('/'), raw_token);
    (
        StatusCode::CREATED,
        Json(json!({
            "id": id,
            "token": raw_token,
            "url": url,
            "label": label,
            "roomId": room_id,
            "threadId": thread_id,
            "expiresAtMs": expires_at_ms,
        })),
    )
        .into_response()
}

pub async fn list_guest_links(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    let user = match authenticate(&state, &headers) {
        Ok(u) => u,
        Err(resp) => return resp,
    };
    let now = now_ms();
    let store = state.store.lock().unwrap();
    let links: Vec<Value> = store
        .data
        .guest_links
        .iter()
        .filter(|l| l.owner_id == user.id)
        .map(|l| {
            json!({
                "id": l.id,
                "label": l.label,
                "roomId": l.room_id,
                "threadId": l.thread_id,
                "createdAtMs": l.created_at_ms,
                "expiresAtMs": l.expires_at_ms,
                "active": !l.revoked && l.expires_at_ms > now,
                "revoked": l.revoked,
                "pendingCount": l.pending_requests.len(),
            })
        })
        .collect();
    Json(json!({ "links": links })).into_response()
}

/// Immediate "Stop sharing": revokes link and deletes all pending unapproved messages.
pub async fn revoke_guest_link(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    AxumPath(link_id): AxumPath<String>,
) -> Response {
    let user = match authenticate(&state, &headers) {
        Ok(u) => u,
        Err(resp) => return resp,
    };
    let mut store = state.store.lock().unwrap();
    let Some(link) = store
        .data
        .guest_links
        .iter_mut()
        .find(|l| l.id == link_id && l.owner_id == user.id)
    else {
        return api_error(StatusCode::NOT_FOUND, "not-found", "Guest link not found");
    };
    link.revoked = true;
    link.pending_requests.clear();
    if let Err(err) = store.save() {
        return api_error(StatusCode::INTERNAL_SERVER_ERROR, "internal", &err.to_string());
    }
    Json(json!({ "ok": true, "revoked": true })).into_response()
}

pub async fn list_guest_requests(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    AxumPath(link_id): AxumPath<String>,
) -> Response {
    let user = match authenticate(&state, &headers) {
        Ok(u) => u,
        Err(resp) => return resp,
    };
    let store = state.store.lock().unwrap();
    let Some(link) = store
        .data
        .guest_links
        .iter()
        .find(|l| l.id == link_id && l.owner_id == user.id)
    else {
        return api_error(StatusCode::NOT_FOUND, "not-found", "Guest link not found");
    };
    Json(json!({
        "linkId": link.id,
        "requests": link.pending_requests,
    }))
    .into_response()
}

/// Owner approves a pending guest message -> promotes it into the room/thread message stream.
pub async fn approve_guest_request(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    AxumPath((link_id, req_id)): AxumPath<(String, String)>,
) -> Response {
    let user = match authenticate(&state, &headers) {
        Ok(u) => u,
        Err(resp) => return resp,
    };
    let (approved, room_and_host) = {
        let mut store = state.store.lock().unwrap();
        let Some(link_idx) = store
            .data
            .guest_links
            .iter()
            .position(|l| l.id == link_id && l.owner_id == user.id)
        else {
            return api_error(StatusCode::NOT_FOUND, "not-found", "Guest link not found");
        };
        let Some(pos) = store.data.guest_links[link_idx]
            .pending_requests
            .iter()
            .position(|r| r.id == req_id)
        else {
            return api_error(StatusCode::NOT_FOUND, "not-found", "Pending request not found");
        };
        let req = store.data.guest_links[link_idx].pending_requests.remove(pos);
        let msg = json!({
            "id": random_id("msg"),
            "authorId": format!("guest:{}", req.id),
            "authorName": format!("{} (гость)", req.author_name),
            "authorRole": "guest",
            "kind": "user",
            "text": req.text,
            "approvedBy": user.id,
            "createdAt": now_ms(),
        });
        store.data.guest_links[link_idx].shared_messages.push(msg.clone());
        let room_id = store.data.guest_links[link_idx].room_id.clone();
        let room_host = room_id.and_then(|rid| {
            store
                .data
                .rooms
                .iter()
                .find(|r| r.id == rid)
                .map(|r| (r.id.clone(), r.host_id.clone()))
        });
        if let Err(err) = store.save() {
            return api_error(StatusCode::INTERNAL_SERVER_ERROR, "internal", &err.to_string());
        }
        (msg, room_host)
    };

    // Best-effort forward to online room host RoomSpace if tunnel is connected.
    if let Some((room_id, host_id)) = room_and_host {
        let _ = send_cmd(
            &state,
            &host_id,
            "rooms.messages.post",
            json!({
                "roomId": room_id,
                "authorId": approved["authorId"],
                "authorName": approved["authorName"],
                "authorRole": "guest",
                "kind": "user",
                "text": approved["text"],
            }),
        )
        .await;
    }

    Json(json!({ "ok": true, "message": approved })).into_response()
}

pub async fn dismiss_guest_request(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    AxumPath((link_id, req_id)): AxumPath<(String, String)>,
) -> Response {
    let user = match authenticate(&state, &headers) {
        Ok(u) => u,
        Err(resp) => return resp,
    };
    let mut store = state.store.lock().unwrap();
    let Some(link) = store
        .data
        .guest_links
        .iter_mut()
        .find(|l| l.id == link_id && l.owner_id == user.id)
    else {
        return api_error(StatusCode::NOT_FOUND, "not-found", "Guest link not found");
    };
    let before = link.pending_requests.len();
    link.pending_requests.retain(|r| r.id != req_id);
    if link.pending_requests.len() == before {
        return api_error(StatusCode::NOT_FOUND, "not-found", "Pending request not found");
    }
    if let Err(err) = store.save() {
        return api_error(StatusCode::INTERNAL_SERVER_ERROR, "internal", &err.to_string());
    }
    Json(json!({ "ok": true, "dismissed": req_id })).into_response()
}

/// Public capability-gated read-only view for guests (no account required; no diffs or filesystem access).
pub async fn guest_view_json(
    State(state): State<Arc<AppState>>,
    AxumPath(token): AxumPath<String>,
) -> Response {
    let token_hash = sha256_hex(token.trim());
    let now = now_ms();
    let meta = {
        let store = state.store.lock().unwrap();
        let Some(link) = store
            .data
            .guest_links
            .iter()
            .find(|l| !l.revoked && l.expires_at_ms > now && constant_time_eq(&l.token_hash, &token_hash))
        else {
            return api_error(
                StatusCode::FORBIDDEN,
                "invalid-guest-link",
                "Гостевая ссылка недействительна или истекла",
            );
        };
        let room_host = link.room_id.as_ref().and_then(|rid| {
            store
                .data
                .rooms
                .iter()
                .find(|r| &r.id == rid)
                .map(|r| (r.id.clone(), r.host_id.clone()))
        });
        (
            link.label.clone(),
            link.expires_at_ms,
            link.pending_requests.len(),
            link.shared_messages.clone(),
            room_host,
        )
    };

    let (label, expires_at_ms, pending_count, mut messages, room_host) = meta;
    if let Some((room_id, host_id)) = room_host {
        if let Ok(live) = send_cmd(
            &state,
            &host_id,
            "rooms.messages.list",
            json!({ "roomId": room_id, "limit": 100 }),
        )
        .await
        {
            if let Some(arr) = live.get("messages").and_then(Value::as_array) {
                messages = arr.clone();
            }
        }
    }

    Json(json!({
        "label": label,
        "messages": messages,
        "pendingCount": pending_count,
        "expiresAtMs": expires_at_ms,
        "restrictions": ["no-diffs", "no-filesystem", "no-approvals", "owner-moderated"],
    }))
    .into_response()
}

/// Guest submits a message -> queued for owner approval (`202 Accepted`), never runs immediately!
pub async fn guest_submit_message(
    State(state): State<Arc<AppState>>,
    AxumPath(token): AxumPath<String>,
    Json(body): Json<Value>,
) -> Response {
    let token_hash = sha256_hex(token.trim());
    let now = now_ms();
    let text = body
        .get("text")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if text.is_empty() || text.chars().count() > MAX_GUEST_TEXT_CHARS {
        return api_error(
            StatusCode::BAD_REQUEST,
            "bad-request",
            "Message text must be between 1 and 4000 characters",
        );
    }
    let author_name: String = body
        .get("authorName")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("Гость")
        .chars()
        .take(64)
        .collect();

    let mut store = state.store.lock().unwrap();
    let Some(link) = store
        .data
        .guest_links
        .iter_mut()
        .find(|l| !l.revoked && l.expires_at_ms > now && constant_time_eq(&l.token_hash, &token_hash))
    else {
        return api_error(
            StatusCode::FORBIDDEN,
            "invalid-guest-link",
            "Гостевая ссылка недействительна или истекла",
        );
    };
    if link.pending_requests.len() >= MAX_GUEST_PENDING {
        return api_error(
            StatusCode::TOO_MANY_REQUESTS,
            "queue-full",
            "Очередь сообщений ожидает одобрения владельца",
        );
    }
    let req = GuestMessageRequest {
        id: random_id("greq"),
        author_name,
        text: text.to_string(),
        created_at_ms: now,
    };
    let req_view = req.clone();
    link.pending_requests.push(req);
    if let Err(err) = store.save() {
        return api_error(StatusCode::INTERNAL_SERVER_ERROR, "internal", &err.to_string());
    }

    (
        StatusCode::ACCEPTED,
        Json(json!({
            "status": "pending_approval",
            "request": req_view,
            "message": "Сообщение отправлено на одобрение владельцу",
        })),
    )
        .into_response()
}

/// Self-contained browser page for guests (no login required).
pub async fn guest_html_page(AxumPath(_token): AxumPath<String>) -> impl IntoResponse {
    Html(
        r#"<!doctype html>
<html lang="ru">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>AgentDeck — Гостевой просмотр</title>
  <style>
    body{margin:0;font-family:system-ui,-apple-system,sans-serif;background:#0b1220;color:#e5e7eb}
    .wrap{max-width:780px;margin:0 auto;padding:20px;display:flex;flex-direction:column;min-height:100vh;box-sizing:border-box}
    .head{padding-bottom:12px;border-bottom:1px solid #1f2937;margin-bottom:12px}
    .feed{flex:1;display:flex;flex-direction:column;gap:8px;overflow:auto;margin-bottom:14px}
    .msg{background:#111827;border:1px solid #1f2937;border-radius:10px;padding:10px 12px;white-space:pre-wrap}
    .meta{font-size:12px;color:#9ca3af;margin-bottom:4px}
    form{display:flex;flex-direction:column;gap:8px;background:#111827;padding:12px;border-radius:10px;border:1px solid #1f2937}
    input,textarea{background:#0b1220;color:#e5e7eb;border:1px solid #374151;border-radius:8px;padding:8px;font:inherit}
    button{background:#2563eb;color:#fff;border:0;border-radius:8px;padding:9px 14px;font-weight:600;cursor:pointer}
    .note{font-size:12px;color:#9ca3af}
  </style>
</head>
<body>
  <div class="wrap">
    <div class="head"><h2 id="title" style="margin:0 0 4px">Загрузка…</h2><div class="note">Гостевой режим (только чтение + отправка с одобрения владельца)</div></div>
    <div id="feed" class="feed"></div>
    <form id="f">
      <input id="name" placeholder="Ваше имя" maxlength="64">
      <textarea id="text" rows="2" placeholder="Сообщение (появится после одобрения владельцем)…" required></textarea>
      <div style="display:flex;justify-content:space-between;align-items:center">
        <span id="status" class="note"></span>
        <button type="submit">Отправить запрос</button>
      </div>
    </form>
  </div>
  <script>
    const token = location.pathname.split('/').pop();
    async function load() {
      const r = await fetch('/v1/guest/' + encodeURIComponent(token));
      const d = await r.json();
      if (!r.ok) { document.getElementById('title').textContent = (d.error && d.error.message) || 'Ссылка недействительна'; return; }
      document.getElementById('title').textContent = d.label;
      const feed = document.getElementById('feed');
      feed.innerHTML = '';
      for (const m of (d.messages || [])) {
        const el = document.createElement('div'); el.className = 'msg';
        const meta = document.createElement('div'); meta.className = 'meta';
        meta.textContent = m.authorName || m.authorId || 'Участник';
        const body = document.createElement('div'); body.textContent = m.text || '';
        el.append(meta, body); feed.appendChild(el);
      }
    }
    document.getElementById('f').addEventListener('submit', async e => {
      e.preventDefault();
      const textEl = document.getElementById('text');
      const nameEl = document.getElementById('name');
      const st = document.getElementById('status');
      const r = await fetch('/v1/guest/' + encodeURIComponent(token) + '/messages', {
        method: 'POST', headers: {'content-type':'application/json'},
        body: JSON.stringify({ authorName: nameEl.value, text: textEl.value })
      });
      const d = await r.json();
      st.textContent = r.ok ? 'Отправлено на одобрение владельцу' : ((d.error && d.error.message) || 'Ошибка');
      if (r.ok) textEl.value = '';
    });
    load(); setInterval(load, 4000);
  </script>
</body>
</html>"#,
    )
}
