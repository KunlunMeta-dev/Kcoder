//! Server knowledge base (Knowledge Hub) RPC: connections, sign-in, read-only browsing,
//! workspace Q&A and journaled writes.
//!
//! Distinct from the personal Wiki `knowledge/*` namespace. Every result echoes the
//! connection, workspace and connection revision it was produced for, so clients can
//! drop stale results after an await.
pub use kcoder_types::knowledge_hub::*;
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Connections, sign-in, session management, read-only browsing and retrieval tests.
pub const CAPABILITY_KNOWLEDGE_HUB_V1: &str = "knowledgeHubV1";
/// Per-session knowledge base selection (`Thread.knowledgeHubSelection`, set through
/// `thread/metadata/update`) and the read-only `KnowledgeServer` agent tool.
pub const CAPABILITY_KNOWLEDGE_HUB_AGENT_TOOL_V1: &str = "knowledgeHubAgentToolV1";
/// Standalone search query rewriting and explicit connection capability refresh.
pub const CAPABILITY_KNOWLEDGE_HUB_QUERY_REWRITE_V1: &str = "knowledgeHubQueryRewriteV1";
/// Workspace Q&A: server-side sessions, streamed answers (`knowledgeHub/chat/event`), stop,
/// attach and detach.
pub const CAPABILITY_KNOWLEDGE_HUB_CHAT_V1: &str = "knowledgeHubChatV1";
/// Writes (knowledge bases, documents, chunk edits) with the target-side operation journal:
/// `operation/list`, `operation/read`, `operation/reconcile` and
/// `knowledgeHub/operation/progress`.
pub const CAPABILITY_KNOWLEDGE_HUB_WRITE_V1: &str = "knowledgeHubWriteV1";
/// Editable chunking, retrieval and answer settings on knowledge bases.
pub const CAPABILITY_KNOWLEDGE_HUB_KB_SETTINGS_V1: &str = "knowledgeHubKbSettingsV1";

#[path = "knowledge_hub_write.rs"]
mod write;
pub use write::*;

pub const CAPABILITY_KNOWLEDGE_HUB_CONSOLE_V1: &str = "knowledgeHubConsoleV1";

pub mod knowledge_hub_method {
    pub const CONSOLE_READ: &str = "knowledgeHub/console/read";
    pub const CONSOLE_WRITE: &str = "knowledgeHub/console/write";
    pub const CONNECTION_LIST: &str = "knowledgeHub/connection/list";
    pub const ACCOUNT_LOGIN: &str = "knowledgeHub/account/login";
    pub const ACCOUNT_LOGOUT: &str = "knowledgeHub/account/logout";
    pub const CONNECTION_REMOVE: &str = "knowledgeHub/connection/remove";
    pub const CONNECTION_RENAME: &str = "knowledgeHub/connection/rename";
    pub const CONNECTION_REFRESH: &str = "knowledgeHub/connection/refresh";
    pub const WORKSPACE_SELECT: &str = "knowledgeHub/workspace/select";
    pub const CAPABILITIES_READ: &str = "knowledgeHub/capabilities/read";
    pub const KB_LIST: &str = "knowledgeHub/kb/list";
    pub const KB_READ: &str = "knowledgeHub/kb/read";
    pub const DOC_LIST: &str = "knowledgeHub/doc/list";
    pub const DOC_READ: &str = "knowledgeHub/doc/read";
    pub const DOC_STATUS_BATCH: &str = "knowledgeHub/doc/statusBatch";
    pub const DOC_PREVIEW: &str = "knowledgeHub/doc/preview";
    pub const CHUNK_LIST: &str = "knowledgeHub/chunk/list";
    pub const CHUNK_READ: &str = "knowledgeHub/chunk/read";
    pub const SEARCH_TEST: &str = "knowledgeHub/search/test";
    pub const CITATION_RESOLVE: &str = "knowledgeHub/citation/resolve";
    pub const SESSION_LIST: &str = "knowledgeHub/session/list";
    pub const SESSION_CREATE: &str = "knowledgeHub/session/create";
    pub const SESSION_MESSAGES: &str = "knowledgeHub/session/messages";
    pub const SESSION_DELETE: &str = "knowledgeHub/session/delete";
    pub const CHAT_START: &str = "knowledgeHub/chat/start";
    pub const CHAT_STOP: &str = "knowledgeHub/chat/stop";
    pub const CHAT_ATTACH: &str = "knowledgeHub/chat/attach";
    pub const CHAT_DETACH: &str = "knowledgeHub/chat/detach";
    pub const KB_CREATE: &str = "knowledgeHub/kb/create";
    pub const KB_UPDATE: &str = "knowledgeHub/kb/update";
    pub const KB_DELETE: &str = "knowledgeHub/kb/delete";
    pub const DOC_UPLOAD: &str = "knowledgeHub/doc/upload";
    pub const DOC_UPDATE: &str = "knowledgeHub/doc/update";
    pub const DOC_DELETE: &str = "knowledgeHub/doc/delete";
    pub const DOC_REPARSE: &str = "knowledgeHub/doc/reparse";
    pub const DOC_CANCEL: &str = "knowledgeHub/doc/cancel";
    pub const CHUNK_UPDATE: &str = "knowledgeHub/chunk/update";
    pub const OPERATION_LIST: &str = "knowledgeHub/operation/list";
    pub const OPERATION_READ: &str = "knowledgeHub/operation/read";
    pub const OPERATION_RECONCILE: &str = "knowledgeHub/operation/reconcile";
    /// Notification: a connection was created, changed state, workspace or revision, or removed.
    pub const CONNECTION_CHANGED: &str = "knowledgeHub/connection/changed";
    /// Notification to the client connection that owns the stream: one Q&A stream event.
    pub const CHAT_EVENT: &str = "knowledgeHub/chat/event";
    /// Notification to the client connection that sent the write: upload progress.
    pub const OPERATION_PROGRESS: &str = "knowledgeHub/operation/progress";
}

