//! Knowledge Hub writes (`knowledgeHubWriteV1`).
//!
//! Every write names a client-chosen `operationId` (8-64 letters, digits or dashes; a UUID
//! is recommended). The target journals it before sending, uses it as the server request ID
//! and, for document creation, as the idempotency key. Sending the same `operationId` again
//! never repeats a change blindly: a settled operation returns its journaled result, and an
//! operation whose receipt was lost is replayed through the idempotency key (uploads) or
//! reconciled first. A lost receipt is reported as a `knowledgeHubError` with reason
//! `unknownOutcome` and the `operationId`; use `operation/reconcile` to settle it.
use super::{
    KNOWLEDGE_HUB_MAX_ID_BYTES, KnowledgeHubChunk, KnowledgeHubDocument, KnowledgeHubKbSettings,
    KnowledgeHubKnowledgeBase, KnowledgeHubOperation, KnowledgeHubOperationPhase, ensure,
    valid_knowledge_hub_id,
};
use serde::{Deserialize, Serialize};

pub const KNOWLEDGE_HUB_MAX_KB_NAME_CHARS: usize = 200;
pub const KNOWLEDGE_HUB_MAX_KB_DESCRIPTION_CHARS: usize = 2000;
pub const KNOWLEDGE_HUB_MAX_TITLE_CHARS: usize = 200;
/// Markdown text documents; the server's own limit.
pub const KNOWLEDGE_HUB_MAX_TEXT_BYTES: usize = 2 * 1024 * 1024;
pub const KNOWLEDGE_HUB_MAX_URL_BYTES: usize = 2048;
pub const KNOWLEDGE_HUB_MAX_CHUNK_CHARS: usize = 64 * 1024;
pub const KNOWLEDGE_HUB_MAX_PATH_BYTES: usize = 4096;
pub const KNOWLEDGE_HUB_MAX_OPERATIONS_PAGE: u32 = 200;
pub const KNOWLEDGE_HUB_MAX_CLASSIFICATION: u8 = 3;

pub fn valid_knowledge_hub_operation_id(value: &str) -> bool {
    (8..=64).contains(&value.len())
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
}

fn bounded_text(value: &str, max_chars: usize) -> bool {
    let trimmed = value.trim();
    !trimmed.is_empty()
        && trimmed.chars().count() <= max_chars
        && !trimmed.chars().any(char::is_control)
}

fn optional_text(value: &Option<String>, max_chars: usize) -> bool {
    value
        .as_deref()
        .is_none_or(|value| bounded_text(value, max_chars))
}

fn optional_label(value: &Option<String>) -> bool {
    value
        .as_deref()
        .is_none_or(|value| value.chars().count() <= KNOWLEDGE_HUB_MAX_TITLE_CHARS)
}

fn classification(value: Option<u8>) -> bool {
    value.is_none_or(|level| level <= KNOWLEDGE_HUB_MAX_CLASSIFICATION)
}

fn scoped(connection_id: &str, operation_id: &str) -> Result<(), &'static str> {
    ensure(
        valid_knowledge_hub_id(connection_id),
        "invalid connectionId",
    )?;
    ensure(
        valid_knowledge_hub_operation_id(operation_id),
        "operationId must be 8-64 letters, digits or dashes",
    )
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubKbCreateParams {
    pub connection_id: String,
    pub operation_id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_readable: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub embedding_model_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chat_model_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rerank_model_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// At most the caller's clearance; the server refuses higher levels.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub classification: Option<u8>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubKbUpdateParams {
    pub connection_id: String,
    pub operation_id: String,
    pub kb_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_readable: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub classification: Option<u8>,
    /// A partial edit, available with knowledgeHubKbSettingsV1.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub settings: Option<KnowledgeHubKbSettings>,
    /// Display label for the operations list (the current name).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
}

/// Delete a knowledge base and everything in it. `confirmName` must equal the knowledge
/// base's current name; the server deletes asynchronously (`status: deleting`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubKbDeleteParams {
    pub connection_id: String,
    pub operation_id: String,
    pub kb_id: String,
    pub confirm_name: String,
}

