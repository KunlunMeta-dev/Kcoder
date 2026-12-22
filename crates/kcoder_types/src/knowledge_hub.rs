//! Server knowledge base (Knowledge Hub) records shared by the target service and protocol.
//!
//! These are projections of a remote knowledge server. They never carry credentials or
//! token references; the target-side connection store keeps those privately.
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[path = "knowledge_hub_write.rs"]
mod write;
pub use write::*;
#[path = "knowledge_hub_citation.rs"]
mod citation;
pub use citation::*;
#[path = "knowledge_hub_settings.rs"]
mod settings;
pub use settings::*;

/// Adapter that maps the KCoder knowledge-server contract to a concrete server.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub enum KnowledgeHubAdapterKind {
    #[serde(rename = "kunlun-kb")]
    KunlunKb,
}

impl KnowledgeHubAdapterKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::KunlunKb => "kunlun-kb",
        }
    }
}

/// Local view of a connection's session. Server facts are confirmed only by requests.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub enum KnowledgeHubConnectionState {
    /// Tokens are stored and were last accepted (or not yet rejected).
    Active,
    /// Refresh failed or tokens were lost; only a new login can continue.
    ReloginRequired,
    /// The user signed out; tokens were deleted and the record is kept for re-login.
    SignedOut,
    /// The server no longer satisfies the adapter's minimum contract.
    Incompatible,
}

/// Where a connection's token pair is stored on the target.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub enum KnowledgeHubTokenStorage {
    /// Operating-system credential store.
    Keyring,
    /// Private target file (not encrypted).
    File,
}

/// The server account a connection is pinned to.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubPrincipal {
    pub user_id: String,
    /// Account name as reported by the server (not necessarily what was typed).
    pub login: String,
    pub display_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub email: Option<String>,
    /// Server-level role, e.g. `admin` or `user`.
    pub role: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub clearance: Option<u8>,
    #[serde(default)]
    pub must_change_password: bool,
}

/// A workspace (tenant) the principal belongs to.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubWorkspace {
    pub id: String,
    pub name: String,
    /// Workspace role, e.g. `owner`, `editor` or `viewer`.
    pub role: String,
    #[serde(default)]
    pub implicit: bool,
}

/// Silently recorded server identity.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubServerIdentity {
    pub product: String,
    pub version: String,
    pub api_version: String,
}

/// Non-secret connection summary. Token references never leave the target.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubConnection {
    pub connection_id: String,
    pub display_name: String,
    pub adapter: KnowledgeHubAdapterKind,
    /// Normalized origin (scheme, host and port) plus an optional base path.
    pub base_url: String,
    /// Plain HTTP to a private-network address; clients show a one-line warning.
    pub insecure_transport: bool,
    pub principal: KnowledgeHubPrincipal,
    pub workspaces: Vec<KnowledgeHubWorkspace>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_workspace_id: Option<String>,
    pub server_identity: KnowledgeHubServerIdentity,
    pub state: KnowledgeHubConnectionState,
    pub token_storage: KnowledgeHubTokenStorage,
    pub revision: u64,
    pub created_at_ms: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_success_at_ms: Option<i64>,
}

/// Unified failure classes for every knowledge-server operation.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub enum KnowledgeHubErrorCode {
    Unreachable,
    TlsUntrusted,
    InvalidCredentials,
    SessionExpired,
    Forbidden,
    NotFound,
    Conflict,
    PayloadTooLarge,
    RateLimited,
    ServerError,
    IncompatibleResponse,
    Unsupported,
    InvalidRequest,
}

/// Redacted failure detail. Messages never contain credentials or token material.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubError {
    pub code: KnowledgeHubErrorCode,
    pub message: String,
    pub retryable: bool,
    /// Finer machine-readable cause, e.g. `accountLocked`, `httpsRequired`, `revisionMismatch`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    /// Server error code from its uniform envelope, when one was returned.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub upstream_code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub request_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retry_after_secs: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<u64>,
    /// File extensions the server accepts, from an unsupported-media-type answer.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub supported_file_types: Option<Vec<String>>,
    /// Endpoint family that returned an unexpected shape.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub endpoint: Option<String>,
    /// Write operation this failure belongs to; with reason `unknownOutcome` the operation
    /// may have been applied and must be reconciled, never resent blindly.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub operation_id: Option<String>,
}