/// Request methods and whether each is read-only. Unlisted methods are not Knowledge Hub
/// requests. A request that is not read-only must surface an unknown outcome on timeout.
pub const KNOWLEDGE_HUB_METHODS: &[(&str, bool)] = &[
    (knowledge_hub_method::CONSOLE_READ, true),
    (knowledge_hub_method::CONSOLE_WRITE, false),
    (knowledge_hub_method::CONNECTION_LIST, true),
    (knowledge_hub_method::ACCOUNT_LOGIN, false),
    (knowledge_hub_method::ACCOUNT_LOGOUT, false),
    (knowledge_hub_method::CONNECTION_REMOVE, false),
    (knowledge_hub_method::CONNECTION_RENAME, false),
    (knowledge_hub_method::CONNECTION_REFRESH, false),
    (knowledge_hub_method::WORKSPACE_SELECT, false),
    (knowledge_hub_method::CAPABILITIES_READ, true),
    (knowledge_hub_method::KB_LIST, true),
    (knowledge_hub_method::KB_READ, true),
    (knowledge_hub_method::DOC_LIST, true),
    (knowledge_hub_method::DOC_READ, true),
    (knowledge_hub_method::DOC_STATUS_BATCH, true),
    (knowledge_hub_method::DOC_PREVIEW, true),
    (knowledge_hub_method::CHUNK_LIST, true),
    (knowledge_hub_method::CHUNK_READ, true),
    (knowledge_hub_method::SEARCH_TEST, true),
    (knowledge_hub_method::CITATION_RESOLVE, true),
    (knowledge_hub_method::SESSION_LIST, true),
    (knowledge_hub_method::SESSION_CREATE, false),
    (knowledge_hub_method::SESSION_MESSAGES, true),
    (knowledge_hub_method::SESSION_DELETE, false),
    (knowledge_hub_method::CHAT_START, false),
    (knowledge_hub_method::CHAT_STOP, false),
    (knowledge_hub_method::CHAT_ATTACH, true),
    (knowledge_hub_method::CHAT_DETACH, false),
    (knowledge_hub_method::KB_CREATE, false),
    (knowledge_hub_method::KB_UPDATE, false),
    (knowledge_hub_method::KB_DELETE, false),
    (knowledge_hub_method::DOC_UPLOAD, false),
    (knowledge_hub_method::DOC_UPDATE, false),
    (knowledge_hub_method::DOC_DELETE, false),
    (knowledge_hub_method::DOC_REPARSE, false),
    (knowledge_hub_method::DOC_CANCEL, false),
    (knowledge_hub_method::CHUNK_UPDATE, false),
    (knowledge_hub_method::OPERATION_LIST, true),
    (knowledge_hub_method::OPERATION_READ, true),
    // Reconciliation only reads the server, but it records the outcome in the journal.
    (knowledge_hub_method::OPERATION_RECONCILE, false),
];

/// Methods that need [`CAPABILITY_KNOWLEDGE_HUB_WRITE_V1`] in addition to `knowledgeHubV1`.
pub const KNOWLEDGE_HUB_WRITE_METHODS: &[&str] = &[
    knowledge_hub_method::KB_CREATE,
    knowledge_hub_method::KB_UPDATE,
    knowledge_hub_method::KB_DELETE,
    knowledge_hub_method::DOC_UPLOAD,
    knowledge_hub_method::DOC_UPDATE,
    knowledge_hub_method::DOC_DELETE,
    knowledge_hub_method::DOC_REPARSE,
    knowledge_hub_method::DOC_CANCEL,
    knowledge_hub_method::CHUNK_UPDATE,
    knowledge_hub_method::OPERATION_LIST,
    knowledge_hub_method::OPERATION_READ,
    knowledge_hub_method::OPERATION_RECONCILE,
];

