//! The KCoder knowledge-server contract as a Rust trait. Adapters map it onto a concrete
//! server; the service layer owns connections, tokens, refresh and capability intersection.
use crate::error::SourceResult;
use async_trait::async_trait;
use kcoder_types::knowledge_hub::{
    KnowledgeHubAdapterKind, KnowledgeHubChatEvent, KnowledgeHubChatMessage,
    KnowledgeHubChatSession, KnowledgeHubChunk, KnowledgeHubClassificationLevel,
    KnowledgeHubDocument, KnowledgeHubDocumentPreview, KnowledgeHubDocumentStatusKind,
    KnowledgeHubKbSettings, KnowledgeHubKnowledgeBase, KnowledgeHubPrincipal,
    KnowledgeHubSearchDiagnostics, KnowledgeHubSearchHit, KnowledgeHubServerIdentity,
    KnowledgeHubServerLimits, KnowledgeHubWorkspace,
};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use zeroize::Zeroizing;

/// Access and refresh token pair. Never logged; zeroized on drop.
#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TokenPair {
    pub access_token: Zeroizing<String>,
    pub refresh_token: Zeroizing<String>,
    /// Local wall-clock estimate of access token expiry (milliseconds since the epoch).
    pub access_expires_at_ms: i64,
    pub refresh_expires_at_ms: i64,
    pub session_id: String,
}

impl std::fmt::Debug for TokenPair {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("TokenPair")
            .field("access_expires_at_ms", &self.access_expires_at_ms)
            .field("refresh_expires_at_ms", &self.refresh_expires_at_ms)
            .finish_non_exhaustive()
    }
}

/// Server-confirmed account facts returned by login and refresh.
#[derive(Debug, Clone)]
pub struct LoginOutcome {
    pub tokens: TokenPair,
    pub principal: KnowledgeHubPrincipal,
    pub workspaces: Vec<KnowledgeHubWorkspace>,
    pub active_workspace_id: Option<String>,
}

/// Current account as reported by `me`.
#[derive(Debug, Clone)]
pub struct Me {
    pub principal: KnowledgeHubPrincipal,
    pub workspaces: Vec<KnowledgeHubWorkspace>,
    pub active_workspace_id: Option<String>,
}

/// Unauthenticated identity and deployment capabilities.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerInfo {
    pub identity: KnowledgeHubServerIdentity,
    /// Server deployment capabilities; absent keys are `false`.
    pub capabilities: BTreeMap<String, bool>,
    pub limits: KnowledgeHubServerLimits,
    pub classification_levels: Vec<KnowledgeHubClassificationLevel>,
}

impl ServerInfo {
    pub(crate) fn supports_query_rewrite(&self) -> bool {
        self.capabilities.get("search") == Some(&true)
            && self.capabilities.get("search.queryRewrite") == Some(&true)
    }
}

/// Authorization and workspace for one request. Workspace selection is explicit per request.
#[derive(Clone, Copy)]
pub struct RequestScope<'a> {
    pub access_token: &'a str,
    pub workspace_id: Option<&'a str>,
}

#[derive(Debug, Clone)]
pub struct Page<T> {
    pub items: Vec<T>,
    pub next_cursor: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct DocFilter {
    pub query: Option<String>,
    pub status: Option<KnowledgeHubDocumentStatusKind>,
}

#[derive(Debug, Clone, Default)]
pub struct SearchRequest {
    pub kb_ids: Vec<String>,
    pub doc_ids: Vec<String>,
    pub query: String,
    pub top_k: Option<u32>,
    /// `hybrid`, `vector` or `keyword`.
    pub mode: Option<String>,
    pub rerank: Option<bool>,
    pub query_rewrite: Option<bool>,
    pub vector_threshold: Option<f64>,
    pub keyword_threshold: Option<f64>,
    pub rerank_threshold: Option<f64>,
}

/// Search hits carry an empty `citation_handle`; the service fills it in with the connection.
#[derive(Debug, Clone)]
pub struct SearchOutcome {
    pub hits: Vec<KnowledgeHubSearchHit>,
    pub rewritten_query: Option<String>,
    pub query_rewrites: Vec<String>,
    pub took_ms: Option<u64>,
    pub diagnostics: Option<KnowledgeHubSearchDiagnostics>,
}

/// One question of a workspace Q&A session.
#[derive(Debug, Clone, Default)]
pub struct ChatTurn {
    pub retry_message_id: Option<String>,
    pub query: String,
    /// Overrides the session's knowledge bases for this turn when not empty.
    pub kb_ids: Vec<String>,
    pub doc_ids: Vec<String>,
}

/// New knowledge base fields. Omitted values take the server defaults.
#[derive(Debug, Clone, Default)]
pub struct KbDraft {
    pub embedding_model_id: Option<String>,
    pub chat_model_id: Option<String>,
    pub rerank_model_id: Option<String>,
    pub workspace_readable: Option<bool>,
    pub name: String,
    pub description: Option<String>,
    pub classification: Option<u8>,
}

/// Partial knowledge base update; `None` leaves a field unchanged.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KbPatch {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace_readable: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub classification: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub settings: Option<KnowledgeHubKbSettings>,
}

