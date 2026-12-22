use base64::{engine::general_purpose::STANDARD as B64, Engine};
use futures_util::{SinkExt, StreamExt};
use http::{header::HeaderName, HeaderMap, HeaderValue, Method};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::{client::IntoClientRequest, Message};

pub type OutTx = mpsc::UnboundedSender<String>;

struct HttpPending {
    body_tx: mpsc::UnboundedSender<Vec<u8>>,
    abort_tx: tokio::sync::oneshot::Sender<()>,
}

struct WsPending {
    tx: mpsc::UnboundedSender<Message>,
}

/// Loopback-only HTTP & WebSocket reverse-proxy mirroring `apps/host-agent/src/localProxy.ts`.
pub struct LocalProxy {
    out: OutTx,
    client: reqwest::Client,
    allowed_ports: Arc<Mutex<HashSet<u16>>>,
    http_streams: Arc<Mutex<HashMap<String, HttpPending>>>,
    ws_streams: Arc<Mutex<HashMap<String, WsPending>>>,
}

fn parse_local_target(frame: &Value) -> Result<(u16, String, Vec<(String, String)>), String> {
    let headers_obj = frame
        .get("headers")
        .and_then(Value::as_object)
        .ok_or_else(|| "Missing headers".to_string())?;
    let mut port: u16 = 0;
    let mut headers = Vec::new();
    for (name, val) in headers_obj {
        let s = val.as_str().unwrap_or("");
        if name.eq_ignore_ascii_case("x-agentdeck-port") {
            port = s.parse::<u16>().unwrap_or(0);
        } else {
            headers.push((name.to_ascii_lowercase(), s.to_string()));
        }
    }
    if port == 0 {
        return Err("Invalid loopback port".to_string());
    }
    let path = frame
        .get("path")
        .and_then(Value::as_str)
        .ok_or_else(|| "Invalid proxy path".to_string())?;
    if !path.starts_with('/')
        || path.starts_with("//")
        || path.starts_with("/\\")
        || path.contains('#')
        || path.bytes().any(|b| !(0x21..=0x7e).contains(&b))
    {
        return Err("Invalid proxy path".to_string());
    }
    Ok((port, path.to_string(), headers))
}

fn send_json(tx: &OutTx, value: Value) {
    if let Ok(line) = serde_json::to_string(&value) {
        let _ = tx.send(line);
    }
}

