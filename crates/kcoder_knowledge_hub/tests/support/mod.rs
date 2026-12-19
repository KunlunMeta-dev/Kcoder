//! In-process fake Kunlun KB (HTTP API v1 subset) for Knowledge Hub tests. No network beyond
//! loopback, no models. Behavior follows Kunlun KB `docs/api.md`: uniform error envelope,
//! `X-Workspace-ID`, rotating refresh tokens whose reuse revokes the session.
#![allow(dead_code)]

pub mod writes;

use kcoder_config::{CredentialBackend, CredentialStoreMode};
use kcoder_knowledge_hub::{KnowledgeHubService, ServiceOptions};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

pub const ALICE_PASSWORD: &str = "alice-Pa55word!";
pub const BOB_PASSWORD: &str = "bob-Pa55word!";

/// Accepted extensions of a Kunlun KB server with docreader (its `docs/api.md` example).
pub const FAKE_FILE_TYPES: &[&str] = &[
    "bmp", "csv", "doc", "docx", "epub", "gif", "htm", "html", "jpeg", "jpg", "json", "markdown",
    "md", "mhtml", "pdf", "png", "ppt", "pptx", "tiff", "txt", "webp", "xls", "xlsx", "xmind",
];

#[derive(Default)]
struct Session {
    user: String,
    current_refresh: String,
    rotated: HashSet<String>,
    revoked: bool,
}

#[derive(Default)]
pub struct FakeState {
    pub product: String,
    /// `supportedFileTypes` published by `GET /server/info`; `None` omits the field.
    pub supported_file_types: Option<Value>,
    pub query_rewrite_supported: Option<bool>,
    pub kb_query_rewrite: Option<bool>,
    pub search_rewrite: Option<(String, Vec<String>)>,
    pub search_requests: Vec<Value>,
    /// Forces `POST /auth/login` to answer with this status and error code.
    pub login_failure: Option<(u16, String)>,
    pub refresh_delay: Duration,
    pub refresh_calls: usize,
    pub login_calls: usize,
    pub logout_calls: usize,
    pub revoked_sessions: usize,
    sessions: HashMap<String, Session>,
    /// access token -> (session id, expired)
    access: HashMap<String, (String, bool)>,
    next: u64,
    /// (method, path, X-Workspace-ID) of every request.
    pub requests: Vec<(String, String, Option<String>)>,
    /// Steps of every `POST /sessions/{id}/chat` stream: `{"send": text}`, `{"sleepMs": n}`.
    pub chat_script: Vec<Value>,
    /// Steps of `GET /sessions/{id}/stream`; `None` answers `204` (no active run).
    pub attach_script: Option<Vec<Value>>,
    /// Answer chat requests with `409 session_busy`.
    pub chat_busy: bool,
    /// Authorized chat starts (401 rejections are not counted).
    pub chat_calls: usize,
    pub retry_turn_supported: bool,
    pub last_chat_body: Option<Value>,
    pub account_updated: bool,
    pub search_diagnostics: Option<Value>,
    pub stop_calls: usize,
    pub attach_after_seq: Vec<String>,
    /// Streams whose client closed the connection before the script finished.
    pub stream_disconnects: usize,
    pub deleted_sessions: Vec<String>,
    pub created_sessions: Vec<Value>,
    /// Knowledge bases, documents and chunks created or edited through write endpoints.
    pub writes: writes::WriteFake,
}

impl FakeState {
    fn issue(&mut self, session_id: &str) -> (String, String) {
        self.next += 1;
        let access = format!("acc-{}", self.next);
        let refresh = format!("kr1.ref-{}", self.next);
        self.access
            .insert(access.clone(), (session_id.to_owned(), false));
        let session = self.sessions.get_mut(session_id).unwrap();
        if !session.current_refresh.is_empty() {
            let old = std::mem::take(&mut session.current_refresh);
            session.rotated.insert(old);
        }
        session.current_refresh = refresh.clone();
        (access, refresh)
    }
}

#[derive(Clone)]
pub struct FakeKunlun {
    pub base_url: String,
    pub state: Arc<Mutex<FakeState>>,
}