/// Partial document update; `None` leaves a field unchanged.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct DocPatch {
    pub title: Option<String>,
    pub classification: Option<u8>,
}

/// Conditional chunk update. The expectations make the server refuse a stale edit.
#[derive(Debug, Clone, Default)]
pub struct ChunkPatch {
    pub content: Option<String>,
    pub enabled: Option<bool>,
    pub expected_content_hash: Option<String>,
    pub expected_updated_at: Option<String>,
}

/// Body of a document creation request.
pub enum UploadPayload {
    /// A multipart file body built for this attempt; see [`crate::upload::UploadFile`].
    File(crate::transport::StreamBody),
    Url {
        url: String,
    },
    Text {
        title: String,
        content: String,
    },
}

pub struct UploadRequest {
    pub title: Option<String>,
    pub classification: Option<u8>,
    pub payload: UploadPayload,
}

/// Server answer to a document creation. `duplicate` means the knowledge base already held
/// the same content and `document` is that existing document.
#[derive(Debug, Clone)]
pub struct UploadReceipt {
    pub document: KnowledgeHubDocument,
    pub duplicate: bool,
    pub replayed: bool,
    pub http_status: u16,
    pub request_id: Option<String>,
}

/// Result of a conditional chunk update.
#[derive(Debug, Clone)]
pub enum ChunkUpdateOutcome {
    Updated(KnowledgeHubChunk),
    /// The chunk changed since it was read; `current` is the server's version when it sent one.
    Conflict(Option<KnowledgeHubChunk>),
}

/// One item read from an upstream answer stream.
#[derive(Debug, Clone, PartialEq)]
pub enum UpstreamChatItem {
    /// Keep-alive or other traffic that carries no event; it proves the stream is alive.
    KeepAlive,
    /// An event kind or payload this KCoder version does not understand. Never rendered.
    Unknown,
    /// A mapped event with the server's sequence number. `references` carry empty handles.
    Event {
        seq: u64,
        event: Box<KnowledgeHubChatEvent>,
    },
}

/// A live answer stream from the server. Dropping it closes the connection without
/// stopping the run.
#[async_trait]
pub trait ChatEventSource: Send {
    /// The next item, or `None` once the server closed the stream.
    async fn next(&mut self) -> SourceResult<Option<UpstreamChatItem>>;
}