/// Result of a knowledge base write. `knowledgeBase` is absent when the operation had
/// already settled and was answered from the journal.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubKbWriteResult {
    pub connection_id: String,
    pub workspace_id: String,
    pub connection_revision: u64,
    pub operation: KnowledgeHubOperation,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub knowledge_base: Option<KnowledgeHubKnowledgeBase>,
}

/// Content of a new document.
///
/// - `stagedAttachment`: a file uploaded through `attachment/upload/*` by the same client
///   connection; `attachmentPath` is the path `attachment/upload/finish` returned.
/// - `workspaceFile`: a file on the run target inside the current workspace (absolute, or
///   relative to the workspace root). Links and paths outside the workspace are refused.
/// - `url`: the knowledge server fetches the page itself.
/// - `text`: Markdown of at most 2 MiB.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub enum KnowledgeHubUploadSource {
    #[serde(rename_all = "camelCase")]
    StagedAttachment {
        attachment_path: String,
        file_name: String,
        /// Path inside an uploaded folder, for display and the journal.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        relative_path: Option<String>,
    },
    WorkspaceFile {
        path: String,
    },
    Url {
        url: String,
    },
    Text {
        title: String,
        markdown: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubDocUploadParams {
    pub connection_id: String,
    pub operation_id: String,
    pub kb_id: String,
    pub source: KnowledgeHubUploadSource,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub classification: Option<u8>,
}

/// `duplicate=true`: the knowledge base already held the same content and `document` is
/// the existing document. `document` is absent when the operation had already settled.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubDocUploadResult {
    pub connection_id: String,
    pub workspace_id: String,
    pub connection_revision: u64,
    pub operation: KnowledgeHubOperation,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub document: Option<KnowledgeHubDocument>,
    pub duplicate: bool,
}

/// Rename a document or change its classification. Lowering the classification needs the
/// knowledge base manager role; the server decides.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubDocUpdateParams {
    pub connection_id: String,
    pub operation_id: String,
    pub doc_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub classification: Option<u8>,
    /// Display label for the operations list (the current title).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
}

/// `doc/delete`, `doc/reparse` and `doc/cancel`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubDocActionParams {
    pub connection_id: String,
    pub operation_id: String,
    pub doc_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubDocWriteResult {
    pub connection_id: String,
    pub workspace_id: String,
    pub connection_revision: u64,
    pub operation: KnowledgeHubOperation,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub document: Option<KnowledgeHubDocument>,
}

/// Conditional chunk edit: at least one of `expectedContentHash` (from the chunk as read)
/// and `expectedUpdatedAt` is required, so an edit based on a stale version is refused.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubChunkUpdateParams {
    pub connection_id: String,
    pub operation_id: String,
    pub chunk_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_content_hash: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_updated_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub enum KnowledgeHubChunkUpdateStatus {
    /// Saved; `chunk` is the new version.
    Updated,
    /// The chunk changed since it was read; nothing was saved and `chunk` is the server's
    /// current version (absent when the server did not send it).
    Conflict,
    /// The operation had already settled; read the chunk again.
    Recorded,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubChunkUpdateResult {
    pub connection_id: String,
    pub workspace_id: String,
    pub connection_revision: u64,
    pub operation: KnowledgeHubOperation,
    pub status: KnowledgeHubChunkUpdateStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chunk: Option<KnowledgeHubChunk>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubOperationListParams {
    pub connection_id: String,
    /// Only operations whose outcome is still open (`sending`, `unknown`).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub unresolved_only: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<u32>,
}

/// Journaled operations of the connection on this run target, newest first.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubOperationListResult {
    pub connection_id: String,
    pub items: Vec<KnowledgeHubOperation>,
}

/// `operation/read` and `operation/reconcile`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubOperationParams {
    pub connection_id: String,
    pub operation_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubOperationReadResult {
    pub connection_id: String,
    pub operation: KnowledgeHubOperation,
}

/// The server state checked for the operation. Reconciliation never resends; an
/// `unknown` operation becomes `reconciled` with an `outcome`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubOperationReconcileResult {
    pub connection_id: String,
    pub workspace_id: String,
    pub connection_revision: u64,
    pub operation: KnowledgeHubOperation,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub document: Option<KnowledgeHubDocument>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub knowledge_base: Option<KnowledgeHubKnowledgeBase>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chunk: Option<KnowledgeHubChunk>,
}

