//! Write endpoints of the fake Kunlun KB: knowledge bases, document creation with
//! idempotency keys and duplicate detection, document management and conditional chunk
//! edits. Fault injection can apply a write and then drop the connection (lost receipt),
//! drop it before applying, or answer 413 above an upload limit.
use super::{Reply, error, ok};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap};
use std::time::Duration;

/// Status that tells the fake server to close the connection without answering.
pub const DROP_CONNECTION: u16 = 0;

/// Writable fixture chunk.
pub const WRITABLE_CHUNK: &str = "chunk-w1";
pub const WRITABLE_CHUNK_CONTENT: &str = "Original chunk text.";

#[derive(Default)]
pub struct WriteFake {
    pub kbs: BTreeMap<String, Value>,
    pub last_kb_create: Option<Value>,
    /// Documents in creation order.
    pub docs: Vec<Value>,
    pub chunk: Option<Value>,
    /// `(kb, user, key)` → document ID.
    idempotency: HashMap<(String, String), String>,
    next: u64,
    /// Endpoint labels (`"doc.file"`, `"doc.text"`, `"doc.url"`, `"kb.create"`, `"doc.delete"`,
    /// ...) whose next request is applied and then answered by dropping the connection.
    pub drop_after_apply: Vec<&'static str>,
    /// Endpoint labels whose next request is dropped before it is applied.
    pub drop_before_apply: Vec<&'static str>,
    /// Endpoint labels whose next request is applied and answered with 500.
    pub fail_after_apply: Vec<&'static str>,
    pub upload_limit: Option<u64>,
    /// When set, file uploads with another extension answer `415` with `details.supported`.
    pub accepted_types: Option<Vec<String>>,
    pub upload_delay: Duration,
    /// Every create request that reached a handler (after authentication).
    pub create_attempts: usize,
    /// Documents and knowledge bases actually created.
    pub creations: usize,
    pub replays: usize,
    /// `(X-Request-ID, Idempotency-Key)` of every write.
    pub identities: Vec<(Option<String>, Option<String>)>,
    pub last_upload: Option<UploadSeen>,
}

#[derive(Debug, Clone)]
pub struct UploadSeen {
    pub file_name: String,
    pub title: Option<String>,
    pub classification: Option<String>,
    pub bytes: Vec<u8>,
}

fn now_text() -> String {
    // The fake only needs a monotonic, parseable, recent timestamp.
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs() as i64;
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    let (h, m, s) = (rem / 3600, rem % 3600 / 60, rem % 60);
    // Civil date from days (Howard Hinnant).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let mo = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(mo <= 2);
    format!("{y:04}-{mo:02}-{d:02}T{h:02}:{m:02}:{s:02}Z")
}

pub fn sha256(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    format!(
        "sha256:{}",
        digest
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>()
    )
}

fn kb_value(id: &str, name: &str, description: &str, classification: u64) -> Value {
    json!({
        "id": id, "workspaceId": "ws-1", "name": name, "description": description,
        "status": "active", "classification": classification, "departmentId": null,
        "stats": {"documentCount": 0, "chunkCount": 0, "processingCount": 0, "failedCount": 0, "storageBytes": 0},
        "access": {"role": "manager", "canRead": true, "canUpload": true, "canEdit": true, "canManage": true, "via": ["creator"]},
        "retrieval": {"mode": "hybrid", "topK": 10, "rerank": {"enabled": false}, "queryRewrite": false},
        "chunking": {"strategy": "auto", "chunkSize": 512, "chunkOverlap": 64},
        "qa": {"temperature": 0.3, "maxContextChunks": 8, "systemPrompt": null, "noMatchReply": null},
        "createdAt": now_text(), "updatedAt": now_text()
    })
}

fn merge_fields(current: &mut Value, patch: &Value) {
    if let (Some(current), Some(patch)) = (current.as_object_mut(), patch.as_object()) {
        for (field, value) in patch {
            merge_fields(
                current.entry(field.to_owned()).or_insert(Value::Null),
                value,
            );
        }
    } else {
        *current = patch.clone();
    }
}