/// Methods that need [`CAPABILITY_KNOWLEDGE_HUB_CHAT_V1`] in addition to `knowledgeHubV1`.
pub const KNOWLEDGE_HUB_CHAT_METHODS: &[&str] = &[
    knowledge_hub_method::SESSION_LIST,
    knowledge_hub_method::SESSION_CREATE,
    knowledge_hub_method::SESSION_MESSAGES,
    knowledge_hub_method::SESSION_DELETE,
    knowledge_hub_method::CHAT_START,
    knowledge_hub_method::CHAT_STOP,
    knowledge_hub_method::CHAT_ATTACH,
    knowledge_hub_method::CHAT_DETACH,
];

/// Methods whose params carry secrets. Logs, diagnostics and error echoes must use
/// [`redact_knowledge_hub_params`] instead of the raw params.
pub const KNOWLEDGE_HUB_SENSITIVE_METHODS: &[&str] = &[
    knowledge_hub_method::ACCOUNT_LOGIN,
    knowledge_hub_method::CONSOLE_WRITE,
    knowledge_hub_method::CONSOLE_READ,
];

pub fn is_knowledge_hub_method(method: &str) -> bool {
    KNOWLEDGE_HUB_METHODS
        .iter()
        .any(|(name, _)| *name == method)
}

pub fn is_knowledge_hub_read_only(method: &str) -> bool {
    KNOWLEDGE_HUB_METHODS
        .iter()
        .any(|(name, read_only)| *name == method && *read_only)
}

/// Loggable projection of request params. Sensitive methods keep only field names and the
/// length of string values; other methods are returned unchanged.
pub fn redact_knowledge_hub_params(method: &str, params: &Value) -> Value {
    if !KNOWLEDGE_HUB_SENSITIVE_METHODS.contains(&method) {
        return params.clone();
    }
    match params {
        Value::Object(object) => Value::Object(
            object
                .iter()
                .map(|(key, value)| {
                    let shape = match value {
                        Value::String(text) => Value::String(format!("<redacted:{}>", text.len())),
                        Value::Null => Value::Null,
                        _ => Value::String("<redacted>".into()),
                    };
                    (key.clone(), shape)
                })
                .collect(),
        ),
        _ => Value::String("<redacted>".into()),
    }
}

/// Size limits shared by the target and clients.
pub const KNOWLEDGE_HUB_MAX_BASE_URL_BYTES: usize = 2048;
pub const KNOWLEDGE_HUB_MAX_USERNAME_BYTES: usize = 256;
pub const KNOWLEDGE_HUB_MAX_PASSWORD_BYTES: usize = 1024;
pub const KNOWLEDGE_HUB_MAX_DISPLAY_NAME_CHARS: usize = 80;
pub const KNOWLEDGE_HUB_MAX_PAGE_SIZE: u32 = 100;
pub const KNOWLEDGE_HUB_MAX_STATUS_BATCH: usize = 100;
pub const KNOWLEDGE_HUB_MAX_SEARCH_KBS: usize = 20;
pub const KNOWLEDGE_HUB_MAX_SEARCH_TOP_K: u32 = 30;
pub const KNOWLEDGE_HUB_MAX_QUERY_CHARS: usize = 2000;
pub const KNOWLEDGE_HUB_MAX_ID_BYTES: usize = 128;
pub const KNOWLEDGE_HUB_MAX_CURSOR_BYTES: usize = 1024;
/// Kunlun KB applies the same limit to retrieval and chat questions.
pub const KNOWLEDGE_HUB_MAX_CHAT_QUERY_CHARS: usize = KNOWLEDGE_HUB_MAX_QUERY_CHARS;
pub const KNOWLEDGE_HUB_MAX_CHAT_TITLE_CHARS: usize = 200;
pub const KNOWLEDGE_HUB_MAX_CHAT_DOCS: usize = 100;

/// Opaque identifier from the server or target: bounded, printable, no separators that
/// would break citation handles or paths.
pub fn valid_knowledge_hub_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= KNOWLEDGE_HUB_MAX_ID_BYTES
        && !value.starts_with('.')
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
}

fn valid_cursor(cursor: &Option<String>) -> bool {
    cursor.as_ref().is_none_or(|value| {
        !value.is_empty()
            && value.len() <= KNOWLEDGE_HUB_MAX_CURSOR_BYTES
            && !value.chars().any(char::is_control)
    })
}

fn valid_page_size(page_size: Option<u32>) -> bool {
    page_size.is_none_or(|size| (1..=KNOWLEDGE_HUB_MAX_PAGE_SIZE).contains(&size))
}

fn ensure(condition: bool, message: &'static str) -> Result<(), &'static str> {
    if condition { Ok(()) } else { Err(message) }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubConnectionListParams {}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubConnectionListResult {
    pub connections: Vec<KnowledgeHubConnection>,
}

/// Sign in with the server's own account. `password` is sensitive: it is used for one
/// login request on the target and never stored, logged or echoed.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubLoginParams {
    pub base_url: String,
    pub username: String,
    pub password: String,
    /// Re-login into an existing connection; the account must stay the same.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub connection_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_name: Option<String>,
}

impl std::fmt::Debug for KnowledgeHubLoginParams {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("KnowledgeHubLoginParams")
            .field("base_url", &self.base_url)
            .field("username_len", &self.username.len())
            .field("password", &"<redacted>")
            .field("connection_id", &self.connection_id)
            .finish()
    }
}