/// `knowledgeHub/operation/progress`, sent only to the client connection that submitted
/// the upload. Bytes count the file only; the final answer is the request's response.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct KnowledgeHubOperationProgressNotification {
    pub connection_id: String,
    pub operation_id: String,
    pub phase: KnowledgeHubOperationPhase,
    pub done_bytes: u64,
    pub total_bytes: u64,
}

impl KnowledgeHubKbCreateParams {
    pub fn validate(&self) -> Result<(), &'static str> {
        scoped(&self.connection_id, &self.operation_id)?;
        for id in [
            &self.embedding_model_id,
            &self.chat_model_id,
            &self.rerank_model_id,
        ]
        .into_iter()
        .flatten()
        {
            ensure(valid_knowledge_hub_id(id), "invalid model identifier")?;
        }
        ensure(
            bounded_text(&self.name, KNOWLEDGE_HUB_MAX_KB_NAME_CHARS),
            "name must be 1-200 characters",
        )?;
        ensure(
            self.description
                .as_ref()
                .is_none_or(|text| text.chars().count() <= KNOWLEDGE_HUB_MAX_KB_DESCRIPTION_CHARS),
            "description is too long",
        )?;
        ensure(
            classification(self.classification),
            "classification must be 0-3",
        )
    }
}

impl KnowledgeHubKbUpdateParams {
    pub fn validate(&self) -> Result<(), &'static str> {
        scoped(&self.connection_id, &self.operation_id)?;
        ensure(optional_label(&self.label), "label is too long")?;
        ensure(valid_knowledge_hub_id(&self.kb_id), "invalid kbId")?;
        ensure(
            optional_text(&self.name, KNOWLEDGE_HUB_MAX_KB_NAME_CHARS),
            "name must be 1-200 characters",
        )?;
        ensure(
            self.description
                .as_ref()
                .is_none_or(|text| text.chars().count() <= KNOWLEDGE_HUB_MAX_KB_DESCRIPTION_CHARS),
            "description is too long",
        )?;
        ensure(
            classification(self.classification),
            "classification must be 0-3",
        )?;
        if let Some(settings) = &self.settings {
            settings.validate_patch()?;
        }
        ensure(
            self.name.is_some()
                || self.description.is_some()
                || self.classification.is_some()
                || self.settings.is_some()
                || self.workspace_readable.is_some(),
            "nothing to update",
        )
    }
}

impl KnowledgeHubKbDeleteParams {
    pub fn validate(&self) -> Result<(), &'static str> {
        scoped(&self.connection_id, &self.operation_id)?;
        ensure(valid_knowledge_hub_id(&self.kb_id), "invalid kbId")?;
        ensure(
            bounded_text(&self.confirm_name, KNOWLEDGE_HUB_MAX_KB_NAME_CHARS),
            "confirmName must repeat the knowledge base name",
        )
    }
}