impl LocalProxy {
    pub fn new(out: OutTx) -> Self {
        let client = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(30))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .expect("reqwest client");
        Self {
            out,
            client,
            allowed_ports: Arc::new(Mutex::new(HashSet::new())),
            http_streams: Arc::new(Mutex::new(HashMap::new())),
            ws_streams: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub fn allow_port(&self, port: u16) {
        self.allowed_ports.lock().unwrap().insert(port);
    }

    pub fn disallow_port(&self, port: u16) {
        self.allowed_ports.lock().unwrap().remove(&port);
    }

    pub fn list_allowed_ports(&self) -> Vec<u16> {
        let mut ports: Vec<u16> = self.allowed_ports.lock().unwrap().iter().copied().collect();
        ports.sort_unstable();
        ports
    }

    fn is_port_allowed(&self, port: u16) -> bool {
        let guard = self.allowed_ports.lock().unwrap();
        // When no ports have been explicitly registered, deny all loopback proxy access.
        guard.contains(&port)
    }

    pub fn disconnect(&self) {
        let http = std::mem::take(&mut *self.http_streams.lock().unwrap());
        for (_, pending) in http {
            let _ = pending.abort_tx.send(());
        }
        let ws = std::mem::take(&mut *self.ws_streams.lock().unwrap());
        for (_, pending) in ws {
            let _ = pending.tx.send(Message::Close(None));
        }
    }

    pub fn handle(&self, frame_type: &str, frame: &Value) {
        match frame_type {
            "http.open" => self.open_http(frame),
            "http.data" => {
                if let (Some(id), Some(data)) = (
                    frame.get("streamId").and_then(Value::as_str),
                    frame.get("data").and_then(Value::as_str),
                ) {
                    if let Ok(bytes) = B64.decode(data) {
                        if let Some(pending) = self.http_streams.lock().unwrap().get(id) {
                            let _ = pending.body_tx.send(bytes);
                        }
                    }
                }
            }
            "http.end" => {
                if let Some(id) = frame.get("streamId").and_then(Value::as_str) {
                    if let Some(pending) = self.http_streams.lock().unwrap().get(id) {
                        // Empty chunk signals end-of-body? Better: drop sender by taking only body_tx.
                        // Close stream cleanly in http task when channel closes on remove/end.
                        let _ = pending.body_tx.send(Vec::new());
                    }
                }
            }
            "http.abort" => {
                if let Some(id) = frame.get("streamId").and_then(Value::as_str) {
                    if let Some(pending) = self.http_streams.lock().unwrap().remove(id) {
                        let _ = pending.abort_tx.send(());
                    }
                }
            }
            "ws.open" => self.open_ws(frame),
            "ws.frame" => {
                if let (Some(id), Some(data)) = (
                    frame.get("streamId").and_then(Value::as_str),
                    frame.get("data").and_then(Value::as_str),
                ) {
                    let opcode = frame.get("opcode").and_then(Value::as_str).unwrap_or("text");
                    if let Ok(bytes) = B64.decode(data) {
                        let msg = if opcode == "binary" {
                            Message::Binary(bytes)
                        } else {
                            Message::Text(String::from_utf8_lossy(&bytes).into_owned())
                        };
                        if let Some(pending) = self.ws_streams.lock().unwrap().get(id) {
                            let _ = pending.tx.send(msg);
                        }
                    }
                }
            }
            "ws.close" => {
                if let Some(id) = frame.get("streamId").and_then(Value::as_str) {
                    if let Some(pending) = self.ws_streams.lock().unwrap().remove(id) {
                        let _ = pending.tx.send(Message::Close(None));
                    }
                }
            }
            _ => {}
        }
    }

    fn open_http(&self, frame: &Value) {
        let Some(stream_id) = frame.get("streamId").and_then(Value::as_str).map(str::to_string) else {
            return;
        };
        if self.http_streams.lock().unwrap().contains_key(&stream_id) {
            return;
        }
        let (port, path, raw_headers) = match parse_local_target(frame) {
            Ok(target) => target,
            Err(msg) => {
                send_json(&self.out, json!({ "type": "http.error", "streamId": stream_id, "code": "bad-request", "message": msg }));
                return;
            }
        };
        if !self.is_port_allowed(port) {
            send_json(&self.out, json!({ "type": "http.error", "streamId": stream_id, "code": "forbidden", "message": "Loopback port is not registered for Web UI" }));
            return;
        }
        let method_str = frame.get("method").and_then(Value::as_str).unwrap_or("GET");
        let method = Method::from_bytes(method_str.as_bytes()).unwrap_or(Method::GET);
        let has_body = frame.get("hasBody").and_then(Value::as_bool).unwrap_or(false);
        let url = format!("http://127.0.0.1:{port}{path}");

        let (body_tx, mut body_rx) = mpsc::unbounded_channel::<Vec<u8>>();
        let (abort_tx, mut abort_rx) = tokio::sync::oneshot::channel::<()>();
        self.http_streams.lock().unwrap().insert(stream_id.clone(), HttpPending { body_tx, abort_tx });

        let out = self.out.clone();
        let client = self.client.clone();
        let streams = self.http_streams.clone();
        tokio::spawn(async move {
            let mut body_bytes = Vec::new();
            if has_body {
                loop {
                    tokio::select! {
                        _ = &mut abort_rx => {
                            streams.lock().unwrap().remove(&stream_id);
                            return;
                        }
                        chunk = body_rx.recv() => match chunk {
                            Some(b) if b.is_empty() => break,
                            Some(b) => body_bytes.extend_from_slice(&b),
                            None => break,
                        }
                    }
                }
            }
            let mut header_map = HeaderMap::new();
            for (k, v) in raw_headers {
                if let (Ok(hn), Ok(hv)) = (HeaderName::from_bytes(k.as_bytes()), HeaderValue::from_str(&v)) {
                    header_map.insert(hn, hv);
                }
            }
            let mut req = client.request(method, &url).headers(header_map);
            if has_body && !body_bytes.is_empty() {
                req = req.body(body_bytes);
            }
            let resp = tokio::select! {
                _ = &mut abort_rx => {
                    streams.lock().unwrap().remove(&stream_id);
                    return;
                }
                r = req.send() => r,
            };
            match resp {
                Ok(mut response) => {
                    let status = response.status().as_u16();
                    let mut resp_headers = serde_json::Map::new();
                    for (k, v) in response.headers() {
                        if let Ok(s) = v.to_str() {
                            resp_headers.insert(k.as_str().to_string(), Value::String(s.to_string()));
                        }
                    }
                    send_json(&out, json!({
                        "type": "http.response",
                        "streamId": stream_id,
                        "status": status,
                        "headers": resp_headers,
                        "hasBody": true,
                    }));
                    loop {
                        tokio::select! {
                            _ = &mut abort_rx => break,
                            chunk = response.chunk() => match chunk {
                                Ok(Some(bytes)) => {
                                    send_json(&out, json!({
                                        "type": "http.data",
                                        "streamId": stream_id,
                                        "data": B64.encode(bytes),
                                    }));
                                }
                                Ok(None) => {
                                    send_json(&out, json!({ "type": "http.end", "streamId": stream_id }));
                                    break;
                                }
                                Err(err) => {
                                    send_json(&out, json!({
                                        "type": "http.error",
                                        "streamId": stream_id,
                                        "code": "upstream-error",
                                        "message": err.to_string(),
                                    }));
                                    break;
                                }
                            }
                        }
                    }
                }
                Err(err) => {
                    send_json(&out, json!({
                        "type": "http.error",
                        "streamId": stream_id,
                        "code": "connect-failed",
                        "message": err.to_string(),
                    }));
                }
            }
            streams.lock().unwrap().remove(&stream_id);
        });
    }

    fn open_ws(&self, frame: &Value) {
        let Some(stream_id) = frame.get("streamId").and_then(Value::as_str).map(str::to_string) else {
            return;
        };
        if self.ws_streams.lock().unwrap().contains_key(&stream_id) {
            return;
        }
        let (port, path, raw_headers) = match parse_local_target(frame) {
            Ok(target) => target,
            Err(msg) => {
                send_json(&self.out, json!({ "type": "ws.close", "streamId": stream_id, "code": 1008, "reason": msg }));
                return;
            }
        };
        if !self.is_port_allowed(port) {
            send_json(&self.out, json!({ "type": "ws.close", "streamId": stream_id, "code": 1008, "reason": "Loopback port is not registered for Web UI" }));
            return;
        }
        let url = format!("ws://127.0.0.1:{port}{path}");
        let (tx, mut rx) = mpsc::unbounded_channel::<Message>();
        self.ws_streams.lock().unwrap().insert(stream_id.clone(), WsPending { tx });

        let out = self.out.clone();
        let streams = self.ws_streams.clone();
        tokio::spawn(async move {
            let Ok(mut req) = url.into_client_request() else {
                send_json(&out, json!({ "type": "ws.close", "streamId": stream_id, "code": 1011, "reason": "Invalid WS URL" }));
                streams.lock().unwrap().remove(&stream_id);
                return;
            };
            for (k, v) in raw_headers {
                if let (Ok(hn), Ok(hv)) = (HeaderName::from_bytes(k.as_bytes()), HeaderValue::from_str(&v)) {
                    req.headers_mut().insert(hn, hv);
                }
            }
            match tokio_tungstenite::connect_async(req).await {
                Ok((ws, _)) => {
                    let (mut write, mut read) = ws.split();
                    loop {
                        tokio::select! {
                            outgoing = rx.recv() => match outgoing {
                                Some(msg) => {
                                    let is_close = matches!(msg, Message::Close(_));
                                    if write.send(msg).await.is_err() || is_close {
                                        break;
                                    }
                                }
                                None => break,
                            },
                            incoming = read.next() => match incoming {
                                Some(Ok(Message::Text(text))) => {
                                    send_json(&out, json!({
                                        "type": "ws.frame",
                                        "streamId": stream_id,
                                        "opcode": "text",
                                        "data": B64.encode(text.as_bytes()),
                                    }));
                                }
                                Some(Ok(Message::Binary(bin))) => {
                                    send_json(&out, json!({
                                        "type": "ws.frame",
                                        "streamId": stream_id,
                                        "opcode": "binary",
                                        "data": B64.encode(bin),
                                    }));
                                }
                                Some(Ok(Message::Close(close))) => {
                                    let code = close.as_ref().map(|c| u16::from(c.code)).unwrap_or(1000);
                                    let reason = close.map(|c| c.reason.to_string()).unwrap_or_default();
                                    send_json(&out, json!({ "type": "ws.close", "streamId": stream_id, "code": code, "reason": reason }));
                                    break;
                                }
                                Some(Ok(_)) => {}
                                Some(Err(err)) => {
                                    send_json(&out, json!({ "type": "ws.close", "streamId": stream_id, "code": 1011, "reason": err.to_string() }));
                                    break;
                                }
                                None => {
                                    send_json(&out, json!({ "type": "ws.close", "streamId": stream_id, "code": 1000 }));
                                    break;
                                }
                            }
                        }
                    }
                }
                Err(err) => {
                    send_json(&out, json!({ "type": "ws.close", "streamId": stream_id, "code": 1011, "reason": err.to_string() }));
                }
            }
            streams.lock().unwrap().remove(&stream_id);
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_local_target_and_blocks_bad_paths() {
        let ok = json!({
            "path": "/api/health?x=1",
            "headers": { "x-agentdeck-port": "8080", "Accept": "application/json" }
        });
        let (port, path, headers) = parse_local_target(&ok).unwrap();
        assert_eq!(port, 8080);
        assert_eq!(path, "/api/health?x=1");
        assert_eq!(headers.len(), 1);

        let bad_path = json!({ "path": "//evil.com", "headers": { "x-agentdeck-port": "8080" } });
        assert!(parse_local_target(&bad_path).is_err());

        let hash_path = json!({ "path": "/a#b", "headers": { "x-agentdeck-port": "8080" } });
        assert!(parse_local_target(&hash_path).is_err());

        let bad_port = json!({ "path": "/", "headers": { "x-agentdeck-port": "abc" } });
        assert!(parse_local_target(&bad_port).is_err());
    }

    #[test]
    fn denies_unregistered_loopback_ports() {
        let (tx, _rx) = mpsc::unbounded_channel();
        let proxy = LocalProxy::new(tx);
        assert!(!proxy.is_port_allowed(8080));
        proxy.allow_port(8080);
        assert!(proxy.is_port_allowed(8080));
        assert!(!proxy.is_port_allowed(9090));
    }
}