impl KnowledgeHubErrorCode {
    /// Whether a caller may retry the same request unchanged.
    pub const fn retryable_by_default(self) -> bool {
        matches!(
            self,
            Self::Unreachable | Self::RateLimited | Self::ServerError
        )
    }
}

impl KnowledgeHubError {
    pub fn new(code: KnowledgeHubErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            retryable: code.retryable_by_default(),
            reason: None,
            upstream_code: None,
            request_id: None,
            retry_after_secs: None,
            limit: None,
            supported_file_types: None,
            endpoint: None,
            operation_id: None,
        }
    }

    pub fn with_reason(mut self, reason: impl Into<String>) -> Self {
        self.reason = Some(reason.into());
        self
    }

    pub fn with_endpoint(mut self, endpoint: impl Into<String>) -> Self {
        self.endpoint = Some(endpoint.into());
        self
    }

    pub fn has_reason(&self, reason: &str) -> bool {
        self.reason.as_deref() == Some(reason)
    }
}

impl std::fmt::Display for KnowledgeHubError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{:?}: {}", self.code, self.message)
    }
}

impl std::error::Error for KnowledgeHubError {}

/// Why an operation is unavailable. Clients translate this into one sentence.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub enum KnowledgeHubCapabilityReason {
    AdapterUnsupported,
    ServerFeatureDisabled,
    RoleRequired,
    SessionExpired,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubCapability {
    pub supported: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<KnowledgeHubCapabilityReason>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubServerLimits {
    pub max_upload_bytes: u64,
    pub max_search_top_k: u32,
    pub max_page_size: u32,
    pub max_batch_ids: u32,
    /// Lowercase file extensions (without dots) the server accepts for file uploads,
    /// sorted. Absent when the server does not publish them: the type is then unknown and
    /// only the server's answer decides.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub supported_file_types: Option<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubClassificationLevel {
    pub level: u8,
    pub key: String,
    pub label: String,
}

/// Caller's effective access to one knowledge base, as reported by the server.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubKbAccess {
    pub role: String,
    pub can_read: bool,
    pub can_upload: bool,
    pub can_edit: bool,
    pub can_manage: bool,
}

