//! Kunlun KB workspace Q&A (`docs/api.md` §12): sessions, messages and the answer stream.
//!
//! Stream events map to the KCoder contract as `start→started`, `progress→progress`,
//! `references→references`, `thinking→thinking`, `answer→answer`, `title→sessionTitle`,
//! `error→error` and `done→complete`. Any other event, or a payload without a sequence
//! number, is reported as unknown and never becomes answer text.
use super::{CallKind, KunlunKbAdapter, WirePage, map_error, page_size, source_locator};
use crate::adapter::{ChatEventSource, ChatTurn, Page, RequestScope, UpstreamChatItem};
use crate::error::{SourceResult, display_text, incompatible};
use crate::sse::{SseItem, SseReader};
use crate::transport::{HttpRequest, StreamOpen};
use async_trait::async_trait;
use kcoder_types::knowledge_hub::{
    KnowledgeHubChatEvent, KnowledgeHubChatFailure, KnowledgeHubChatFinishReason,
    KnowledgeHubChatMessage, KnowledgeHubChatMessageStatus, KnowledgeHubChatReference,
    KnowledgeHubChatRole, KnowledgeHubChatSession, KnowledgeHubChatStage, KnowledgeHubChatUsage,
};
use reqwest::Method;
use serde::Deserialize;
use serde_json::{Map, Value, json};

const MAX_TITLE_CHARS: usize = 200;
const MAX_EXCERPT_CHARS: usize = 400;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct WireSession {
    chat_model_id: Option<String>,
    id: String,
    workspace_id: String,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    knowledge_base_ids: Vec<String>,
    #[serde(default)]
    running: bool,
    created_at: String,
    updated_at: String,
    #[serde(default)]
    last_message_at: Option<String>,
}