impl KnowledgeHubDocUploadParams {
    pub fn validate(&self) -> Result<(), &'static str> {
        scoped(&self.connection_id, &self.operation_id)?;
        ensure(valid_knowledge_hub_id(&self.kb_id), "invalid kbId")?;
        ensure(
            optional_text(&self.title, KNOWLEDGE_HUB_MAX_TITLE_CHARS),
            "title must be 1-200 characters",
        )?;
        ensure(
            classification(self.classification),
            "classification must be 0-3",
        )?;
        match &self.source {
            KnowledgeHubUploadSource::StagedAttachment {
                attachment_path,
                file_name,
                relative_path,
            } => {
                ensure(
                    !attachment_path.is_empty()
                        && attachment_path.len() <= KNOWLEDGE_HUB_MAX_PATH_BYTES
                        && !attachment_path.contains('\0'),
                    "invalid attachmentPath",
                )?;
                ensure(
                    bounded_text(file_name, 255) && !file_name.contains(['/', '\\']),
                    "invalid fileName",
                )?;
                ensure(
                    relative_path
                        .as_ref()
                        .is_none_or(|path| path.len() <= KNOWLEDGE_HUB_MAX_PATH_BYTES),
                    "relativePath is too long",
                )
            }
            KnowledgeHubUploadSource::WorkspaceFile { path } => ensure(
                !path.is_empty()
                    && path.len() <= KNOWLEDGE_HUB_MAX_PATH_BYTES
                    && !path.contains('\0'),
                "invalid path",
            ),
            KnowledgeHubUploadSource::Url { url } => ensure(
                url.len() <= KNOWLEDGE_HUB_MAX_URL_BYTES
                    && (url.starts_with("http://") || url.starts_with("https://")),
                "url must be an http:// or https:// address",
            ),
            KnowledgeHubUploadSource::Text { title, markdown } => {
                ensure(
                    bounded_text(title, KNOWLEDGE_HUB_MAX_TITLE_CHARS),
                    "title must be 1-200 characters",
                )?;
                ensure(
                    !markdown.trim().is_empty() && markdown.len() <= KNOWLEDGE_HUB_MAX_TEXT_BYTES,
                    "markdown must be 1 byte to 2 MiB",
                )
            }
        }
    }
}

impl KnowledgeHubDocUpdateParams {
    pub fn validate(&self) -> Result<(), &'static str> {
        scoped(&self.connection_id, &self.operation_id)?;
        ensure(valid_knowledge_hub_id(&self.doc_id), "invalid docId")?;
        ensure(
            optional_text(&self.title, KNOWLEDGE_HUB_MAX_TITLE_CHARS),
            "title must be 1-200 characters",
        )?;
        ensure(
            classification(self.classification),
            "classification must be 0-3",
        )?;
        ensure(optional_label(&self.label), "label is too long")?;
        ensure(
            self.title.is_some() || self.classification.is_some(),
            "nothing to update",
        )
    }
}

impl KnowledgeHubDocActionParams {
    pub fn validate(&self) -> Result<(), &'static str> {
        scoped(&self.connection_id, &self.operation_id)?;
        ensure(valid_knowledge_hub_id(&self.doc_id), "invalid docId")?;
        ensure(optional_label(&self.label), "label is too long")
    }
}

impl KnowledgeHubChunkUpdateParams {
    pub fn validate(&self) -> Result<(), &'static str> {
        scoped(&self.connection_id, &self.operation_id)?;
        ensure(valid_knowledge_hub_id(&self.chunk_id), "invalid chunkId")?;
        ensure(
            self.content.is_some() || self.enabled.is_some(),
            "nothing to update",
        )?;
        ensure(
            self.content.as_ref().is_none_or(|content| {
                !content.trim().is_empty()
                    && content.chars().count() <= KNOWLEDGE_HUB_MAX_CHUNK_CHARS
            }),
            "content must be 1-65536 characters",
        )?;
        ensure(
            self.expected_content_hash.is_some() || self.expected_updated_at.is_some(),
            "expectedContentHash or expectedUpdatedAt is required",
        )?;
        ensure(
            [&self.expected_content_hash, &self.expected_updated_at]
                .into_iter()
                .flatten()
                .all(|value| {
                    value.len() <= KNOWLEDGE_HUB_MAX_ID_BYTES
                        && !value.chars().any(char::is_control)
                }),
            "invalid expectation",
        )?;
        ensure(optional_label(&self.label), "label is too long")
    }
}