impl FakeKunlun {
    pub async fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base_url = format!("http://{}", listener.local_addr().unwrap());
        let state = Arc::new(Mutex::new(FakeState {
            product: "kunlun-kb".into(),
            supported_file_types: Some(json!(FAKE_FILE_TYPES)),
            ..FakeState::default()
        }));
        let shared = state.clone();
        tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    return;
                };
                let state = shared.clone();
                tokio::spawn(async move {
                    let _ = serve(stream, state).await;
                });
            }
        });
        Self { base_url, state }
    }

    pub fn with<T>(&self, change: impl FnOnce(&mut FakeState) -> T) -> T {
        change(&mut self.state.lock().unwrap())
    }

    /// Make every issued access token answer `401 token_expired`.
    pub fn expire_access_tokens(&self) {
        self.with(|state| state.access.values_mut().for_each(|entry| entry.1 = true));
    }

    pub fn active_sessions(&self) -> usize {
        self.with(|state| state.sessions.values().filter(|s| !s.revoked).count())
    }
}

async fn serve(mut stream: TcpStream, state: Arc<Mutex<FakeState>>) -> std::io::Result<()> {
    let mut buffer = Vec::new();
    let header_end = loop {
        let mut chunk = [0u8; 4096];
        let read = stream.read(&mut chunk).await?;
        if read == 0 {
            return Ok(());
        }
        buffer.extend_from_slice(&chunk[..read]);
        if let Some(position) = buffer.windows(4).position(|window| window == b"\r\n\r\n") {
            break position + 4;
        }
    };
    let head = String::from_utf8_lossy(&buffer[..header_end]).to_string();
    let mut lines = head.split("\r\n");
    let request_line = lines.next().unwrap_or_default();
    let mut parts = request_line.split(' ');
    let method = parts.next().unwrap_or_default().to_owned();
    let target = parts.next().unwrap_or_default().to_owned();
    let mut headers = HashMap::new();
    for line in lines.filter(|line| !line.is_empty()) {
        if let Some((name, value)) = line.split_once(':') {
            headers.insert(name.trim().to_ascii_lowercase(), value.trim().to_owned());
        }
    }
    let length = headers
        .get("content-length")
        .and_then(|value| value.parse::<usize>().ok())
        .unwrap_or(0);
    while buffer.len() < header_end + length {
        let mut chunk = [0u8; 4096];
        let read = stream.read(&mut chunk).await?;
        if read == 0 {
            break;
        }
        buffer.extend_from_slice(&chunk[..read]);
    }
    let raw = buffer[header_end..].to_vec();
    let body: Value = serde_json::from_slice(&raw).unwrap_or(Value::Null);
    let (path, query) = target.split_once('?').unwrap_or((target.as_str(), ""));
    let query: HashMap<String, String> = query
        .split('&')
        .filter_map(|pair| pair.split_once('='))
        .map(|(key, value)| (key.to_owned(), value.to_owned()))
        .collect();
    let delay = if path == "/api/v1/auth/refresh" {
        state.lock().unwrap().refresh_delay
    } else if path.ends_with("/documents/file") {
        state.lock().unwrap().writes.upload_delay
    } else {
        Duration::ZERO
    };
    if !delay.is_zero() {
        tokio::time::sleep(delay).await;
    }
    let (status, extra_headers, payload) =
        route(&state, &method, path, &query, &headers, body, &raw);
    if status == writes::DROP_CONNECTION {
        // Simulate a lost receipt: the server acted, the client never sees an answer.
        return Ok(());
    }
    if let Some(steps) = payload
        .as_ref()
        .and_then(|value| value.get("__sse"))
        .and_then(Value::as_array)
        .cloned()
    {
        return stream_steps(stream, state, steps).await;
    }
    let text = match &payload {
        Some(value) => value.to_string(),
        None => String::new(),
    };
    let reason = match status {
        200 => "OK",
        201 => "Created",
        202 => "Accepted",
        204 => "No Content",
        _ => "Error",
    };
    let mut response = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\nX-Request-ID: srv-req\r\n",
        text.len()
    );
    for (name, value) in extra_headers {
        response.push_str(&format!("{name}: {value}\r\n"));
    }
    response.push_str("\r\n");
    response.push_str(&text);
    stream.write_all(response.as_bytes()).await?;
    stream.shutdown().await
}