fn parse_multipart(content_type: &str, raw: &[u8]) -> Option<UploadSeen> {
    let boundary = content_type.split("boundary=").nth(1)?.trim();
    let delimiter = format!("--{boundary}");
    let text = raw;
    let mut seen = UploadSeen {
        file_name: String::new(),
        title: None,
        classification: None,
        bytes: Vec::new(),
    };
    let mut found_file = false;
    let mut rest = text;
    while let Some(start) = find(rest, delimiter.as_bytes()) {
        rest = &rest[start + delimiter.len()..];
        if rest.starts_with(b"--") {
            break;
        }
        rest = rest.strip_prefix(b"\r\n")?;
        let header_end = find(rest, b"\r\n\r\n")?;
        let headers = String::from_utf8_lossy(&rest[..header_end]).to_string();
        let body_start = header_end + 4;
        let next = find(&rest[body_start..], format!("\r\n{delimiter}").as_bytes())?;
        let body = &rest[body_start..body_start + next];
        if headers.contains("name=\"file\"") {
            found_file = true;
            seen.file_name = headers
                .split("filename=\"")
                .nth(1)
                .and_then(|tail| tail.split('"').next())
                .unwrap_or_default()
                .to_owned();
            seen.bytes = body.to_vec();
        } else if headers.contains("name=\"title\"") {
            seen.title = Some(String::from_utf8_lossy(body).to_string());
        } else if headers.contains("name=\"classification\"") {
            seen.classification = Some(String::from_utf8_lossy(body).to_string());
        }
        rest = &rest[body_start + next + 2..];
    }
    found_file.then_some(seen)
}

fn find(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack
        .windows(needle.len())
        .position(|window| window == needle)
}

impl WriteFake {
    fn id(&mut self, prefix: &str) -> String {
        self.next += 1;
        format!("{prefix}-w{}", self.next)
    }

    fn take(list: &mut Vec<&'static str>, label: &str) -> bool {
        match list.iter().position(|entry| *entry == label) {
            Some(index) => {
                list.remove(index);
                true
            }
            None => false,
        }
    }

    pub fn doc(&self, id: &str) -> Option<&Value> {
        self.docs.iter().find(|doc| doc["id"] == id)
    }

    fn doc_mut(&mut self, id: &str) -> Option<&mut Value> {
        self.docs.iter_mut().find(|doc| doc["id"] == id)
    }

    fn writable_chunk(&mut self) -> &mut Value {
        self.chunk.get_or_insert_with(|| {
            json!({
                "id": WRITABLE_CHUNK, "documentId": "doc-1", "knowledgeBaseId": "kb-1",
                "documentTitle": "Title doc-1", "knowledgeBaseName": "Backend KB", "index": 1,
                "type": "text", "parentId": null, "content": WRITABLE_CHUNK_CONTENT,
                "contentHash": sha256(WRITABLE_CHUNK_CONTENT.as_bytes()),
                "startOffset": 0, "endOffset": 20, "sourceLocator": {"kind": "text"},
                "classification": 0, "enabled": true, "edited": false,
                "createdAt": "2026-11-30T08:00:00Z", "updatedAt": "2026-11-30T08:00:00Z"
            })
        })
    }

    /// Answer according to the injected fault for `label`, after `apply` ran (or not).
    fn finish(&mut self, label: &'static str, apply: impl FnOnce(&mut Self) -> Reply) -> Reply {
        if Self::take(&mut self.drop_before_apply, label) {
            return (DROP_CONNECTION, Vec::new(), None);
        }
        let reply = apply(self);
        if Self::take(&mut self.drop_after_apply, label) {
            return (DROP_CONNECTION, Vec::new(), None);
        }
        if Self::take(&mut self.fail_after_apply, label) {
            return error(500, "internal");
        }
        reply
    }