impl KnowledgeHubOperationListParams {
    pub fn validate(&self) -> Result<(), &'static str> {
        ensure(
            valid_knowledge_hub_id(&self.connection_id),
            "invalid connectionId",
        )?;
        ensure(
            self.limit
                .is_none_or(|limit| (1..=KNOWLEDGE_HUB_MAX_OPERATIONS_PAGE).contains(&limit)),
            "limit must be 1-200",
        )
    }
}

impl KnowledgeHubOperationParams {
    pub fn validate(&self) -> Result<(), &'static str> {
        scoped(&self.connection_id, &self.operation_id)
    }
}

#[cfg(test)]
mod tests {
    use super::super::{
        KNOWLEDGE_HUB_WRITE_METHODS, is_knowledge_hub_method, is_knowledge_hub_read_only,
        knowledge_hub_method,
    };
    use super::*;
    use serde_json::json;

    #[test]
    fn write_methods_are_listed_and_not_read_only() {
        for method in KNOWLEDGE_HUB_WRITE_METHODS {
            assert!(is_knowledge_hub_method(method), "{method}");
        }
        for method in [
            knowledge_hub_method::KB_CREATE,
            knowledge_hub_method::DOC_UPLOAD,
            knowledge_hub_method::CHUNK_UPDATE,
            knowledge_hub_method::OPERATION_RECONCILE,
        ] {
            assert!(!is_knowledge_hub_read_only(method), "{method}");
        }
        assert!(is_knowledge_hub_read_only(
            knowledge_hub_method::OPERATION_LIST
        ));
        assert!(is_knowledge_hub_read_only(
            knowledge_hub_method::OPERATION_READ
        ));
        assert!(!is_knowledge_hub_method(
            knowledge_hub_method::OPERATION_PROGRESS
        ));
    }

    #[test]
    fn upload_sources_are_tagged_and_validated() {
        let staged: KnowledgeHubDocUploadParams = serde_json::from_value(json!({
            "connectionId": "khc-1", "operationId": "0193b6c2-aaaa-7bbb-8ccc-1234567890ab",
            "kbId": "kb-1",
            "source": {"kind": "stagedAttachment", "attachmentPath": "/tmp/a/b.md", "fileName": "b.md"}
        }))
        .unwrap();
        staged.validate().unwrap();
        let text = KnowledgeHubDocUploadParams {
            source: KnowledgeHubUploadSource::Text {
                title: "T".into(),
                markdown: "x".repeat(KNOWLEDGE_HUB_MAX_TEXT_BYTES + 1),
            },
            ..staged.clone()
        };
        assert!(text.validate().is_err());
        let url = KnowledgeHubDocUploadParams {
            source: KnowledgeHubUploadSource::Url {
                url: "file:///etc/passwd".into(),
            },
            ..staged.clone()
        };
        assert!(url.validate().is_err());
        let bad_id = KnowledgeHubDocUploadParams {
            operation_id: "short".into(),
            ..staged
        };
        assert!(bad_id.validate().is_err());
        assert!(
            serde_json::from_value::<KnowledgeHubUploadSource>(
                json!({"kind": "localPath", "path": "/etc/passwd"})
            )
            .is_err()
        );
    }

    #[test]
    fn chunk_edits_need_an_expectation_and_deletes_a_confirmation() {
        let edit = KnowledgeHubChunkUpdateParams {
            connection_id: "khc-1".into(),
            operation_id: "op-12345678".into(),
            chunk_id: "chunk-1".into(),
            content: Some("new".into()),
            enabled: None,
            expected_content_hash: None,
            expected_updated_at: None,
            label: None,
        };
        assert!(edit.validate().is_err());
        let edit = KnowledgeHubChunkUpdateParams {
            expected_content_hash: Some("sha256:abc".into()),
            ..edit
        };
        edit.validate().unwrap();
        let delete = KnowledgeHubKbDeleteParams {
            connection_id: "khc-1".into(),
            operation_id: "op-12345678".into(),
            kb_id: "kb-1".into(),
            confirm_name: "  ".into(),
        };
        assert!(delete.validate().is_err());
    }
}