impl KnowledgeHubLoginParams {
    pub fn validate(&self) -> Result<(), &'static str> {
        ensure(
            !self.base_url.trim().is_empty()
                && self.base_url.len() <= KNOWLEDGE_HUB_MAX_BASE_URL_BYTES,
            "baseUrl is required and must be at most 2048 bytes",
        )?;
        ensure(
            !self.username.trim().is_empty()
                && self.username.len() <= KNOWLEDGE_HUB_MAX_USERNAME_BYTES
                && !self.username.chars().any(char::is_control),
            "username is required and must be at most 256 bytes",
        )?;
        ensure(
            !self.password.is_empty() && self.password.len() <= KNOWLEDGE_HUB_MAX_PASSWORD_BYTES,
            "password is required and must be at most 1024 bytes",
        )?;
        ensure(
            self.connection_id
                .as_deref()
                .is_none_or(valid_knowledge_hub_id),
            "invalid connectionId",
        )?;
        ensure(
            self.display_name.as_deref().is_none_or(valid_display_name),
            "displayName must be 1-80 characters",
        )
    }
}

fn valid_display_name(value: &str) -> bool {
    let trimmed = value.trim();
    !trimmed.is_empty()
        && trimmed.chars().count() <= KNOWLEDGE_HUB_MAX_DISPLAY_NAME_CHARS
        && !trimmed.chars().any(char::is_control)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubLoginResult {
    pub connection: KnowledgeHubConnection,
    /// `true` when this login created a new connection record.
    pub created: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubLogoutParams {
    pub connection_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_revision: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubLogoutResult {
    pub connection: KnowledgeHubConnection,
    /// Whether the server confirmed revoking the session. Local tokens are deleted either way.
    pub server_confirmed: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubConnectionRefreshParams {
    pub connection_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_revision: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubConnectionRefreshResult {
    pub connection: KnowledgeHubConnection,
    pub changed: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubConnectionRemoveParams {
    pub connection_id: String,
    pub expected_revision: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubConnectionRemoveResult {
    pub connection_id: String,
    /// Whether a server session existed and the server confirmed revoking it.
    pub server_confirmed: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubConnectionRenameParams {
    pub connection_id: String,
    pub display_name: String,
    pub expected_revision: u64,
}

impl KnowledgeHubConnectionRenameParams {
    pub fn validate(&self) -> Result<(), &'static str> {
        ensure(
            valid_knowledge_hub_id(&self.connection_id),
            "invalid connectionId",
        )?;
        ensure(
            valid_display_name(&self.display_name),
            "displayName must be 1-80 characters",
        )
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubWorkspaceSelectParams {
    pub connection_id: String,
    pub workspace_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_revision: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubConnectionResult {
    pub connection: KnowledgeHubConnection,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubCapabilitiesReadParams {
    pub connection_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kb_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubCapabilitiesResult {
    pub connection_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
    pub connection_revision: u64,
    pub capabilities: KnowledgeHubCapabilities,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubKbListParams {
    pub connection_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub query: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cursor: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub page_size: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubKbListResult {
    pub connection_id: String,
    pub workspace_id: String,
    pub connection_revision: u64,
    pub items: Vec<KnowledgeHubKnowledgeBase>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubKbReadParams {
    pub connection_id: String,
    pub kb_id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubKbReadResult {
    pub connection_id: String,
    pub workspace_id: String,
    pub connection_revision: u64,
    pub knowledge_base: KnowledgeHubKnowledgeBase,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubDocListParams {
    pub connection_id: String,
    pub kb_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub query: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<KnowledgeHubDocumentStatusKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cursor: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub page_size: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubDocListResult {
    pub connection_id: String,
    pub workspace_id: String,
    pub connection_revision: u64,
    pub items: Vec<KnowledgeHubDocument>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubDocReadParams {
    pub connection_id: String,
    pub doc_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubDocReadResult {
    pub connection_id: String,
    pub workspace_id: String,
    pub connection_revision: u64,
    pub document: KnowledgeHubDocument,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubDocStatusBatchParams {
    pub connection_id: String,
    pub doc_ids: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubDocStatusBatchResult {
    pub connection_id: String,
    pub workspace_id: String,
    pub connection_revision: u64,
    pub items: Vec<KnowledgeHubDocumentStatus>,
    /// Requested IDs the server did not return (missing or not visible).
    pub missing: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubDocPreviewParams {
    pub connection_id: String,
    pub doc_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubDocPreviewResult {
    pub connection_id: String,
    pub workspace_id: String,
    pub connection_revision: u64,
    pub preview: KnowledgeHubDocumentPreview,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubChunkListParams {
    pub connection_id: String,
    pub doc_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cursor: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub page_size: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubChunkListResult {
    pub connection_id: String,
    pub workspace_id: String,
    pub connection_revision: u64,
    pub items: Vec<KnowledgeHubChunk>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubChunkReadParams {
    pub connection_id: String,
    pub chunk_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubChunkReadResult {
    pub connection_id: String,
    pub workspace_id: String,
    pub connection_revision: u64,
    pub chunk: KnowledgeHubChunk,
}

/// Retrieval mode override for a search test.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub enum KnowledgeHubSearchMode {
    Hybrid,
    Vector,
    Keyword,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubSearchTestParams {
    pub connection_id: String,
    pub kb_ids: Vec<String>,
    pub query: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub doc_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub top_k: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<KnowledgeHubSearchMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rerank: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub query_rewrite: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vector_threshold: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub keyword_threshold: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rerank_threshold: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubSearchTestResult {
    pub connection_id: String,
    pub workspace_id: String,
    pub connection_revision: u64,
    pub hits: Vec<KnowledgeHubSearchHit>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rewritten_query: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub query_rewrites: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub took_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub diagnostics: Option<KnowledgeHubSearchDiagnostics>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubCitationResolveParams {
    /// A compact `kh2:` reference or a full `kh1:` reference from a result.
    pub handle: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubCitationResolveResult {
    pub connection_id: String,
    pub workspace_id: String,
    pub connection_revision: u64,
    pub available: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub citation: Option<KnowledgeHubCitation>,
    /// Current content of the authorized chunk, for an in-place preview.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content: Option<String>,
    /// Why the citation is unavailable, e.g. `notFound` or `forbidden`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<KnowledgeHubErrorCode>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub enum KnowledgeHubConnectionChange {
    Created,
    Updated,
    Removed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubConnectionChangedNotification {
    pub connection_id: String,
    pub change: KnowledgeHubConnectionChange,
    /// Present unless the connection was removed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub connection: Option<KnowledgeHubConnection>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubChatSessionListParams {
    pub connection_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cursor: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub page_size: Option<u32>,
}

/// Sessions in the connection's active workspace, most recent first.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubChatSessionListResult {
    pub connection_id: String,
    pub workspace_id: String,
    pub connection_revision: u64,
    pub items: Vec<KnowledgeHubChatSession>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubChatSessionCreateParams {
    pub connection_id: String,
    /// Default knowledge bases of the session's turns; a turn may override them.
    pub kb_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubChatSessionResult {
    pub connection_id: String,
    pub workspace_id: String,
    pub connection_revision: u64,
    pub session: KnowledgeHubChatSession,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubChatSessionDeleteParams {
    pub connection_id: String,
    pub session_id: String,
}

/// The server stops an active run and deletes the session's messages.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubChatSessionDeleteResult {
    pub connection_id: String,
    pub workspace_id: String,
    pub connection_revision: u64,
    pub session_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubChatMessagesParams {
    pub connection_id: String,
    pub session_id: String,
    /// `nextCursor` of the previous page: loads older messages.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub before: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub page_size: Option<u32>,
}

/// The newest page (or the page before `before`) in chronological order.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubChatMessagesResult {
    pub connection_id: String,
    pub workspace_id: String,
    pub connection_revision: u64,
    pub session_id: String,
    pub items: Vec<KnowledgeHubChatMessage>,
    /// Pass as `before` to load older messages; absent on the oldest page.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
}

/// Ask one question. The answer streams as `knowledgeHub/chat/event` notifications to the
/// calling client connection only. Not read-only: after a lost response the run may exist.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubChatStartParams {
    pub connection_id: String,
    pub session_id: String,
    pub query: String,
    /// Retry the latest failed assistant message in place when supported.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retry_message_id: Option<String>,
    /// Knowledge bases for this turn only; empty uses the session's.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub kb_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub doc_ids: Vec<String>,
}

/// Re-attach to the session's active run, e.g. after a reload. Events after `afterSeq`
/// are replayed while the server still buffers them.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubChatAttachParams {
    pub connection_id: String,
    pub session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub after_seq: Option<u64>,
}

/// A stream owned by the calling client connection. `active=false` (attach only) means no
/// run is active: read the messages instead.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubChatStreamResult {
    pub connection_id: String,
    pub workspace_id: String,
    pub connection_revision: u64,
    pub session_id: String,
    pub active: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stream_id: Option<String>,
}

/// Cancel the run behind a stream this client owns. Only an explicit user action stops a
/// run; disconnecting never does.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubChatStopParams {
    pub stream_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubChatStopResult {
    pub stream_id: String,
    /// Whether the server cancelled an active run; the stream still ends with `complete`.
    pub stopped: bool,
}

/// Close the stream without stopping the run; the server finishes and saves the answer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubChatDetachParams {
    pub stream_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubChatDetachResult {
    pub stream_id: String,
    /// `false` when this client owns no such open stream.
    pub detached: bool,
}

/// `knowledgeHub/chat/event`. `seq` is the server's event sequence number for the run:
/// strictly increasing within a stream, and the value to pass as `afterSeq` when attaching
/// again. Terminal `interrupted` events repeat the last delivered `seq`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubChatEventNotification {
    pub stream_id: String,
    pub connection_id: String,
    pub session_id: String,
    pub seq: u64,
    pub event: KnowledgeHubChatEvent,
}

/// JSON-RPC `error.data` for Knowledge Hub failures: `{"knowledgeHubError": KnowledgeHubError}`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubErrorData {
    pub knowledge_hub_error: KnowledgeHubError,
}

/// JSON-RPC error code used for Knowledge Hub source failures carrying [`KnowledgeHubErrorData`].
pub const KNOWLEDGE_HUB_ERROR_CODE: i64 = -32040;

macro_rules! connection_scoped {
    ($($params:ty),+ $(,)?) => {$(
        impl $params {
            pub fn connection_id(&self) -> &str { &self.connection_id }
        }
    )+};
}

connection_scoped!(
    KnowledgeHubLogoutParams,
    KnowledgeHubConnectionRefreshParams,
    KnowledgeHubConnectionRemoveParams,
    KnowledgeHubWorkspaceSelectParams,
    KnowledgeHubCapabilitiesReadParams,
    KnowledgeHubKbListParams,
    KnowledgeHubKbReadParams,
    KnowledgeHubDocListParams,
    KnowledgeHubDocReadParams,
    KnowledgeHubDocStatusBatchParams,
    KnowledgeHubDocPreviewParams,
    KnowledgeHubChunkListParams,
    KnowledgeHubChunkReadParams,
    KnowledgeHubSearchTestParams,
    KnowledgeHubChatSessionListParams,
    KnowledgeHubChatSessionCreateParams,
    KnowledgeHubChatSessionDeleteParams,
    KnowledgeHubChatMessagesParams,
    KnowledgeHubChatStartParams,
    KnowledgeHubChatAttachParams,
);

impl KnowledgeHubKbListParams {
    pub fn validate(&self) -> Result<(), &'static str> {
        ensure(
            valid_knowledge_hub_id(&self.connection_id),
            "invalid connectionId",
        )?;
        ensure(valid_cursor(&self.cursor), "invalid cursor")?;
        ensure(valid_page_size(self.page_size), "pageSize must be 1-100")?;
        ensure(
            self.query
                .as_ref()
                .is_none_or(|query| query.chars().count() <= KNOWLEDGE_HUB_MAX_QUERY_CHARS),
            "query is too long",
        )
    }
}

impl KnowledgeHubDocListParams {
    pub fn validate(&self) -> Result<(), &'static str> {
        ensure(
            valid_knowledge_hub_id(&self.connection_id) && valid_knowledge_hub_id(&self.kb_id),
            "invalid identifier",
        )?;
        ensure(valid_cursor(&self.cursor), "invalid cursor")?;
        ensure(valid_page_size(self.page_size), "pageSize must be 1-100")?;
        ensure(
            self.status != Some(KnowledgeHubDocumentStatusKind::Unknown),
            "status filter cannot be unknown",
        )?;
        ensure(
            self.query
                .as_ref()
                .is_none_or(|query| query.chars().count() <= KNOWLEDGE_HUB_MAX_QUERY_CHARS),
            "query is too long",
        )
    }
}

impl KnowledgeHubChunkListParams {
    pub fn validate(&self) -> Result<(), &'static str> {
        ensure(
            valid_knowledge_hub_id(&self.connection_id) && valid_knowledge_hub_id(&self.doc_id),
            "invalid identifier",
        )?;
        ensure(valid_cursor(&self.cursor), "invalid cursor")?;
        ensure(valid_page_size(self.page_size), "pageSize must be 1-100")
    }
}

impl KnowledgeHubDocStatusBatchParams {
    pub fn validate(&self) -> Result<(), &'static str> {
        ensure(
            valid_knowledge_hub_id(&self.connection_id),
            "invalid connectionId",
        )?;
        ensure(
            !self.doc_ids.is_empty() && self.doc_ids.len() <= KNOWLEDGE_HUB_MAX_STATUS_BATCH,
            "docIds must contain 1-100 identifiers",
        )?;
        ensure(
            self.doc_ids.iter().all(|id| valid_knowledge_hub_id(id)),
            "invalid docIds entry",
        )
    }
}

impl KnowledgeHubSearchTestParams {
    pub fn validate(&self) -> Result<(), &'static str> {
        ensure(
            valid_knowledge_hub_id(&self.connection_id),
            "invalid connectionId",
        )?;
        ensure(
            !self.kb_ids.is_empty() && self.kb_ids.len() <= KNOWLEDGE_HUB_MAX_SEARCH_KBS,
            "kbIds must contain 1-20 identifiers",
        )?;
        ensure(
            self.kb_ids
                .iter()
                .chain(&self.doc_ids)
                .all(|id| valid_knowledge_hub_id(id))
                && self.doc_ids.len() <= KNOWLEDGE_HUB_MAX_STATUS_BATCH,
            "invalid identifier",
        )?;
        ensure(
            !self.query.trim().is_empty()
                && self.query.chars().count() <= KNOWLEDGE_HUB_MAX_QUERY_CHARS,
            "query must be 1-2000 characters",
        )?;
        ensure(
            self.top_k
                .is_none_or(|top_k| (1..=KNOWLEDGE_HUB_MAX_SEARCH_TOP_K).contains(&top_k)),
            "topK must be 1-30",
        )?;
        ensure(
            [
                self.vector_threshold,
                self.keyword_threshold,
                self.rerank_threshold,
            ]
            .into_iter()
            .flatten()
            .all(f64::is_finite),
            "thresholds must be finite numbers",
        )
    }
}

impl KnowledgeHubChatSessionListParams {
    pub fn validate(&self) -> Result<(), &'static str> {
        ensure(
            valid_knowledge_hub_id(&self.connection_id),
            "invalid connectionId",
        )?;
        ensure(valid_cursor(&self.cursor), "invalid cursor")?;
        ensure(valid_page_size(self.page_size), "pageSize must be 1-100")
    }
}

fn valid_chat_kbs(kb_ids: &[String]) -> bool {
    kb_ids.len() <= KNOWLEDGE_HUB_MAX_SEARCH_KBS
        && kb_ids.iter().all(|id| valid_knowledge_hub_id(id))
}

impl KnowledgeHubChatSessionCreateParams {
    pub fn validate(&self) -> Result<(), &'static str> {
        ensure(
            valid_knowledge_hub_id(&self.connection_id),
            "invalid connectionId",
        )?;
        ensure(
            !self.kb_ids.is_empty() && valid_chat_kbs(&self.kb_ids),
            "kbIds must contain 1-20 identifiers",
        )?;
        ensure(
            self.title.as_ref().is_none_or(|title| {
                title.chars().count() <= KNOWLEDGE_HUB_MAX_CHAT_TITLE_CHARS
                    && !title.chars().any(char::is_control)
            }),
            "title must be at most 200 characters",
        )
    }
}

impl KnowledgeHubChatSessionDeleteParams {
    pub fn validate(&self) -> Result<(), &'static str> {
        ensure(
            valid_knowledge_hub_id(&self.connection_id) && valid_knowledge_hub_id(&self.session_id),
            "invalid identifier",
        )
    }
}

impl KnowledgeHubChatMessagesParams {
    pub fn validate(&self) -> Result<(), &'static str> {
        ensure(
            valid_knowledge_hub_id(&self.connection_id) && valid_knowledge_hub_id(&self.session_id),
            "invalid identifier",
        )?;
        ensure(
            self.before.as_deref().is_none_or(valid_knowledge_hub_id),
            "invalid before cursor",
        )?;
        ensure(valid_page_size(self.page_size), "pageSize must be 1-100")
    }
}

impl KnowledgeHubChatStartParams {
    pub fn validate(&self) -> Result<(), &'static str> {
        ensure(
            valid_knowledge_hub_id(&self.connection_id) && valid_knowledge_hub_id(&self.session_id),
            "invalid identifier",
        )?;
        ensure(
            !self.query.trim().is_empty()
                && self.query.chars().count() <= KNOWLEDGE_HUB_MAX_CHAT_QUERY_CHARS,
            "query must be 1-2000 characters",
        )?;
        ensure(
            self.retry_message_id
                .as_deref()
                .is_none_or(valid_knowledge_hub_id),
            "invalid retryMessageId",
        )?;
        ensure(
            valid_chat_kbs(&self.kb_ids),
            "kbIds must contain at most 20 identifiers",
        )?;
        ensure(
            self.doc_ids.len() <= KNOWLEDGE_HUB_MAX_CHAT_DOCS
                && self.doc_ids.iter().all(|id| valid_knowledge_hub_id(id)),
            "docIds must contain at most 100 identifiers",
        )
    }
}

impl KnowledgeHubChatAttachParams {
    pub fn validate(&self) -> Result<(), &'static str> {
        ensure(
            valid_knowledge_hub_id(&self.connection_id) && valid_knowledge_hub_id(&self.session_id),
            "invalid identifier",
        )
    }
}

impl KnowledgeHubChatStopParams {
    pub fn validate(&self) -> Result<(), &'static str> {
        ensure(valid_knowledge_hub_id(&self.stream_id), "invalid streamId")
    }
}

impl KnowledgeHubChatDetachParams {
    pub fn validate(&self) -> Result<(), &'static str> {
        ensure(valid_knowledge_hub_id(&self.stream_id), "invalid streamId")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn login_params_never_print_or_log_the_password() {
        let params: KnowledgeHubLoginParams = serde_json::from_value(json!({
            "baseUrl": "https://kb.example", "username": "alice", "password": "s3cret-pw"
        }))
        .unwrap();
        params.validate().unwrap();
        assert!(!format!("{params:?}").contains("s3cret-pw"));
        let redacted = redact_knowledge_hub_params(
            knowledge_hub_method::ACCOUNT_LOGIN,
            &serde_json::to_value(&params).unwrap(),
        );
        let text = redacted.to_string();
        assert!(!text.contains("s3cret-pw") && !text.contains("alice"));
        assert_eq!(redacted["password"], "<redacted:9>");
    }

    #[test]
    fn params_reject_unknown_fields_and_bound_inputs() {
        assert!(
            serde_json::from_value::<KnowledgeHubKbListParams>(json!({
                "connectionId": "khc-1", "url": "https://elsewhere"
            }))
            .is_err()
        );
        let search: KnowledgeHubSearchTestParams = serde_json::from_value(json!({
            "connectionId": "khc-1", "kbIds": ["kb-1"], "query": "proxy", "topK": 31
        }))
        .unwrap();
        assert!(search.validate().is_err());
        let batch = KnowledgeHubDocStatusBatchParams {
            connection_id: "khc-1".into(),
            doc_ids: vec!["../x".into()],
        };
        assert!(batch.validate().is_err());
    }

    #[test]
    fn method_table_classifies_read_only_and_sensitive_methods() {
        assert!(is_knowledge_hub_read_only(knowledge_hub_method::KB_LIST));
        assert!(!is_knowledge_hub_read_only(
            knowledge_hub_method::ACCOUNT_LOGIN
        ));
        assert!(!is_knowledge_hub_method(
            knowledge_hub_method::CONNECTION_CHANGED
        ));
        assert!(
            KNOWLEDGE_HUB_METHODS
                .iter()
                .all(|(name, _)| name.starts_with("knowledgeHub/"))
        );
    }
    #[test]
    fn chat_methods_need_the_chat_capability_and_validate_inputs() {
        for method in KNOWLEDGE_HUB_CHAT_METHODS {
            assert!(is_knowledge_hub_method(method), "{method}");
        }
        assert!(is_knowledge_hub_read_only(
            knowledge_hub_method::SESSION_MESSAGES
        ));
        assert!(!is_knowledge_hub_read_only(
            knowledge_hub_method::CHAT_START
        ));
        assert!(!is_knowledge_hub_read_only(knowledge_hub_method::CHAT_STOP));
        assert!(!is_knowledge_hub_method(knowledge_hub_method::CHAT_EVENT));
        let start: KnowledgeHubChatStartParams = serde_json::from_value(json!({
            "connectionId": "khc-1", "sessionId": "s-1", "query": "What is the expense policy?",
            "kbIds": ["kb-1", "kb-2"]
        }))
        .unwrap();
        start.validate().unwrap();
        let long = KnowledgeHubChatStartParams {
            query: "x".repeat(KNOWLEDGE_HUB_MAX_CHAT_QUERY_CHARS + 1),
            ..start.clone()
        };
        assert!(long.validate().is_err());
        let blank = KnowledgeHubChatStartParams {
            query: "  ".into(),
            ..start
        };
        assert!(blank.validate().is_err());
        assert!(
            serde_json::from_value::<KnowledgeHubChatStopParams>(
                json!({"streamId": "khs-1", "sessionId": "s-1"})
            )
            .is_err()
        );
        let create = KnowledgeHubChatSessionCreateParams {
            connection_id: "khc-1".into(),
            kb_ids: vec![],
            title: None,
        };
        assert!(create.validate().is_err());
        let messages = KnowledgeHubChatMessagesParams {
            connection_id: "khc-1".into(),
            session_id: "s-1".into(),
            before: Some("../m".into()),
            page_size: None,
        };
        assert!(messages.validate().is_err());
    }

    #[test]
    fn chat_events_serialize_with_a_kind_tag() {
        let event = KnowledgeHubChatEvent::Complete {
            message_id: Some("m-2".into()),
            finish_reason: KnowledgeHubChatFinishReason::NoMatch,
            usage: None,
            unknown_events: 1,
            duplicate_events: 0,
        };
        let value = serde_json::to_value(&event).unwrap();
        assert_eq!(
            value,
            json!({"kind": "complete", "messageId": "m-2", "finishReason": "noMatch", "unknownEvents": 1, "duplicateEvents": 0})
        );
        assert!(event.is_terminal());
        let answer =
            serde_json::to_value(KnowledgeHubChatEvent::Answer { delta: "a".into() }).unwrap();
        assert_eq!(answer, json!({"kind": "answer", "delta": "a"}));
    }
}