impl From<WireSession> for KnowledgeHubChatSession {
    fn from(session: WireSession) -> Self {
        Self {
            id: session.id,
            workspace_id: session.workspace_id,
            chat_model_id: session.chat_model_id,
            title: bounded_title(session.title.as_deref().unwrap_or_default()),
            kb_ids: session.knowledge_base_ids,
            running: session.running,
            created_at: session.created_at,
            updated_at: session.updated_at,
            last_message_at: session.last_message_at,
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireReference {
    index: u32,
    chunk_id: String,
    document_id: String,
    knowledge_base_id: String,
    #[serde(default)]
    document_title: String,
    #[serde(default)]
    knowledge_base_name: String,
    #[serde(default)]
    chunk_index: u32,
    #[serde(default)]
    excerpt: String,
    #[serde(default)]
    score: Option<f64>,
    #[serde(default)]
    start_offset: Option<i64>,
    #[serde(default)]
    end_offset: Option<i64>,
    #[serde(default)]
    source_locator: Option<Value>,
    #[serde(default = "available_default")]
    available: bool,
}

fn available_default() -> bool {
    true
}

impl From<WireReference> for KnowledgeHubChatReference {
    fn from(reference: WireReference) -> Self {
        let offset = |value: Option<i64>| value.and_then(|value| u64::try_from(value).ok());
        Self {
            index: reference.index,
            kb_id: reference.knowledge_base_id,
            kb_name: reference.knowledge_base_name,
            doc_id: reference.document_id,
            doc_title: reference.document_title,
            chunk_id: reference.chunk_id,
            chunk_index: reference.chunk_index,
            // Unavailable chunks must not keep text the caller can no longer read.
            excerpt: if reference.available {
                reference.excerpt.chars().take(MAX_EXCERPT_CHARS).collect()
            } else {
                String::new()
            },
            score: reference.score.filter(|score| score.is_finite()),
            start_offset: offset(reference.start_offset),
            end_offset: offset(reference.end_offset),
            source_locator: source_locator(reference.source_locator),
            available: reference.available,
            citation_handle: String::new(),
        }
    }
}

#[derive(Deserialize)]
struct WireFailure {
    #[serde(default)]
    code: String,
    #[serde(default)]
    message: String,
}

impl From<WireFailure> for KnowledgeHubChatFailure {
    fn from(failure: WireFailure) -> Self {
        Self {
            code: failure.code.chars().take(64).collect(),
            message: display_text(&failure.message),
        }
    }
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct WireUsage {
    prompt_tokens: i64,
    completion_tokens: i64,
}

impl From<WireUsage> for KnowledgeHubChatUsage {
    fn from(usage: WireUsage) -> Self {
        Self {
            prompt_tokens: usage.prompt_tokens.max(0) as u64,
            completion_tokens: usage.completion_tokens.max(0) as u64,
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireMessage {
    id: String,
    session_id: String,
    role: String,
    #[serde(default)]
    content: String,
    #[serde(default)]
    references: Vec<WireReference>,
    status: String,
    #[serde(default)]
    error: Option<WireFailure>,
    #[serde(default)]
    usage: Option<WireUsage>,
    created_at: String,
}

impl From<WireMessage> for KnowledgeHubChatMessage {
    fn from(message: WireMessage) -> Self {
        Self {
            id: message.id,
            session_id: message.session_id,
            role: match message.role.as_str() {
                "user" => KnowledgeHubChatRole::User,
                "assistant" => KnowledgeHubChatRole::Assistant,
                _ => KnowledgeHubChatRole::Unknown,
            },
            content: message.content,
            references: message.references.into_iter().map(Into::into).collect(),
            status: message_status(&message.status),
            error: message.error.map(Into::into),
            usage: message.usage.map(Into::into),
            created_at: message.created_at,
        }
    }
}

fn message_status(value: &str) -> KnowledgeHubChatMessageStatus {
    match value {
        "complete" => KnowledgeHubChatMessageStatus::Complete,
        "streaming" => KnowledgeHubChatMessageStatus::Streaming,
        "cancelled" => KnowledgeHubChatMessageStatus::Cancelled,
        "failed" => KnowledgeHubChatMessageStatus::Failed,
        _ => KnowledgeHubChatMessageStatus::Unknown,
    }
}

fn bounded_title(value: &str) -> String {
    value
        .chars()
        .filter(|character| !character.is_control())
        .take(MAX_TITLE_CHARS)
        .collect()
}

fn stage(value: &str) -> KnowledgeHubChatStage {
    match value {
        "rewriting" => KnowledgeHubChatStage::Rewriting,
        "retrieving" => KnowledgeHubChatStage::Retrieving,
        "reranking" => KnowledgeHubChatStage::Reranking,
        "generating" => KnowledgeHubChatStage::Generating,
        _ => KnowledgeHubChatStage::Unknown,
    }
}

fn finish_reason(value: &str) -> KnowledgeHubChatFinishReason {
    match value {
        "stop" => KnowledgeHubChatFinishReason::Stop,
        "length" => KnowledgeHubChatFinishReason::Length,
        "cancelled" => KnowledgeHubChatFinishReason::Cancelled,
        "error" => KnowledgeHubChatFinishReason::Error,
        "no_match" => KnowledgeHubChatFinishReason::NoMatch,
        _ => KnowledgeHubChatFinishReason::Unknown,
    }
}

fn text(data: &Map<String, Value>, key: &str) -> Option<String> {
    data.get(key).and_then(Value::as_str).map(str::to_owned)
}

fn interrupted(error: crate::SourceError) -> KnowledgeHubChatEvent {
    KnowledgeHubChatEvent::Interrupted {
        error,
        unknown_events: 0,
        duplicate_events: 0,
    }
}

/// Map one SSE event to the KCoder contract.
pub(super) fn map_event(id: Option<&str>, name: Option<&str>, data: &str) -> UpstreamChatItem {
    let Ok(Value::Object(data)) = serde_json::from_str::<Value>(data) else {
        return UpstreamChatItem::Unknown;
    };
    let Some(seq) = data
        .get("seq")
        .and_then(Value::as_u64)
        .or_else(|| id.and_then(|id| id.trim().parse::<u64>().ok()))
        .filter(|seq| *seq > 0)
    else {
        return UpstreamChatItem::Unknown;
    };
    let event = match name.unwrap_or("message") {
        "start" => Some(KnowledgeHubChatEvent::Started {
            run_id: text(&data, "runId"),
            user_message_id: text(&data, "userMessageId"),
            assistant_message_id: text(&data, "assistantMessageId"),
        }),
        "progress" => text(&data, "stage").map(|value| KnowledgeHubChatEvent::Progress {
            stage: stage(&value),
        }),
        "diagnostics" => Some(KnowledgeHubChatEvent::Diagnostics {
            rerank_outcome: super::safe_outcome(text(&data, "rerankOutcome")),
            vector_skipped: super::skipped_branch(data.get("vectorSkipped")),
        }),
        "error"
            if data.get("details").and_then(|v| v.get("replayUnavailable"))
                == Some(&Value::Bool(true)) =>
        {
            Some(interrupted(
                super::source_error(super::Code::Conflict, "the replay window expired")
                    .with_reason("replay_unavailable"),
            ))
        }
        "error"
            if matches!(
                data.get("code").and_then(Value::as_str),
                Some(
                    "forbidden"
                        | "not_found"
                        | "clearance_required"
                        | "token_revoked"
                        | "password_change_required"
                )
            ) =>
        {
            Some(interrupted(super::source_error(
                if data["code"] == "not_found" {
                    super::Code::NotFound
                } else {
                    super::Code::Forbidden
                },
                "answer access changed",
            )))
        }
        "references" => data
            .get("references")
            .cloned()
            .and_then(|value| serde_json::from_value::<Vec<WireReference>>(value).ok())
            .map(|references| KnowledgeHubChatEvent::References {
                references: references.into_iter().map(Into::into).collect(),
            }),
        "thinking" => text(&data, "delta").map(|delta| KnowledgeHubChatEvent::Thinking { delta }),
        "answer" => text(&data, "delta").map(|delta| KnowledgeHubChatEvent::Answer { delta }),
        "title" => text(&data, "title").map(|title| KnowledgeHubChatEvent::SessionTitle {
            title: bounded_title(&title),
        }),
        "error" => Some(KnowledgeHubChatEvent::Error {
            error: KnowledgeHubChatFailure {
                code: text(&data, "code")
                    .unwrap_or_default()
                    .chars()
                    .take(64)
                    .collect(),
                message: display_text(&text(&data, "message").unwrap_or_default()),
            },
        }),
        "done" => Some(KnowledgeHubChatEvent::Complete {
            message_id: text(&data, "messageId"),
            finish_reason: finish_reason(&text(&data, "finishReason").unwrap_or_default()),
            usage: data
                .get("usage")
                .cloned()
                .and_then(|value| serde_json::from_value::<WireUsage>(value).ok())
                .map(Into::into),
            unknown_events: 0,
            duplicate_events: 0,
        }),
        _ => None,
    };
    match event {
        Some(event) => UpstreamChatItem::Event {
            seq,
            event: Box::new(event),
        },
        None => UpstreamChatItem::Unknown,
    }
}

struct KunlunChatSource {
    reader: SseReader,
}

#[async_trait]
impl ChatEventSource for KunlunChatSource {
    async fn next(&mut self) -> SourceResult<Option<UpstreamChatItem>> {
        Ok(match self.reader.next().await? {
            None => None,
            Some(SseItem::Comment) => Some(UpstreamChatItem::KeepAlive),
            Some(SseItem::Event { id, event, data }) => {
                Some(map_event(id.as_deref(), event.as_deref(), &data))
            }
        })
    }
}

impl KunlunKbAdapter {
    pub(super) async fn sessions(
        &self,
        scope: RequestScope<'_>,
        cursor: Option<&str>,
        size: Option<u32>,
    ) -> SourceResult<Page<KnowledgeHubChatSession>> {
        let request = HttpRequest::get("/api/v1/sessions")
            .query("cursor", cursor.map(str::to_owned))
            .query("limit", page_size(size));
        let page = self
            .call::<WirePage<WireSession>>(
                Self::scoped(request, scope),
                "sessions",
                CallKind::Authenticated,
            )
            .await?;
        Ok(Page {
            items: page.items.into_iter().map(Into::into).collect(),
            next_cursor: page.next_cursor,
        })
    }

    pub(super) async fn session_create(
        &self,
        scope: RequestScope<'_>,
        title: Option<&str>,
        kb_ids: &[String],
    ) -> SourceResult<KnowledgeHubChatSession> {
        let mut body = json!({"knowledgeBaseIds": kb_ids});
        if let Some(title) = title.filter(|title| !title.trim().is_empty()) {
            body["title"] = json!(title.trim());
        }
        let request = HttpRequest::post("/api/v1/sessions", Some(body));
        self.call::<WireSession>(
            Self::scoped(request, scope),
            "sessions",
            CallKind::Authenticated,
        )
        .await
        .map(Into::into)
    }

    pub(super) async fn session_delete(
        &self,
        scope: RequestScope<'_>,
        session_id: &str,
    ) -> SourceResult<()> {
        let request = HttpRequest {
            method: Method::DELETE,
            ..HttpRequest::get("/api/v1/sessions").segment(session_id)
        };
        let response = self.http.send(Self::scoped(request, scope)).await?;
        if (200..300).contains(&response.status) {
            Ok(())
        } else {
            Err(map_error(
                &response,
                "sessions/{id}",
                CallKind::Authenticated,
            ))
        }
    }

    pub(super) async fn messages(
        &self,
        scope: RequestScope<'_>,
        session_id: &str,
        before: Option<&str>,
        size: Option<u32>,
    ) -> SourceResult<Page<KnowledgeHubChatMessage>> {
        let request = HttpRequest::get("/api/v1/sessions")
            .segment(session_id)
            .segment("messages")
            .query("before", before.map(str::to_owned))
            .query("limit", page_size(size));
        let page = self
            .call::<WirePage<WireMessage>>(
                Self::scoped(request, scope),
                "sessions/{id}/messages",
                CallKind::Authenticated,
            )
            .await?;
        Ok(Page {
            items: page.items.into_iter().map(Into::into).collect(),
            next_cursor: page.next_cursor,
        })
    }

    async fn open(
        &self,
        request: HttpRequest<'_>,
        endpoint: &'static str,
    ) -> SourceResult<Option<Box<dyn ChatEventSource>>> {
        match self.http.open_stream(request).await? {
            StreamOpen::Streaming(response) => Ok(Some(Box::new(KunlunChatSource {
                reader: SseReader::new(response),
            }))),
            StreamOpen::Answered(response) if response.status == 204 => Ok(None),
            StreamOpen::Answered(response) if (200..300).contains(&response.status) => Err(
                incompatible(endpoint, "the server did not answer with an event stream"),
            ),
            StreamOpen::Answered(response) => {
                Err(map_error(&response, endpoint, CallKind::Authenticated))
            }
        }
    }

    pub(super) async fn start(
        &self,
        scope: RequestScope<'_>,
        session_id: &str,
        turn: &ChatTurn,
    ) -> SourceResult<Box<dyn ChatEventSource>> {
        let mut body = json!({"query": turn.query});
        if let Some(id) = &turn.retry_message_id {
            body["retryMessageId"] = json!(id);
        }
        if !turn.kb_ids.is_empty() {
            body["knowledgeBaseIds"] = json!(turn.kb_ids);
        }
        if !turn.doc_ids.is_empty() {
            body["documentIds"] = json!(turn.doc_ids);
        }
        let request = HttpRequest::post("/api/v1/sessions", Some(body))
            .segment(session_id)
            .segment("chat");
        self.open(Self::scoped(request, scope), "sessions/{id}/chat")
            .await?
            .ok_or_else(|| {
                incompatible(
                    "sessions/{id}/chat",
                    "the server did not answer with an event stream",
                )
            })
    }

    pub(super) async fn attach(
        &self,
        scope: RequestScope<'_>,
        session_id: &str,
        after_seq: u64,
    ) -> SourceResult<Option<Box<dyn ChatEventSource>>> {
        let request = HttpRequest::get("/api/v1/sessions")
            .segment(session_id)
            .segment("stream")
            .query("afterSeq", Some(after_seq.to_string()));
        self.open(Self::scoped(request, scope), "sessions/{id}/stream")
            .await
    }

    pub(super) async fn stop(
        &self,
        scope: RequestScope<'_>,
        session_id: &str,
    ) -> SourceResult<bool> {
        #[derive(Deserialize)]
        struct Stopped {
            stopped: bool,
        }
        let request = HttpRequest::post("/api/v1/sessions", None)
            .segment(session_id)
            .segment("stop");
        self.call::<Stopped>(
            Self::scoped(request, scope),
            "sessions/{id}/stop",
            CallKind::Authenticated,
        )
        .await
        .map(|stopped| stopped.stopped)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn event(name: &str, data: Value) -> UpstreamChatItem {
        map_event(None, Some(name), &data.to_string())
    }

    #[test]
    fn stream_events_map_to_the_contract() {
        assert_eq!(
            event("answer", json!({"seq": 7, "delta": "根据文档[^1]，"})),
            UpstreamChatItem::Event {
                seq: 7,
                event: Box::new(KnowledgeHubChatEvent::Answer {
                    delta: "根据文档[^1]，".into()
                })
            }
        );
        assert!(matches!(
            event("progress", json!({"seq": 2, "stage": "vectorizing"})),
            UpstreamChatItem::Event { event, .. }
                if matches!(*event, KnowledgeHubChatEvent::Progress {
                    stage: KnowledgeHubChatStage::Unknown
                })
        ));
        assert!(matches!(
            event(
                "done",
                json!({"seq": 9, "messageId": "m", "finishReason": "no_match", "usage": {"promptTokens": 3, "completionTokens": 4}})
            ),
            UpstreamChatItem::Event { event, .. }
                if matches!(*event, KnowledgeHubChatEvent::Complete {
                    finish_reason: KnowledgeHubChatFinishReason::NoMatch,
                    usage: Some(KnowledgeHubChatUsage {
                        prompt_tokens: 3,
                        completion_tokens: 4
                    }),
                    ..
                })
        ));
        // The `id:` line supplies the sequence when the payload omits it.
        assert!(matches!(
            map_event(Some("4"), Some("thinking"), r#"{"delta":"hm"}"#),
            UpstreamChatItem::Event { seq: 4, .. }
        ));
    }

    #[test]
    fn unknown_or_malformed_events_never_become_answer_text() {
        assert_eq!(
            event("tool_call", json!({"seq": 3, "delta": "rm -rf /"})),
            UpstreamChatItem::Unknown
        );
        assert_eq!(
            event("answer", json!({"delta": "no sequence"})),
            UpstreamChatItem::Unknown
        );
        assert_eq!(
            event("answer", json!({"seq": 3})),
            UpstreamChatItem::Unknown
        );
        assert_eq!(
            map_event(None, Some("answer"), "not json"),
            UpstreamChatItem::Unknown
        );
        assert_eq!(
            event("references", json!({"seq": 3, "references": "oops"})),
            UpstreamChatItem::Unknown
        );
    }

    #[test]
    fn unavailable_references_drop_their_excerpt() {
        let item = event(
            "references",
            json!({"seq": 1, "references": [{
                "index": 1, "handle": "chunk://1", "chunkId": "c", "documentId": "d",
                "knowledgeBaseId": "k", "documentTitle": "T", "knowledgeBaseName": "K",
                "chunkIndex": 2, "excerpt": "secret", "score": 0.5, "startOffset": 0,
                "endOffset": 6, "sourceLocator": {"kind": "pdf", "page": 4}, "available": false
            }]}),
        );
        let UpstreamChatItem::Event { event, .. } = item else {
            panic!("references expected");
        };
        let KnowledgeHubChatEvent::References { references } = *event else {
            panic!("references expected");
        };
        assert_eq!(references[0].excerpt, "");
        assert!(!references[0].available);
        assert_eq!(references[0].source_locator.as_ref().unwrap().page, Some(4));
    }
}
