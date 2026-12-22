//! Knowledge Hub write operations and their journal entries.
//!
//! Every remote write carries a client-chosen `operationId` and is journaled on the run
//! target before it is sent. A journal entry holds identities, sizes and digests, never
//! credentials, document text or chunk content.
use super::KnowledgeHubError;
use serde::{Deserialize, Serialize};

/// What a write operation does on the knowledge server.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub enum KnowledgeHubOperationKind {
    Console,
    KbCreate,
    KbUpdate,
    KbDelete,
    DocUpload,
    DocUpdate,
    DocDelete,
    DocReparse,
    DocCancel,
    ChunkUpdate,
}

/// Journal state of a write operation.
///
/// - `sending`: journaled and handed to the network; an entry left in `sending` by a
///   process that is gone is reported as `unknown`.
/// - `accepted`: the server confirmed the change.
/// - `duplicate`: the server already had the same content and returned the existing item.
/// - `rejected`: the server refused it, or it was never sent; nothing changed.
/// - `unknown`: the receipt was lost; the change may or may not exist.
/// - `reconciled`: an `unknown` operation was checked against the server (see `outcome`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub enum KnowledgeHubOperationState {
    Sending,
    Accepted,
    Duplicate,
    Rejected,
    Unknown,
    Reconciled,
}

impl KnowledgeHubOperationState {
    /// Whether the outcome is still open and the operation may be reconciled.
    pub const fn unresolved(self) -> bool {
        matches!(self, Self::Sending | Self::Unknown)
    }
}

/// Result of reconciling an operation whose receipt was lost.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub enum KnowledgeHubReconcileOutcome {
    /// The server state shows the change was applied.
    Applied,
    /// The server state shows the change was not applied; it may be submitted again.
    NotApplied,
    /// The server state cannot tell (for example, someone else changed the item since).
    Indeterminate,
}

/// Where an uploaded document came from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub enum KnowledgeHubUploadSourceKind {
    File,
    Url,
    Text,
}

/// Server objects an operation addresses or produced.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubOperationTarget {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kb_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub doc_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chunk_id: Option<String>,
}

/// Identity of uploaded content: enough to find the document again, never the content.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubOperationSource {
    pub kind: KnowledgeHubUploadSourceKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file_name: Option<String>,
    /// Path inside the uploaded folder, when the file came from a folder.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relative_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub size: Option<u64>,
    /// Lowercase hex SHA-256 of the bytes sent (file bytes or UTF-8 Markdown).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
    /// Host of an imported URL; the full URL is not journaled.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url_host: Option<String>,
}

/// What the server answered for the last attempt.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubOperationReceipt {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub http_status: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub request_id: Option<String>,
    /// The server answered from its idempotency record instead of creating again.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub replayed: bool,
}

/// One journaled write operation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubOperation {
    pub operation_id: String,
    pub connection_id: String,
    pub workspace_id: String,
    pub kind: KnowledgeHubOperationKind,
    pub target: KnowledgeHubOperationTarget,
    /// Display label chosen by the user: knowledge base name, document title or file name.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<KnowledgeHubOperationSource>,
    /// Digest of the requested change, compared with the server object when a lost receipt
    /// is reconciled (`sha256:<hex>` of edited chunk content, or of the canonical fields).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub request_digest: Option<String>,
    /// Digest of the object before the change, when the request was conditional.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prior_digest: Option<String>,
    pub state: KnowledgeHubOperationState,
    /// Set once a lost receipt was reconciled.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outcome: Option<KnowledgeHubReconcileOutcome>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub receipt: Option<KnowledgeHubOperationReceipt>,
    /// Why the operation was rejected or why its outcome is unknown.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<KnowledgeHubError>,
    /// Network attempts, counting an explicit resubmission after reconciliation.
    pub attempts: u32,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

/// Phase reported by `knowledgeHub/operation/progress`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub enum KnowledgeHubOperationPhase {
    /// Reading the local file to compute its digest.
    Hashing,
    /// Sending the request body.
    Uploading,
    /// The body was sent; waiting for the server's answer.
    Waiting,
}