/// Capability description: adapter ∩ server ∩ account ∩ negotiated protocol. A hint only;
/// the server's 403 remains authoritative.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubCapabilities {
    pub operations: BTreeMap<String, KnowledgeHubCapability>,
    pub limits: KnowledgeHubServerLimits,
    pub classification_levels: Vec<KnowledgeHubClassificationLevel>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kb_access: Option<KnowledgeHubKbAccess>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubKbStats {
    pub document_count: u64,
    pub chunk_count: u64,
    pub processing_count: u64,
    pub failed_count: u64,
    pub storage_bytes: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubRetrievalSettings {
    pub mode: String,
    pub top_k: u32,
    pub rerank_enabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub query_rewrite: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubChunkingSettings {
    pub strategy: String,
    pub chunk_size: u32,
    pub chunk_overlap: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubKnowledgeBase {
    pub id: String,
    pub workspace_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_readable: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chat_model_id: Option<String>,
    pub name: String,
    #[serde(default)]
    pub description: String,
    /// `active` or `deleting`.
    pub status: String,
    pub classification: u8,
    pub stats: KnowledgeHubKbStats,
    pub access: KnowledgeHubKbAccess,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retrieval: Option<KnowledgeHubRetrievalSettings>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chunking: Option<KnowledgeHubChunkingSettings>,
    /// Editable server settings are returned with a manager's detail read.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub settings: Option<KnowledgeHubKbSettings>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rerank_model_configured: Option<bool>,
    pub created_at: String,
    pub updated_at: String,
}

/// Unified document status. Unknown future server values map to `unknown`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub enum KnowledgeHubDocumentStatusKind {
    Queued,
    Processing,
    Finalizing,
    Ready,
    Failed,
    Cancelled,
    Deleting,
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubDocumentError {
    pub code: String,
    pub message: String,
    pub retryable: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubDocumentWarning {
    pub code: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubDocument {
    pub id: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub warnings: Vec<KnowledgeHubDocumentWarning>,
    pub kb_id: String,
    pub workspace_id: String,
    pub title: String,
    /// `file`, `url` or `text`.
    pub source_type: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mime_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file_size: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_url: Option<String>,
    pub classification: u8,
    pub status: KnowledgeHubDocumentStatusKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stage: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub progress: Option<u8>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<KnowledgeHubDocumentError>,
    pub chunk_count: u64,
    pub created_at: String,
    pub updated_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub processed_at: Option<String>,
    /// Server content digest, e.g. `sha256:<hex>`; used to reconcile uploads.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content_hash: Option<String>,
}

/// Compact status projection for bounded polling.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubDocumentStatus {
    pub id: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub warnings: Vec<KnowledgeHubDocumentWarning>,
    pub status: KnowledgeHubDocumentStatusKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stage: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub progress: Option<u8>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<KnowledgeHubDocumentError>,
    pub chunk_count: u64,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubDocumentPreview {
    /// Currently always `markdown`.
    pub format: String,
    pub content: String,
    pub truncated: bool,
    pub bytes: u64,
}

/// Where a chunk came from inside its original file, when the server knows.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubSourceLocator {
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub page: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubChunk {
    pub id: String,
    pub doc_id: String,
    pub kb_id: String,
    pub doc_title: String,
    pub kb_name: String,
    pub index: u32,
    pub chunk_type: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_id: Option<String>,
    pub content: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start_offset: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end_offset: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_locator: Option<KnowledgeHubSourceLocator>,
    pub classification: u8,
    pub enabled: bool,
    pub updated_at: String,
    /// Server content digest (`sha256:<hex>`); conditional edits send it back as expected.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content_hash: Option<String>,
    /// Whether a person edited the content after parsing.
    #[serde(default)]
    pub edited: bool,
    /// Stable citation handle `kh1:<connection>:<workspace>:<kb>:<doc>:<chunk>`.
    pub citation_handle: String,
}

/// `[start, end)` offsets in Unicode code points.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubTextSpan {
    pub start: u32,
    pub end: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubSnippet {
    pub text: String,
    pub highlights: Vec<KnowledgeHubTextSpan>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubSearchScores {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vector: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub keyword: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rerank: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fused: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubSearchHit {
    pub chunk_id: String,
    pub doc_id: String,
    pub kb_id: String,
    pub doc_title: String,
    pub kb_name: String,
    pub index: u32,
    pub content: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_content: Option<String>,
    pub score: f64,
    #[serde(default)]
    pub scores: KnowledgeHubSearchScores,
    /// `vector`, `keyword` or `hybrid`.
    pub match_type: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start_offset: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end_offset: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_locator: Option<KnowledgeHubSourceLocator>,
    #[serde(default)]
    pub highlights: Vec<KnowledgeHubTextSpan>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snippet: Option<KnowledgeHubSnippet>,
    pub citation_handle: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubSearchDiagnostics {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vector_skipped: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rerank_error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rerank_outcome: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub keyword_skipped: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub query_rewrite_outcome: Option<KnowledgeHubQueryRewriteOutcome>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub enum KnowledgeHubQueryRewriteOutcome {
    Ok,
    Unchanged,
    NoModel,
    ModelError,
}

impl KnowledgeHubQueryRewriteOutcome {
    pub fn from_code(code: &str) -> Option<Self> {
        match code {
            "ok" => Some(Self::Ok),
            "unchanged" => Some(Self::Unchanged),
            "no_model" => Some(Self::NoModel),
            "model_error" => Some(Self::ModelError),
            _ => None,
        }
    }

    pub fn code(self) -> &'static str {
        match self {
            Self::Ok => "ok",
            Self::Unchanged => "unchanged",
            Self::NoModel => "no_model",
            Self::ModelError => "model_error",
        }
    }
}

/// Resolved citation target. `available=false` means the chunk is gone or no longer readable.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubCitation {
    pub kb_id: String,
    pub kb_name: String,
    pub doc_id: String,
    pub doc_title: String,
    pub chunk_id: String,
    pub chunk_index: u32,
    pub excerpt: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start_offset: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end_offset: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_locator: Option<KnowledgeHubSourceLocator>,
}

/// A workspace Q&A session on the knowledge server. Sessions are private to the account
/// that created them and live on the server; KCoder keeps no copy.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubChatSession {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chat_model_id: Option<String>,
    pub workspace_id: String,
    /// Empty until the user or the server's title generation sets one.
    pub title: String,
    pub kb_ids: Vec<String>,
    /// Whether the server reports an active answer run in this session.
    pub running: bool,
    pub created_at: String,
    pub updated_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_message_at: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub enum KnowledgeHubChatRole {
    User,
    Assistant,
    /// A role this KCoder version does not know; rendered neutrally.
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub enum KnowledgeHubChatMessageStatus {
    Complete,
    /// The server is still generating; attach to the session's stream for the rest.
    Streaming,
    Cancelled,
    Failed,
    Unknown,
}

/// A failure reported by the knowledge server for one answer, e.g. `timeout`,
/// `interrupted` or `model_error`. The message is bounded display text.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubChatFailure {
    pub code: String,
    pub message: String,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubChatUsage {
    pub prompt_tokens: u64,
    pub completion_tokens: u64,
}

/// One source of an answer. `index` matches the `[^n]` markers in the answer text.
/// `available=false` means the caller can no longer read the chunk; the excerpt is empty.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubChatReference {
    pub index: u32,
    pub kb_id: String,
    pub kb_name: String,
    pub doc_id: String,
    pub doc_title: String,
    pub chunk_id: String,
    pub chunk_index: u32,
    pub excerpt: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub score: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start_offset: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end_offset: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_locator: Option<KnowledgeHubSourceLocator>,
    pub available: bool,
    /// `kh1:` handle in the workspace the answer was produced in.
    pub citation_handle: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubChatMessage {
    pub id: String,
    pub session_id: String,
    pub role: KnowledgeHubChatRole,
    /// Markdown; citations appear as `[^n]`.
    pub content: String,
    pub references: Vec<KnowledgeHubChatReference>,
    pub status: KnowledgeHubChatMessageStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<KnowledgeHubChatFailure>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage: Option<KnowledgeHubChatUsage>,
    pub created_at: String,
}

/// Server-side stage of an answer run, shown as a status line.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub enum KnowledgeHubChatStage {
    Rewriting,
    Retrieving,
    Reranking,
    Generating,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub enum KnowledgeHubChatFinishReason {
    Stop,
    /// The model hit its output limit; the answer may be cut off.
    Length,
    Cancelled,
    Error,
    /// Retrieval found nothing; the answer is the server's no-match reply.
    NoMatch,
    Unknown,
}

/// One event of a workspace Q&A stream. Upstream events of other kinds are never forwarded;
/// the target counts them in `unknownEvents` and never renders them as answer text.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub enum KnowledgeHubChatEvent {
    /// The server accepted the turn and created its messages.
    #[serde(rename_all = "camelCase")]
    Started {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        run_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        user_message_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        assistant_message_id: Option<String>,
    },
    Progress {
        stage: KnowledgeHubChatStage,
    },
    #[serde(rename_all = "camelCase")]
    Diagnostics {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        rerank_outcome: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        vector_skipped: Option<bool>,
    },
    /// Sent once before the first answer delta.
    References {
        references: Vec<KnowledgeHubChatReference>,
    },
    /// Model reasoning, shown collapsed.
    Thinking {
        delta: String,
    },
    /// Markdown answer text.
    Answer {
        delta: String,
    },
    SessionTitle {
        title: String,
    },
    /// The server reported a failure for this answer; `complete` follows.
    Error {
        error: KnowledgeHubChatFailure,
    },
    /// The run finished on the server (also after a stop). Always the last event.
    #[serde(rename_all = "camelCase")]
    Complete {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        message_id: Option<String>,
        finish_reason: KnowledgeHubChatFinishReason,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        usage: Option<KnowledgeHubChatUsage>,
        unknown_events: u32,
        duplicate_events: u32,
    },
    /// The stream to the server ended before the run finished (network loss, idle timeout,
    /// size limit). The run may continue on the server: attach again or read the messages.
    #[serde(rename_all = "camelCase")]
    Interrupted {
        error: KnowledgeHubError,
        unknown_events: u32,
        duplicate_events: u32,
    },
}

impl KnowledgeHubChatEvent {
    /// `complete` and `interrupted` end a stream.
    pub fn is_terminal(&self) -> bool {
        matches!(self, Self::Complete { .. } | Self::Interrupted { .. })
    }
}

/// Most knowledge bases one session may select, across all connections and workspaces.
pub const KNOWLEDGE_HUB_MAX_SESSION_SCOPES: usize = 8;
/// Most knowledge bases one session scope may list.
pub const KNOWLEDGE_HUB_MAX_SESSION_SCOPE_KBS: usize = 20;
const MAX_ID_BYTES: usize = 128;

/// Bounded opaque identifier: no separators that would break citation handles or paths.
pub fn valid_knowledge_hub_identifier(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= MAX_ID_BYTES
        && !value.starts_with('.')
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
}

/// One knowledge base selection saved with a session: the agent tool may read only these
/// knowledge bases, in this workspace, through this target-side connection.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubSessionScope {
    pub connection_id: String,
    pub workspace_id: String,
    pub kb_ids: Vec<String>,
}

/// Validate and canonicalize a session selection: bounded, valid IDs, no duplicate
/// `(connection, workspace)` scopes and no duplicate knowledge bases. Empty means none.
pub fn normalize_knowledge_hub_session_selection(
    scopes: Vec<KnowledgeHubSessionScope>,
) -> Result<Vec<KnowledgeHubSessionScope>, &'static str> {
    let mut normalized: Vec<KnowledgeHubSessionScope> = Vec::with_capacity(scopes.len());
    let mut total = 0usize;
    for mut scope in scopes {
        if !valid_knowledge_hub_identifier(&scope.connection_id)
            || !valid_knowledge_hub_identifier(&scope.workspace_id)
        {
            return Err("knowledge hub selection has an invalid connection or workspace ID");
        }
        if scope.kb_ids.is_empty() || scope.kb_ids.len() > KNOWLEDGE_HUB_MAX_SESSION_SCOPE_KBS {
            return Err("each knowledge hub selection scope must list 1-20 knowledge bases");
        }
        if !scope
            .kb_ids
            .iter()
            .all(|id| valid_knowledge_hub_identifier(id))
        {
            return Err("knowledge hub selection has an invalid knowledge base ID");
        }
        scope.kb_ids.sort();
        scope.kb_ids.dedup();
        if normalized.iter().any(|existing| {
            existing.connection_id == scope.connection_id
                && existing.workspace_id == scope.workspace_id
        }) {
            return Err("knowledge hub selection repeats a connection workspace");
        }
        total += scope.kb_ids.len();
        normalized.push(scope);
    }
    if total > KNOWLEDGE_HUB_MAX_SESSION_SCOPES {
        return Err("a session may select at most 8 knowledge bases");
    }
    Ok(normalized)
}

/// Stable citation handle `kh1:<connection>:<workspace>:<kb>:<doc>:<chunk>`. It carries no
/// server address or token; the connection ID is meaningful only on its run target.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KnowledgeHubCitationHandle {
    pub connection_id: String,
    pub workspace_id: String,
    pub kb_id: String,
    pub doc_id: String,
    pub chunk_id: String,
}

impl KnowledgeHubCitationHandle {
    pub const PREFIX: &'static str = "kh1";
    const MAX_BYTES: usize = 5 * (MAX_ID_BYTES + 1) + 3;

    #[expect(
        clippy::result_large_err,
        reason = "KnowledgeHubError is the shared wire error; boxing it only adds indirection on a rare path"
    )]
    pub fn parse(value: &str) -> Result<Self, KnowledgeHubError> {
        let invalid = || {
            KnowledgeHubError::new(
                KnowledgeHubErrorCode::InvalidRequest,
                "invalid citation handle",
            )
            .with_reason("invalidHandle")
        };
        if value.len() > Self::MAX_BYTES {
            return Err(invalid());
        }
        let parts = value.split(':').collect::<Vec<_>>();
        let [prefix, connection, workspace, kb, doc, chunk] = parts.as_slice() else {
            return Err(invalid());
        };
        if *prefix != Self::PREFIX
            || ![connection, workspace, kb, doc, chunk]
                .iter()
                .all(|id| valid_knowledge_hub_identifier(id))
        {
            return Err(invalid());
        }
        Ok(Self {
            connection_id: (*connection).to_owned(),
            workspace_id: (*workspace).to_owned(),
            kb_id: (*kb).to_owned(),
            doc_id: (*doc).to_owned(),
            chunk_id: (*chunk).to_owned(),
        })
    }

    pub fn format(&self) -> String {
        format!(
            "{}:{}:{}:{}:{}:{}",
            Self::PREFIX,
            self.connection_id,
            self.workspace_id,
            self.kb_id,
            self.doc_id,
            self.chunk_id
        )
    }
}

/// Closed server console routes. Paths, headers and credentials are selected by the target.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub enum KnowledgeHubConsoleAction {
    Account,
    UpdateAccount,
    ChangePassword,
    Sessions,
    RevokeSession,
    Workspaces,
    CreateWorkspace,
    UpdateWorkspace,
    DeleteWorkspace,
    WorkspaceMembers,
    SetWorkspaceMember,
    RemoveWorkspaceMember,
    Departments,
    CreateDepartment,
    UpdateDepartment,
    DeleteDepartment,
    DepartmentMembers,
    SetDepartmentMember,
    RemoveDepartmentMember,
    Users,
    User,
    CreateUser,
    UpdateUser,
    DeleteUser,
    UnlockUser,
    ResetPassword,
    Models,
    ModelProviders,
    CreateModel,
    UpdateModel,
    DeleteModel,
    TestModel,
    TestModelDraft,
    Grants,
    SetGrant,
    RemoveGrant,
    EffectiveAccess,
    KbPolicy,
    UpdateKbPolicy,
    System,
    Audit,
    UpdateSession,
    Download,
}

impl KnowledgeHubConsoleAction {
    pub fn is_read(self) -> bool {
        use KnowledgeHubConsoleAction::*;
        matches!(
            self,
            Account
                | Sessions
                | Workspaces
                | WorkspaceMembers
                | Departments
                | DepartmentMembers
                | Users
                | User
                | Models
                | ModelProviders
                | Grants
                | EffectiveAccess
                | KbPolicy
                | System
                | Audit
                | Download
        )
    }
}

/// Request bodies may hold a one-time password or API key. Do not derive Debug.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubConsoleParams {
    pub connection_id: String,
    pub expected_revision: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub operation_id: Option<String>,
    pub action: KnowledgeHubConsoleAction,
    #[serde(default)]
    pub input: std::collections::BTreeMap<String, serde_json::Value>,
}