/// Write an event stream step by step. A client that closes the connection early is
/// recorded in `stream_disconnects`.
async fn stream_steps(
    stream: TcpStream,
    state: Arc<Mutex<FakeState>>,
    steps: Vec<Value>,
) -> std::io::Result<()> {
    let (mut reader, mut writer) = stream.into_split();
    let closed = Arc::new(AtomicBool::new(false));
    let watcher = {
        let closed = closed.clone();
        tokio::spawn(async move {
            let mut buffer = [0u8; 64];
            // The client sends nothing after its request; EOF means it hung up.
            while let Ok(read) = reader.read(&mut buffer).await {
                if read == 0 {
                    break;
                }
            }
            closed.store(true, Ordering::SeqCst);
        })
    };
    let head = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream; charset=utf-8\r\nCache-Control: no-cache\r\nConnection: close\r\nX-Request-ID: srv-req\r\n\r\n";
    let mut failed = writer.write_all(head.as_bytes()).await.is_err();
    for step in steps {
        if failed || closed.load(Ordering::SeqCst) {
            break;
        }
        if let Some(ms) = step.get("sleepMs").and_then(Value::as_u64) {
            let deadline = tokio::time::Instant::now() + Duration::from_millis(ms);
            while tokio::time::Instant::now() < deadline && !closed.load(Ordering::SeqCst) {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        }
        if let Some(text) = step.get("send").and_then(Value::as_str) {
            failed =
                writer.write_all(text.as_bytes()).await.is_err() || writer.flush().await.is_err();
        }
    }
    if failed || closed.load(Ordering::SeqCst) {
        state.lock().unwrap().stream_disconnects += 1;
    }
    watcher.abort();
    let _ = writer.shutdown().await;
    Ok(())
}

/// SSE text for one event with sequence number `seq`.
pub fn sse(seq: u64, event: &str, mut data: Value) -> Value {
    data["seq"] = json!(seq);
    json!({"send": format!("id: {seq}\nevent: {event}\ndata: {data}\n\n")})
}

pub fn sleep_ms(ms: u64) -> Value {
    json!({"sleepMs": ms})
}

pub fn reference_json(index: u32) -> Value {
    json!({
        "index": index, "handle": format!("chunk://{index}"), "chunkId": "chunk-1",
        "documentId": "doc-1", "knowledgeBaseId": "kb-1", "documentTitle": "Title doc-1",
        "knowledgeBaseName": "Backend KB", "chunkIndex": 0, "excerpt": "Expenses need receipts.",
        "score": 0.83, "startOffset": 0, "endOffset": 23, "sourceLocator": {"kind": "text"},
        "available": true
    })
}

fn session_json(id: &str, title: &str) -> Value {
    json!({
        "id": id, "workspaceId": "ws-1", "title": title, "knowledgeBaseIds": ["kb-1"],
        "chatModelId": null, "running": false, "createdAt": "2026-11-30T08:00:00Z",
        "updatedAt": "2026-11-30T08:00:00Z", "lastMessageAt": null
    })
}

pub(crate) type Reply = (u16, Vec<(&'static str, String)>, Option<Value>);

pub(crate) fn error(status: u16, code: &str) -> Reply {
    (
        status,
        Vec::new(),
        Some(
            json!({"error": {"code": code, "message": format!("fake {code}"), "requestId": "srv-req"}}),
        ),
    )
}

pub(crate) fn ok(value: Value) -> Reply {
    (200, Vec::new(), Some(value))
}

fn user(name: &str) -> Value {
    json!({
        "id": format!("u-{name}"), "username": name, "email": format!("{name}@example.com"),
        "displayName": name.to_uppercase(), "role": "user", "clearance": 1, "disabled": false,
        "mustChangePassword": false
    })
}

fn workspaces() -> Value {
    json!([
        {"id": "ws-1", "name": "Main", "role": "editor", "implicit": false},
        {"id": "ws-2", "name": "Second", "role": "viewer", "implicit": false}
    ])
}

fn token_pair(state: &mut FakeState, session_id: &str) -> Value {
    let (access, refresh) = state.issue(session_id);
    let name = state.sessions[session_id].user.clone();
    json!({
        "tokenType": "Bearer", "accessToken": access, "expiresIn": 900,
        "refreshToken": refresh, "refreshExpiresIn": 604800, "sessionId": session_id,
        "user": user(&name), "workspaces": workspaces(), "activeWorkspaceId": "ws-1"
    })
}

fn kb(id: &str, name: &str, can_read: bool) -> Value {
    json!({
        "id": id, "workspaceId": "ws-1", "name": name, "description": "", "status": "active",
        "classification": if can_read { 0 } else { 3 }, "departmentId": null,
        "stats": {"documentCount": 2, "chunkCount": 3, "processingCount": 0, "failedCount": 0, "storageBytes": 10},
        "access": {"role": if can_read { "viewer" } else { "none" }, "canRead": can_read, "canUpload": false, "canEdit": false, "canManage": false, "via": []},
        "retrieval": {"mode": "hybrid", "topK": 10, "rerank": {"enabled": false, "topK": 8, "threshold": 0.2}},
        "chunking": {"strategy": "auto", "chunkSize": 512, "chunkOverlap": 64},
        "createdAt": "2026-11-30T08:00:00Z", "updatedAt": "2026-11-30T08:00:00Z"
    })
}

fn doc(id: &str, status: &str) -> Value {
    json!({
        "id": id, "knowledgeBaseId": "kb-1", "workspaceId": "ws-1", "title": format!("Title {id}"),
        "sourceType": "text", "fileName": null, "classification": 0, "status": status,
        "stage": null, "progress": 100, "error": null, "chunkCount": 1, "attempts": 1,
        "createdAt": "2026-11-30T08:00:00Z", "updatedAt": "2026-11-30T08:00:00Z", "processedAt": null
    })
}

fn chunk(id: &str) -> Value {
    json!({
        "id": id, "documentId": "doc-1", "knowledgeBaseId": "kb-1", "documentTitle": "Title doc-1",
        "knowledgeBaseName": "Backend KB", "index": 0, "type": "text", "parentId": null,
        "content": "Proxy configuration lives in settings.", "contentHash": "sha256:x",
        "startOffset": 0, "endOffset": 38, "sourceLocator": {"kind": "text"},
        "classification": 0, "enabled": true, "edited": false,
        "createdAt": "2026-11-30T08:00:00Z", "updatedAt": "2026-11-30T08:00:00Z"
    })
}

fn route(
    state: &Arc<Mutex<FakeState>>,
    method: &str,
    path: &str,
    query: &HashMap<String, String>,
    headers: &HashMap<String, String>,
    body: Value,
    raw: &[u8],
) -> Reply {
    let mut state = state.lock().unwrap();
    state.requests.push((
        method.to_owned(),
        path.to_owned(),
        headers.get("x-workspace-id").cloned(),
    ));
    match (method, path) {
        ("GET", "/health") => return ok(json!({"status": "ok"})),
        ("GET", "/api/v1/server/info") => {
            let mut info = json!({
                "product": state.product, "version": "0.1.0", "apiVersion": "1",
                "serverTime": "2026-11-30T08:00:00Z",
                "capabilities": {"kb.read": true, "doc.read": true, "doc.preview": true, "chunk.read": true, "search": true, "chat": true,
                                 "kb.write": true, "doc.upload": true, "doc.manage": true, "chunk.write": true},
                "classificationLevels": [{"level": 0, "key": "public", "label": "Public"}],
                "limits": {"maxUploadBytes": 52428800, "maxSearchTopK": 30, "maxPageSize": 100, "maxBatchIds": 100}
            });
            if let Some(types) = &state.supported_file_types {
                info["supportedFileTypes"] = types.clone();
            }
            if let Some(supported) = state.query_rewrite_supported {
                info["capabilities"]["search.queryRewrite"] = json!(supported);
            }
            if state.retry_turn_supported {
                info["capabilities"]["chat.retryTurn"] = json!(true);
            }
            return ok(info);
        }
        ("POST", "/api/v1/auth/login") => {
            state.login_calls += 1;
            if let Some((status, code)) = state.login_failure.clone() {
                let mut reply = error(status, &code);
                if status == 429 {
                    reply.1.push(("Retry-After", "900".into()));
                }
                return reply;
            }
            let username = body["username"].as_str().unwrap_or_default();
            let password = body["password"].as_str().unwrap_or_default();
            let valid = matches!(
                (username, password),
                ("alice", ALICE_PASSWORD) | ("bob", BOB_PASSWORD)
            );
            if !valid {
                return error(401, "invalid_credentials");
            }
            state.next += 1;
            let session_id = format!("sess-{}", state.next);
            state.sessions.insert(
                session_id.clone(),
                Session {
                    user: username.to_owned(),
                    ..Session::default()
                },
            );
            return ok(token_pair(&mut state, &session_id));
        }
        ("POST", "/api/v1/auth/refresh") => {
            state.refresh_calls += 1;
            let token = body["refreshToken"].as_str().unwrap_or_default().to_owned();
            let current = state
                .sessions
                .iter()
                .find(|(_, session)| !session.revoked && session.current_refresh == token)
                .map(|(id, _)| id.clone());
            if let Some(session_id) = current {
                return ok(token_pair(&mut state, &session_id));
            }
            let reused = state
                .sessions
                .iter()
                .find(|(_, session)| session.rotated.contains(&token))
                .map(|(id, _)| id.clone());
            if let Some(session_id) = reused {
                state.sessions.get_mut(&session_id).unwrap().revoked = true;
                state.revoked_sessions += 1;
                return error(401, "token_revoked");
            }
            return error(401, "token_invalid");
        }
        _ => {}
    }
    // Authenticated endpoints.
    let bearer = headers
        .get("authorization")
        .and_then(|value| value.strip_prefix("Bearer "))
        .unwrap_or_default()
        .to_owned();
    let Some((session_id, expired)) = state.access.get(&bearer).cloned() else {
        return error(401, "token_invalid");
    };
    if state.sessions[&session_id].revoked {
        return error(401, "token_revoked");
    }
    if expired {
        return error(401, "token_expired");
    }
    if (method, path) == ("POST", "/api/v1/auth/logout") {
        state.logout_calls += 1;
        state.sessions.get_mut(&session_id).unwrap().revoked = true;
        return (204, Vec::new(), None);
    }
    if (method, path) == ("PATCH", "/api/v1/auth/me") {
        state.account_updated = true;
        let mut next = user(&state.sessions[&session_id].user);
        next["displayName"] = json!("Updated");
        next["nested"] = json!({"api_key":"never echoed","accessToken":"never echoed"});
        return ok(next);
    }
    if (method, path) == ("PATCH", "/api/v1/models/model-1") {
        return ok(json!({"id":"model-1","apiKey":body["apiKey"],"type":body["type"]}));
    }
    if (method, path) == ("GET", "/api/v1/auth/me") {
        let name = state.sessions[&session_id].user.clone();
        let mut current = user(&name);
        if state.account_updated {
            current["displayName"] = json!("Updated");
        }
        return ok(
            json!({"user": current, "workspaces": workspaces(), "activeWorkspaceId": "ws-1", "sessionId": session_id, "departments": []}),
        );
    }
    match headers.get("x-workspace-id").map(String::as_str) {
        Some("ws-1") => {}
        Some("ws-2") => return ok(json!({"items": [], "nextCursor": null})),
        _ => return error(404, "not_found"),
    }
    let segments: Vec<&str> = path.trim_start_matches("/api/v1/").split('/').collect();
    if let Some(reply) = writes::route(
        &mut state.writes,
        method,
        &segments,
        query,
        headers,
        &body,
        raw,
    ) {
        return reply;
    }
    match (method, segments.as_slice()) {
        ("GET", ["knowledge-bases"]) => {
            assert!(
                query
                    .get("limit")
                    .is_none_or(|limit| limit.parse::<u32>().unwrap() <= 100)
            );
            ok(
                json!({"items": [kb("kb-1", "Backend KB", true), kb("kb-secret", "Secret KB", false)], "nextCursor": "page-2"}),
            )
        }
        ("GET", ["knowledge-bases", "kb-1"]) => {
            let mut result = kb("kb-1", "Backend KB", true);
            if let Some(enabled) = state.kb_query_rewrite {
                result["retrieval"]["queryRewrite"] = json!(enabled);
            }
            ok(result)
        }
        ("GET", ["knowledge-bases", "kb-secret"]) => error(403, "clearance_required"),
        ("GET", ["knowledge-bases", "kb-1", "documents"]) => ok(
            json!({"items": [doc("doc-1", "ready"), doc("doc-2", "archived")], "nextCursor": null}),
        ),
        ("GET", ["documents", "doc-1"]) => ok(doc("doc-1", "ready")),
        ("POST", ["documents", "batch-get"]) => {
            let ids: Vec<String> = serde_json::from_value(body["ids"].clone()).unwrap_or_default();
            let items: Vec<Value> = ids
                .iter()
                .filter(|id| id.as_str() == "doc-1" || id.as_str() == "doc-2")
                .map(|id| doc(id, "processing"))
                .collect();
            ok(json!({"items": items}))
        }
        ("GET", ["documents", "doc-1", "preview"]) => {
            ok(json!({"format": "markdown", "content": "# Title", "truncated": false, "bytes": 7}))
        }
        ("GET", ["documents", "doc-1", "chunks"]) => {
            ok(json!({"items": [chunk("chunk-1")], "nextCursor": null}))
        }
        ("GET", ["chunks", "chunk-1"]) => ok(chunk("chunk-1")),
        ("GET", ["chunks", "0199a522-eda0-7c77-b762-21f0b4e59863"]) => {
            ok(chunk("0199a522-eda0-7c77-b762-21f0b4e59863"))
        }
        ("GET", ["sessions"]) => {
            ok(json!({"items": [session_json("sess-a", "Expenses")], "nextCursor": null}))
        }
        ("POST", ["sessions"]) => {
            let kbs = body["knowledgeBaseIds"].clone();
            if body.as_object().is_some_and(|body| {
                body.keys().any(|key| {
                    !matches!(key.as_str(), "title" | "knowledgeBaseIds" | "chatModelId")
                })
            }) {
                return error(400, "invalid_request");
            }
            state.created_sessions.push(body.clone());
            let mut created = session_json("sess-new", body["title"].as_str().unwrap_or(""));
            created["knowledgeBaseIds"] = kbs;
            (201, Vec::new(), Some(created))
        }
        ("DELETE", ["sessions", id]) => {
            state.deleted_sessions.push((*id).to_owned());
            (204, Vec::new(), None)
        }
        ("GET", ["sessions", "sess-a", "messages"]) => ok(json!({
            "items": [
                {"id": "m-1", "sessionId": "sess-a", "role": "user", "content": "Expense policy?",
                 "references": [], "status": "complete", "error": null, "usage": null,
                 "createdAt": "2026-11-30T08:00:00Z"},
                {"id": "m-2", "sessionId": "sess-a", "role": "assistant", "content": "Receipts[^1].",
                 "references": [reference_json(1)], "status": "complete", "error": null,
                 "usage": {"promptTokens": 10, "completionTokens": 4},
                 "createdAt": "2026-11-30T08:00:01Z"}
            ],
            "nextCursor": if query.contains_key("before") { Value::Null } else { json!("m-1") }
        })),
        ("POST", ["sessions", _, "chat"]) => {
            if state.chat_busy {
                return error(409, "session_busy");
            }
            state.last_chat_body = Some(body.clone());
            state.chat_calls += 1;
            ok(json!({"__sse": state.chat_script.clone()}))
        }
        ("POST", ["sessions", _, "stop"]) => {
            state.stop_calls += 1;
            ok(json!({"stopped": true}))
        }
        ("GET", ["sessions", _, "stream"]) => {
            state
                .attach_after_seq
                .push(query.get("afterSeq").cloned().unwrap_or_default());
            match state.attach_script.clone() {
                Some(steps) => ok(json!({"__sse": steps})),
                None => (204, Vec::new(), None),
            }
        }
        ("GET", ["chunks", "chunk-secret"]) => error(403, "forbidden"),
        ("POST", ["search"]) => {
            state.search_requests.push(body.clone());
            if body.get("queryRewrite").is_some() && state.query_rewrite_supported != Some(true) {
                return error(400, "invalid_request");
            }
            let kbs = body["knowledgeBaseIds"]
                .as_array()
                .cloned()
                .unwrap_or_default();
            if kbs.iter().any(|kb| kb == "kb-secret") {
                return error(403, "clearance_required");
            }
            let mut response = json!({
                "items": [{
                    "chunkId": "chunk-1", "documentId": "doc-1", "knowledgeBaseId": "kb-1",
                    "documentTitle": "Title doc-1", "knowledgeBaseName": "Backend KB", "index": 0,
                    "content": "Proxy configuration lives in settings.", "parentContent": null,
                    "score": 0.83, "scores": {"vector": 0.71, "keyword": 12.4, "fused": 0.031},
                    "matchType": "hybrid", "startOffset": 0, "endOffset": 38,
                    "sourceLocator": {"kind": "pdf", "page": 4},
                    "highlights": [{"start": 0, "end": 5}],
                    "snippet": {"text": "Proxy configuration", "highlights": [{"start": 0, "end": 5}]}
                }],
                "query": {"original": body["query"], "rewritten": null},
                "tookMs": 12
            });
            if let Some(value) = &state.search_diagnostics {
                response["diagnostics"] = value.clone();
            }
            if body["queryRewrite"] == true {
                let (outcome, rewrites) = state
                    .search_rewrite
                    .as_ref()
                    .map_or(("unchanged", &[][..]), |(outcome, rewrites)| {
                        (outcome.as_str(), rewrites.as_slice())
                    });
                response["diagnostics"] = json!({"queryRewriteOutcome": outcome});
                if !rewrites.is_empty() {
                    response["query"]["rewritten"] = json!(rewrites[0]);
                    response["query"]["rewrites"] = json!(rewrites);
                }
            }
            ok(response)
        }
        _ => error(404, "not_found"),
    }
}

/// Keyring double: stores in memory and can be told to fail writes.
#[derive(Default)]
pub struct MemoryKeyring {
    entries: Mutex<HashMap<String, String>>,
    pub fail_set: AtomicBool,
}

impl MemoryKeyring {
    pub fn entries(&self) -> HashMap<String, String> {
        self.entries.lock().unwrap().clone()
    }
}

impl CredentialBackend for MemoryKeyring {
    fn describe(&self) -> String {
        "memory".into()
    }
    fn available(&self) -> bool {
        true
    }
    fn get(&self, account: &str) -> anyhow::Result<Option<String>> {
        Ok(self.entries.lock().unwrap().get(account).cloned())
    }
    fn set(&self, account: &str, secret: &str) -> anyhow::Result<()> {
        if self.fail_set.load(Ordering::SeqCst) {
            anyhow::bail!("injected keyring write failure");
        }
        self.entries
            .lock()
            .unwrap()
            .insert(account.to_owned(), secret.to_owned());
        Ok(())
    }
    fn delete(&self, account: &str) -> anyhow::Result<()> {
        self.entries.lock().unwrap().remove(account);
        Ok(())
    }
}

pub fn file_service(profile: &Path) -> KnowledgeHubService {
    service(
        profile,
        CredentialStoreMode::File,
        Arc::new(MemoryKeyring::default()),
    )
}

pub fn service(
    profile: &Path,
    mode: CredentialStoreMode,
    keyring: Arc<dyn CredentialBackend>,
) -> KnowledgeHubService {
    let mut options = ServiceOptions::for_profile(profile, mode);
    options.keyring = keyring;
    KnowledgeHubService::new(options)
}

pub fn login_request(
    base_url: &str,
    username: &str,
    password: &str,
) -> kcoder_knowledge_hub::LoginRequest {
    kcoder_knowledge_hub::LoginRequest {
        base_url: base_url.to_owned(),
        username: username.to_owned(),
        password: zeroize::Zeroizing::new(password.to_owned()),
        connection_id: None,
        display_name: None,
    }
}

/// File-mode service with a custom answer-stream idle timeout.
pub fn chat_service(profile: &Path, idle_timeout: Duration) -> KnowledgeHubService {
    let mut options = ServiceOptions::for_profile(profile, CredentialStoreMode::File);
    options.keyring = Arc::new(MemoryKeyring::default());
    options.chat_idle_timeout = idle_timeout;
    KnowledgeHubService::new(options)
}