    #[allow(clippy::too_many_arguments)]
    fn create_document(
        &mut self,
        label: &'static str,
        kb_id: &str,
        key: Option<String>,
        title: String,
        source_type: &str,
        file_name: Option<String>,
        data: Option<Vec<u8>>,
        source_url: Option<String>,
    ) -> Reply {
        self.create_attempts += 1;
        if let Some(key) = &key
            && let Some(existing) = self.idempotency.get(&(kb_id.to_owned(), key.clone()))
        {
            self.replays += 1;
            let doc = self.doc(existing).cloned().unwrap();
            return (200, vec![("Idempotent-Replayed", "true".into())], Some(doc));
        }
        let hash = data.as_deref().map(sha256);
        let duplicate = self.docs.iter().find(|doc| {
            doc["knowledgeBaseId"] == kb_id
                && doc["status"] != "deleting"
                && match source_type {
                    "file" => hash.is_some() && doc["contentHash"] == json!(hash),
                    "url" => doc["sourceUrl"] == json!(source_url),
                    _ => false,
                }
        });
        if let Some(existing) = duplicate {
            let existing = existing.clone();
            return self.finish(label, move |_| {
                (
                    409,
                    Vec::new(),
                    Some(
                        json!({"error": {"code": "duplicate_document", "message": "duplicate",
                        "requestId": "srv-req", "details": {"existing": existing}}}),
                    ),
                )
            });
        }
        self.finish(label, move |fake| {
            let id = fake.id("doc");
            let size = data.as_ref().map(Vec::len);
            let doc = json!({
                "id": id, "knowledgeBaseId": kb_id, "workspaceId": "ws-1", "title": title,
                "sourceType": source_type, "fileName": file_name, "fileSize": size,
                "sourceUrl": source_url, "contentHash": hash, "classification": 0,
                "status": "queued", "stage": null, "progress": 0, "error": null,
                "chunkCount": 0, "attempts": 0,
                "createdAt": now_text(), "updatedAt": now_text(), "processedAt": null
            });
            fake.docs.push(doc.clone());
            fake.creations += 1;
            if let Some(key) = key {
                fake.idempotency.insert((kb_id.to_owned(), key), id);
            }
            (201, Vec::new(), Some(doc))
        })
    }
}