impl std::fmt::Debug for KnowledgeHubConsoleParams {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("KnowledgeHubConsoleParams")
            .field("action", &self.action)
            .finish_non_exhaustive()
    }
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubConsoleResult {
    pub connection_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
    pub connection_revision: u64,
    pub data: serde_json::Value,
}

impl std::fmt::Debug for KnowledgeHubConsoleResult {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("KnowledgeHubConsoleResult { .. }")
    }
}

#[cfg(test)]
mod session_scope_tests {
    use super::*;

    fn scope(connection: &str, kbs: &[&str]) -> KnowledgeHubSessionScope {
        KnowledgeHubSessionScope {
            connection_id: connection.into(),
            workspace_id: "ws-1".into(),
            kb_ids: kbs.iter().map(|kb| (*kb).to_owned()).collect(),
        }
    }

    #[test]
    fn selection_is_bounded_canonical_and_rejects_invalid_ids() {
        let normalized = normalize_knowledge_hub_session_selection(vec![scope(
            "khc-1",
            &["kb-2", "kb-1", "kb-2"],
        )])
        .unwrap();
        assert_eq!(normalized[0].kb_ids, vec!["kb-1", "kb-2"]);
        assert!(
            normalize_knowledge_hub_session_selection(vec![])
                .unwrap()
                .is_empty()
        );
        for bad in [
            vec![scope("khc-1", &[])],
            vec![scope("khc/1", &["kb-1"])],
            vec![scope("khc-1", &["https://evil.example/kb"])],
            vec![scope("khc-1", &["kb-1"]), scope("khc-1", &["kb-2"])],
            vec![
                scope("khc-1", &["a", "b", "c", "d", "e"]),
                scope("khc-2", &["f", "g", "h", "i"]),
            ],
        ] {
            assert!(normalize_knowledge_hub_session_selection(bad).is_err());
        }
        let wire =
            serde_json::json!({"connectionId":"c","workspaceId":"w","kbIds":["k"],"url":"x"});
        assert!(serde_json::from_value::<KnowledgeHubSessionScope>(wire).is_err());
    }

    #[test]
    fn citation_handles_round_trip_and_reject_malformed_input() {
        let handle = KnowledgeHubCitationHandle {
            connection_id: "khc-1".into(),
            workspace_id: "ws-1".into(),
            kb_id: "kb-1".into(),
            doc_id: "doc-1".into(),
            chunk_id: "chunk-1".into(),
        };
        assert_eq!(
            KnowledgeHubCitationHandle::parse(&handle.format()).unwrap(),
            handle
        );
        for bad in [
            "kh1:a:b:c:d",
            "kh2:a:b:c:d:e",
            "kh1:a:b:c:d:e:f",
            "kh1:a:b:..:d:e",
            "kh1:a:b:c/d:d:e",
            "kh1::b:c:d:e",
        ] {
            assert!(KnowledgeHubCitationHandle::parse(bad).is_err(), "{bad}");
        }
    }
}