/// Minimal knowledge-server contract (design §4.4, §5). Every method returns a unified
/// [`crate::SourceError`]; a `sessionExpired` error from an authenticated call means the access
/// token was rejected before the server performed any side effect.
#[async_trait]
pub trait KnowledgeSourceAdapter: Send + Sync {
    async fn console(
        &self,
        scope: RequestScope<'_>,
        request: &kcoder_types::knowledge_hub::KnowledgeHubConsoleParams,
    ) -> SourceResult<serde_json::Value>;
    async fn download(&self, scope: RequestScope<'_>, id: &str) -> SourceResult<reqwest::Response>;
    fn kind(&self) -> KnowledgeHubAdapterKind;
    /// Unauthenticated identification; fails with `unsupported` for other products.
    async fn identify(&self) -> SourceResult<ServerInfo>;
    /// Read deployment metadata for an already identified connection.
    async fn server_info(&self) -> SourceResult<ServerInfo> {
        self.identify().await
    }
    async fn login(&self, username: &str, password: &str) -> SourceResult<LoginOutcome>;
    async fn refresh(&self, refresh_token: &str) -> SourceResult<LoginOutcome>;
    async fn logout(&self, access_token: &str) -> SourceResult<()>;
    async fn me(&self, scope: RequestScope<'_>) -> SourceResult<Me>;
    async fn kb_list(
        &self,
        scope: RequestScope<'_>,
        query: Option<&str>,
        cursor: Option<&str>,
        page_size: Option<u32>,
    ) -> SourceResult<Page<KnowledgeHubKnowledgeBase>>;
    async fn kb_get(
        &self,
        scope: RequestScope<'_>,
        kb_id: &str,
    ) -> SourceResult<KnowledgeHubKnowledgeBase>;
    async fn doc_list(
        &self,
        scope: RequestScope<'_>,
        kb_id: &str,
        filter: &DocFilter,
        cursor: Option<&str>,
        page_size: Option<u32>,
    ) -> SourceResult<Page<KnowledgeHubDocument>>;
    async fn doc_get(
        &self,
        scope: RequestScope<'_>,
        doc_id: &str,
    ) -> SourceResult<KnowledgeHubDocument>;
    /// Missing or invisible IDs are omitted, never reported as errors.
    async fn doc_status_batch(
        &self,
        scope: RequestScope<'_>,
        doc_ids: &[String],
    ) -> SourceResult<Vec<KnowledgeHubDocument>>;
    async fn doc_preview(
        &self,
        scope: RequestScope<'_>,
        doc_id: &str,
    ) -> SourceResult<KnowledgeHubDocumentPreview>;
    async fn chunk_list(
        &self,
        scope: RequestScope<'_>,
        doc_id: &str,
        cursor: Option<&str>,
        page_size: Option<u32>,
    ) -> SourceResult<Page<KnowledgeHubChunk>>;
    async fn chunk_get(
        &self,
        scope: RequestScope<'_>,
        chunk_id: &str,
    ) -> SourceResult<KnowledgeHubChunk>;
    async fn search(
        &self,
        scope: RequestScope<'_>,
        request: &SearchRequest,
    ) -> SourceResult<SearchOutcome>;
    /// Sessions of the caller in the scope's workspace, most recent first. References in
    /// later reads carry empty citation handles; the service fills them in.
    async fn chat_session_list(
        &self,
        scope: RequestScope<'_>,
        cursor: Option<&str>,
        page_size: Option<u32>,
    ) -> SourceResult<Page<KnowledgeHubChatSession>>;
    async fn chat_session_create(
        &self,
        scope: RequestScope<'_>,
        title: Option<&str>,
        kb_ids: &[String],
    ) -> SourceResult<KnowledgeHubChatSession>;
    /// Deletes the session and its messages; an active run is stopped by the server.
    async fn chat_session_delete(
        &self,
        scope: RequestScope<'_>,
        session_id: &str,
    ) -> SourceResult<()>;
    /// Newest page (or the page before `before`) in chronological order.
    async fn chat_messages(
        &self,
        scope: RequestScope<'_>,
        session_id: &str,
        before: Option<&str>,
        page_size: Option<u32>,
    ) -> SourceResult<Page<KnowledgeHubChatMessage>>;
    /// Start a run and return its stream. A busy session fails with `conflict`
    /// (`sessionBusy`) before any stream bytes.
    async fn chat_start(
        &self,
        scope: RequestScope<'_>,
        session_id: &str,
        turn: &ChatTurn,
    ) -> SourceResult<Box<dyn ChatEventSource>>;
    /// Re-attach to the active run, replaying events after `after_seq`; `None` when no run
    /// is active.
    async fn chat_attach(
        &self,
        scope: RequestScope<'_>,
        session_id: &str,
        after_seq: u64,
    ) -> SourceResult<Option<Box<dyn ChatEventSource>>>;
    /// Cancel the active run; `false` when none was active.
    async fn chat_stop(&self, scope: RequestScope<'_>, session_id: &str) -> SourceResult<bool>;

    // Writes. `operation_id` becomes the request ID (and the idempotency key of creating
    // endpoints) so a lost receipt can be reconciled against the server.

    async fn kb_create(
        &self,
        scope: RequestScope<'_>,
        operation_id: &str,
        draft: &KbDraft,
    ) -> SourceResult<KnowledgeHubKnowledgeBase>;
    async fn kb_update(
        &self,
        scope: RequestScope<'_>,
        operation_id: &str,
        kb_id: &str,
        patch: &KbPatch,
    ) -> SourceResult<KnowledgeHubKnowledgeBase>;
    /// Asynchronous delete: the knowledge base is returned in `deleting` state.
    async fn kb_delete(
        &self,
        scope: RequestScope<'_>,
        operation_id: &str,
        kb_id: &str,
    ) -> SourceResult<KnowledgeHubKnowledgeBase>;
    /// Create a document. A duplicate is a receipt, not an error.
    async fn doc_create(
        &self,
        scope: RequestScope<'_>,
        operation_id: &str,
        kb_id: &str,
        request: UploadRequest,
    ) -> SourceResult<UploadReceipt>;
    async fn doc_update(
        &self,
        scope: RequestScope<'_>,
        operation_id: &str,
        doc_id: &str,
        patch: &DocPatch,
    ) -> SourceResult<KnowledgeHubDocument>;
    /// `delete`, `reparse` or `cancel`; returns the document's new state.
    async fn doc_action(
        &self,
        scope: RequestScope<'_>,
        operation_id: &str,
        doc_id: &str,
        action: DocAction,
    ) -> SourceResult<KnowledgeHubDocument>;
    async fn chunk_update(
        &self,
        scope: RequestScope<'_>,
        operation_id: &str,
        chunk_id: &str,
        patch: &ChunkPatch,
    ) -> SourceResult<ChunkUpdateOutcome>;
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DocAction {
    Delete,
    Reparse,
    Cancel,
}