/// Handle write endpoints (and reads of written objects); `None` for anything else.
pub fn route(
    fake: &mut WriteFake,
    method: &str,
    segments: &[&str],
    query: &HashMap<String, String>,
    headers: &HashMap<String, String>,
    body: &Value,
    raw: &[u8],
) -> Option<Reply> {
    if method != "GET" {
        fake.identities.push((
            headers.get("x-request-id").cloned(),
            headers.get("idempotency-key").cloned(),
        ));
    }
    let key = headers.get("idempotency-key").cloned();
    let written_kb = |fake: &WriteFake, id: &str| fake.kbs.contains_key(id);
    Some(match (method, segments) {
        ("GET", ["knowledge-bases"]) if query.contains_key("q") && !fake.kbs.is_empty() => {
            let q = percent_decode(&query["q"].replace('+', " "));
            let items: Vec<Value> = fake
                .kbs
                .values()
                .filter(|kb| kb["name"].as_str().is_some_and(|name| name.contains(&q)))
                .cloned()
                .collect();
            ok(json!({"items": items, "nextCursor": null}))
        }
        ("POST", ["knowledge-bases"]) => {
            fake.create_attempts += 1;
            let name = body["name"].as_str().unwrap_or_default().to_owned();
            let description = body["description"].as_str().unwrap_or_default().to_owned();
            let classification = body["classification"].as_u64().unwrap_or(0);
            fake.last_kb_create = Some(body.clone());
            let chunking = body.get("chunking").cloned();
            if classification > 1 {
                return Some(error(422, "classification_invalid"));
            }
            fake.finish("kb.create", move |fake| {
                let id = fake.id("kb");
                let mut kb = kb_value(&id, &name, &description, classification);
                if let Some(chunking) = &chunking {
                    merge_fields(&mut kb["chunking"], chunking);
                }
                fake.kbs.insert(id, kb.clone());
                fake.creations += 1;
                (201, Vec::new(), Some(kb))
            })
        }
        ("GET", ["knowledge-bases", id]) if written_kb(fake, id) => ok(fake.kbs[*id].clone()),
        ("PATCH", ["knowledge-bases", id]) if written_kb(fake, id) => {
            let id = (*id).to_owned();
            let body = body.clone();
            fake.finish("kb.update", move |fake| {
                let kb = fake.kbs.get_mut(&id).unwrap();
                merge_fields(kb, &body);
                ok(kb.clone())
            })
        }
        ("DELETE", ["knowledge-bases", id]) if written_kb(fake, id) => {
            let id = (*id).to_owned();
            fake.finish("kb.delete", move |fake| {
                let kb = fake.kbs.get_mut(&id).unwrap();
                kb["status"] = json!("deleting");
                (202, Vec::new(), Some(kb.clone()))
            })
        }
        ("GET", ["knowledge-bases", id, "documents"]) if written_kb(fake, id) => {
            let mut items: Vec<Value> = fake
                .docs
                .iter()
                .filter(|doc| doc["knowledgeBaseId"] == *id)
                .cloned()
                .collect();
            items.reverse();
            ok(json!({"items": items, "nextCursor": null}))
        }
        ("POST", ["knowledge-bases", kb, "documents", kind]) => {
            let kb = (*kb).to_owned();
            if !written_kb(fake, &kb) && kb != "kb-1" {
                return Some(error(404, "not_found"));
            }
            match *kind {
                "file" => {
                    let content_type = headers.get("content-type").cloned().unwrap_or_default();
                    let Some(upload) = parse_multipart(&content_type, raw) else {
                        return Some(error(400, "invalid_request"));
                    };
                    if let Some(limit) = fake.upload_limit
                        && upload.bytes.len() as u64 > limit
                    {
                        fake.create_attempts += 1;
                        return Some((
                            413,
                            Vec::new(),
                            Some(
                                json!({"error": {"code": "payload_too_large", "message": "too large",
                                "requestId": "srv-req", "details": {"limit": limit}}}),
                            ),
                        ));
                    }
                    if let Some(accepted) = &fake.accepted_types {
                        let extension = upload
                            .file_name
                            .rsplit_once('.')
                            .map(|(_, extension)| extension.to_lowercase())
                            .unwrap_or_default();
                        if !accepted.contains(&extension) {
                            fake.create_attempts += 1;
                            return Some((
                                415,
                                Vec::new(),
                                Some(json!({"error": {"code": "unsupported_media_type",
                                    "message": "unsupported", "requestId": "srv-req",
                                    "details": {"supported": accepted}}})),
                            ));
                        }
                    }
                    fake.last_upload = Some(upload.clone());
                    let title = upload
                        .title
                        .clone()
                        .unwrap_or_else(|| upload.file_name.clone());
                    fake.create_document(
                        "doc.file",
                        &kb,
                        key,
                        title,
                        "file",
                        Some(upload.file_name),
                        Some(upload.bytes),
                        None,
                    )
                }
                "text" => {
                    let title = body["title"].as_str().unwrap_or_default().to_owned();
                    let content = body["content"]
                        .as_str()
                        .unwrap_or_default()
                        .as_bytes()
                        .to_vec();
                    fake.create_document(
                        "doc.text",
                        &kb,
                        key,
                        title,
                        "text",
                        None,
                        Some(content),
                        None,
                    )
                }
                "url" => {
                    let url = body["url"].as_str().unwrap_or_default().to_owned();
                    let title = body["title"].as_str().unwrap_or(&url).to_owned();
                    fake.create_document("doc.url", &kb, key, title, "url", None, None, Some(url))
                }
                _ => error(404, "not_found"),
            }
        }
        ("GET", ["documents", id]) if fake.doc(id).is_some() => ok(fake.doc(id).cloned().unwrap()),
        ("PATCH", ["documents", id]) if fake.doc(id).is_some() => {
            let id = (*id).to_owned();
            let body = body.clone();
            fake.finish("doc.update", move |fake| {
                let doc = fake.doc_mut(&id).unwrap();
                for field in ["title", "classification"] {
                    if !body[field].is_null() {
                        doc[field] = body[field].clone();
                    }
                }
                ok(doc.clone())
            })
        }
        ("DELETE", ["documents", id]) if fake.doc(id).is_some() => {
            let id = (*id).to_owned();
            fake.finish("doc.delete", move |fake| {
                let doc = fake.doc_mut(&id).unwrap();
                doc["status"] = json!("deleting");
                (202, Vec::new(), Some(doc.clone()))
            })
        }
        ("POST", ["documents", id, action]) if fake.doc(id).is_some() => {
            let id = (*id).to_owned();
            let action = (*action).to_owned();
            let status = fake.doc(&id).unwrap()["status"]
                .as_str()
                .unwrap()
                .to_owned();
            if action == "cancel"
                && !matches!(status.as_str(), "queued" | "processing" | "finalizing")
            {
                return Some(error(409, "conflict"));
            }
            let label = if action == "cancel" {
                "doc.cancel"
            } else {
                "doc.reparse"
            };
            fake.finish(label, move |fake| {
                let doc = fake.doc_mut(&id).unwrap();
                doc["status"] = json!(if action == "cancel" {
                    "cancelled"
                } else {
                    "queued"
                });
                (202, Vec::new(), Some(doc.clone()))
            })
        }
        ("GET", ["chunks", id]) if *id == WRITABLE_CHUNK => ok(fake.writable_chunk().clone()),
        ("PATCH", ["chunks", id]) if *id == WRITABLE_CHUNK => {
            let current = fake.writable_chunk().clone();
            let expected_hash = body["expectedContentHash"].as_str();
            let expected_at = body["expectedUpdatedAt"].as_str();
            if expected_hash.is_some_and(|hash| current["contentHash"] != hash)
                || expected_at.is_some_and(|at| current["updatedAt"] != at)
            {
                return Some((
                    409,
                    Vec::new(),
                    Some(json!({"error": {"code": "conflict", "message": "changed",
                        "requestId": "srv-req", "details": {"current": current}}})),
                ));
            }
            let body = body.clone();
            fake.finish("chunk.update", move |fake| {
                let chunk = fake.writable_chunk();
                if let Some(content) = body["content"].as_str() {
                    chunk["content"] = json!(content);
                    chunk["contentHash"] = json!(sha256(content.as_bytes()));
                    chunk["edited"] = json!(true);
                }
                if let Some(enabled) = body["enabled"].as_bool() {
                    chunk["enabled"] = json!(enabled);
                }
                chunk["updatedAt"] = json!(now_text());
                ok(chunk.clone())
            })
        }
        _ => return None,
    })
}

/// Replace another party's edit of the writable chunk (to produce a stale edit).
pub fn edit_chunk_elsewhere(fake: &mut WriteFake, content: &str) {
    let chunk = fake.writable_chunk();
    chunk["content"] = json!(content);
    chunk["contentHash"] = json!(sha256(content.as_bytes()));
    chunk["updatedAt"] = json!("2026-11-30T09:00:00Z");
}

fn percent_decode(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = Vec::new();
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%'
            && index + 2 < bytes.len()
            && let Ok(value) = u8::from_str_radix(&text[index + 1..index + 3], 16)
        {
            out.push(value);
            index += 3;
        } else {
            out.push(bytes[index]);
            index += 1;
        }
    }
    String::from_utf8_lossy(&out).to_string()
}
