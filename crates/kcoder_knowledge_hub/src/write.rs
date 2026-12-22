//! Remote writes with an operation journal (design §10).
//!
//! Every write carries a client-chosen `operationId`, is journaled as `sending` before any
//! request leaves the target, and runs in a detached task so a client disconnect cannot
//! interrupt it between the request and the journal update. The request uses
//! `X-Request-ID: kcoder-<operationId>`; document creation also sends it as the
//! `Idempotency-Key`.
//!
//! Outcomes:
//! - a server answer settles the operation as `accepted`, `duplicate` or `rejected`;
//! - a lost receipt (timeout, broken connection, 5xx, unreadable 2xx) leaves it `unknown`
//!   and the caller gets `unknownOutcome` with the operation ID. It is never resent
//!   automatically; `operation/reconcile` reads the server state instead.
//! - a 401 before the server ran the handler is refreshed and retried once (no side effect).
//!
//! Submitting an existing `operationId` again never sends blindly: settled operations
//! return their journaled result, idempotent uploads are resent with the same key (the
//! server replays or reports the duplicate), and other unknown operations are reconciled
//! first and resent only when the server shows they were not applied.
use crate::adapter::{
    ChunkPatch, ChunkUpdateOutcome, DocAction, DocPatch, KbDraft, KbPatch, UploadPayload,
    UploadReceipt, UploadRequest,
};
use crate::error::{SourceResult, invalid_request, source_error};
use crate::journal::{Begin, OperationJournal};
use crate::service::{KnowledgeHubService, Scoped, require_id};
use crate::session::{Authorized, OpFuture, blocking, now_ms};
use crate::upload::{
    ProgressSink, UploadFile, file_type_rejected, sha256_hex, valid_relative_path,
};
use crate::write_reconcile::{Reconciled, decide};
use kcoder_types::knowledge_hub::{
    KnowledgeHubChunk, KnowledgeHubDocument, KnowledgeHubErrorCode as Code,
    KnowledgeHubKnowledgeBase, KnowledgeHubOperation, KnowledgeHubOperationKind as Kind,
    KnowledgeHubOperationReceipt, KnowledgeHubOperationSource, KnowledgeHubOperationState as State,
    KnowledgeHubOperationTarget, KnowledgeHubReconcileOutcome as Outcome, KnowledgeHubServerLimits,
    KnowledgeHubUploadSourceKind,
};
use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

/// Server limit for Markdown text documents.
pub const MAX_TEXT_BYTES: usize = 2 * 1024 * 1024;
const MAX_LABEL_CHARS: usize = 200;
const MAX_URL_BYTES: usize = 2048;
const MAX_NAME_CHARS: usize = 200;
const MAX_DESCRIPTION_CHARS: usize = 2000;
const MAX_CHUNK_CHARS: usize = 64 * 1024;
const MAX_CLASSIFICATION: u8 = 3;

/// Journal plus the IDs of operations running in this process.
pub(crate) struct WriteState {
    pub journal: OperationJournal,
    in_flight: Mutex<HashSet<String>>,
}

impl WriteState {
    pub fn new(journal: OperationJournal) -> Self {
        Self {
            journal,
            in_flight: Mutex::new(HashSet::new()),
        }
    }

    pub fn running(&self, operation_id: &str) -> bool {
        self.in_flight
            .lock()
            .map(|set| set.contains(operation_id))
            .unwrap_or(true)
    }

    fn claim(self: &Arc<Self>, operation_id: &str) -> SourceResult<InFlight> {
        let mut set = self
            .in_flight
            .lock()
            .map_err(|_| source_error(Code::ServerError, "knowledge hub state is unavailable"))?;
        if !set.insert(operation_id.to_owned()) {
            return Err(in_progress());
        }
        Ok(InFlight {
            state: self.clone(),
            id: operation_id.to_owned(),
        })
    }

    /// Present a `sending` entry left by a process that is gone as `unknown`.
    pub fn present(&self, mut operation: KnowledgeHubOperation) -> KnowledgeHubOperation {
        if operation.state == State::Sending && !self.running(&operation.operation_id) {
            operation.state = State::Unknown;
        }
        operation
    }
}

struct InFlight {
    state: Arc<WriteState>,
    id: String,
}

impl Drop for InFlight {
    fn drop(&mut self) {
        if let Ok(mut set) = self.state.in_flight.lock() {
            set.remove(&self.id);
        }
    }
}

fn in_progress() -> crate::SourceError {
    source_error(Code::Conflict, "this operation is still running")
        .with_reason("operationInProgress")
}

/// A write operation identifier chosen by the client (a UUID is recommended). It becomes
/// the server idempotency key, so it must satisfy the server's key syntax.
pub(crate) fn valid_operation_id(value: &str) -> bool {
    (8..=64).contains(&value.len())
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
}

fn clean_text(value: &str, max_chars: usize, field: &'static str) -> SourceResult<String> {
    let trimmed = value.trim();
    if trimmed.is_empty()
        || trimmed.chars().count() > max_chars
        || trimmed.chars().any(char::is_control)
    {
        return Err(invalid_request(format!(
            "{field} must be 1-{max_chars} characters"
        )));
    }
    Ok(trimmed.to_owned())
}

fn label(value: Option<&str>) -> Option<String> {
    value
        .map(|value| {
            value
                .chars()
                .filter(|ch| !ch.is_control())
                .take(MAX_LABEL_CHARS)
                .collect::<String>()
        })
        .filter(|value| !value.trim().is_empty())
}

fn check_classification(value: Option<u8>) -> SourceResult<()> {
    match value {
        Some(level) if level > MAX_CLASSIFICATION => {
            Err(invalid_request("classification must be 0-3"))
        }
        _ => Ok(()),
    }
}

/// Canonical digest of the requested fields of an update.
pub(crate) fn fields_digest(fields: &[(&str, Option<String>)]) -> String {
    let mut text = String::new();
    for (key, value) in fields {
        if let Some(value) = value {
            text.push_str(key);
            text.push('\u{1f}');
            text.push_str(value);
            text.push('\u{1e}');
        }
    }
    format!("fields:{}", sha256_hex(text.as_bytes()))
}

/// Whether an error proves the server did not apply the write.
fn definite(error: &crate::SourceError, dispatched: bool) -> bool {
    if !dispatched {
        return true;
    }
    match error.code {
        Code::InvalidCredentials
        | Code::SessionExpired
        | Code::Forbidden
        | Code::NotFound
        | Code::Conflict
        | Code::PayloadTooLarge
        | Code::RateLimited
        | Code::InvalidRequest
        | Code::Unsupported
        | Code::TlsUntrusted => true,
        Code::Unreachable => ["connect", "dnsFailed", "httpsRequired"]
            .iter()
            .any(|reason| error.has_reason(reason)),
        Code::ServerError | Code::IncompatibleResponse => false,
    }
}

/// The journal entry and, when the server answered now, the object it returned.
#[derive(Debug, Clone)]
pub struct WriteOutcome<T> {
    pub operation: KnowledgeHubOperation,
    pub value: Option<T>,
}

/// What to do when a submitted `operationId` already exists.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Resubmit {
    /// The server deduplicates by the idempotency key: send again with the same key.
    Idempotent,
    /// Read the server state first and send again only when it was not applied.
    ReconcileFirst,
}

/// Description of one write before it is journaled.
struct Spec {
    kind: Kind,
    target: KnowledgeHubOperationTarget,
    label: Option<String>,
    source: Option<KnowledgeHubOperationSource>,
    request_digest: Option<String>,
    prior_digest: Option<String>,
    resubmit: Resubmit,
}

#[derive(Debug)]
pub enum UploadSource {
    File {
        file: UploadFile,
        relative_path: Option<String>,
    },
    Url {
        url: String,
    },
    Text {
        title: String,
        markdown: String,
    },
}

#[derive(Debug)]
pub struct DocUpload {
    pub kb_id: String,
    pub source: UploadSource,
    pub title: Option<String>,
    pub classification: Option<u8>,
}

/// The document a write produced; `duplicate` when it already existed with the same content.
#[derive(Debug, Clone)]
pub struct UploadedDocument {
    pub document: KnowledgeHubDocument,
    pub duplicate: bool,
}

#[derive(Debug, Clone)]
pub enum ChunkEdit {
    Updated(KnowledgeHubChunk),
    Conflict(Option<KnowledgeHubChunk>),
}

impl KnowledgeHubService {
    /// Journal and execute one write. `op` runs at most twice (a 401-refresh retry); a
    /// `settle` closure records the server answer on the journal entry.
    #[allow(clippy::too_many_arguments)]
    async fn execute<T, F, S>(
        &self,
        connection_id: &str,
        operation_id: &str,
        spec: Spec,
        upload: bool,
        op: F,
        settle: S,
    ) -> SourceResult<Scoped<WriteOutcome<T>>>
    where
        T: Clone + Send + 'static,
        F: Fn(Authorized) -> OpFuture<T> + Send + Sync + 'static,
        S: Fn(&T, &mut KnowledgeHubOperation) + Send + Sync + 'static,
    {
        require_id(connection_id, "connectionId")?;
        if !valid_operation_id(operation_id) {
            return Err(
                invalid_request("operationId must be 8-64 letters, digits or dashes")
                    .with_reason("invalidOperationId"),
            );
        }
        let record = self.sessions.record(connection_id).await?;
        let Some(workspace) = record
            .active_workspace_id
            .clone()
            .or_else(|| (spec.kind == Kind::Console).then(|| "account".to_owned()))
        else {
            return Err(
                invalid_request("select a workspace on the knowledge server first")
                    .with_reason("workspaceRequired"),
            );
        };
        let slot = if upload {
            Some(self.sessions.upload_slot(&record)?)
        } else {
            None
        };
        let now = now_ms();
        let mut operation = KnowledgeHubOperation {
            operation_id: operation_id.to_owned(),
            connection_id: connection_id.to_owned(),
            workspace_id: workspace.clone(),
            kind: spec.kind,
            target: spec.target.clone(),
            label: spec.label.clone(),
            source: spec.source.clone(),
            request_digest: spec.request_digest.clone(),
            prior_digest: spec.prior_digest.clone(),
            state: State::Sending,
            outcome: None,
            receipt: None,
            error: None,
            attempts: 1,
            created_at_ms: now,
            updated_at_ms: now,
        };
        let mut guard = Some(self.writes.claim(operation_id)?);
        let begin = {
            let journal = self.writes.journal.clone();
            let operation = operation.clone();
            blocking(move || journal.begin(&operation)).await?
        };
        if let Begin::Existing(existing) = begin {
            let mut existing = *existing;
            // Settled entries gain IDs (the created document, its knowledge base); only the
            // targets named by this request must match.
            let differs = |requested: &Option<String>, stored: &Option<String>| {
                requested.is_some() && requested != stored
            };
            if existing.connection_id != connection_id
                || existing.kind != spec.kind
                // Management bodies may contain secrets, so no repeat may rely on a stored body digest.
                || spec.kind == Kind::Console
                || differs(&spec.target.kb_id, &existing.target.kb_id)
                || differs(&spec.target.doc_id, &existing.target.doc_id)
                || differs(&spec.target.chunk_id, &existing.target.chunk_id)
            {
                return Err(source_error(
                    Code::Conflict,
                    "this operation ID was already used for a different change",
                )
                .with_reason("operationIdReused"));
            }
            let settled = |operation: KnowledgeHubOperation| Scoped {
                connection_id: record.connection_id.clone(),
                workspace_id: Some(operation.workspace_id.clone()),
                connection_revision: record.revision,
                value: WriteOutcome {
                    operation,
                    value: None,
                },
            };
            match existing.state {
                State::Accepted | State::Duplicate => return Ok(settled(existing)),
                State::Rejected => return Err(stored_error(&existing)),
                State::Reconciled => match existing.outcome {
                    Some(Outcome::Applied) => return Ok(settled(existing)),
                    Some(Outcome::NotApplied) => {}
                    _ => return Err(indeterminate(&existing)),
                },
                State::Sending | State::Unknown if spec.resubmit == Resubmit::ReconcileFirst => {
                    // Release the claim so reconciliation may read the server state.
                    drop(guard.take());
                    let checked = self
                        .reconcile(connection_id, operation_id)
                        .await?
                        .value
                        .operation;
                    match checked.outcome {
                        Some(Outcome::Applied) => return Ok(settled(checked)),
                        Some(Outcome::NotApplied) => {
                            guard = Some(self.writes.claim(operation_id)?);
                            existing = checked;
                        }
                        _ => return Err(indeterminate(&checked)),
                    }
                }
                State::Sending | State::Unknown => {}
            }
            operation = KnowledgeHubOperation {
                state: State::Sending,
                outcome: None,
                error: None,
                attempts: existing.attempts.saturating_add(1),
                created_at_ms: existing.created_at_ms,
                updated_at_ms: now,
                workspace_id: existing.workspace_id.clone(),
                receipt: existing.receipt.clone(),
                ..operation
            };
            let journal = self.writes.journal.clone();
            let snapshot = operation.clone();
            blocking(move || journal.put(&snapshot)).await?;
        }
        let guard = guard.ok_or_else(in_progress)?;

        // Detached: the journal update after the request must happen even when the caller
        // (an RPC task owned by a client connection) is cancelled.
        let sessions = self.sessions.clone();
        let writes = self.writes.clone();
        let workspace_for_call = if spec.kind == Kind::Console {
            record.active_workspace_id.clone()
        } else {
            Some(operation.workspace_id.clone())
        };
        let task_connection = connection_id.to_owned();
        let task = tokio::spawn(async move {
            let _guard = guard;
            let _slot = slot;
            let dispatched = Arc::new(AtomicBool::new(false));
            let tracked = {
                let dispatched = dispatched.clone();
                move |auth: Authorized| -> OpFuture<T> {
                    let dispatched = dispatched.clone();
                    let future = op(auth);
                    Box::pin(async move {
                        dispatched.store(true, Ordering::SeqCst);
                        let result = future.await;
                        if matches!(&result, Err(error) if error.code == Code::SessionExpired) {
                            // Authentication runs before the handler: nothing was applied.
                            dispatched.store(false, Ordering::SeqCst);
                        }
                        result
                    })
                }
            };
            let result = sessions
                .call_with(&task_connection, workspace_for_call, !upload, tracked)
                .await;
            let mut operation = operation;
            operation.updated_at_ms = now_ms();
            let outcome = match result {
                Ok((record, value)) => {
                    settle(&value, &mut operation);
                    if operation.state == State::Sending {
                        operation.state = State::Accepted;
                    }
                    Ok((record, value))
                }
                Err(mut error) => {
                    error.operation_id = Some(operation.operation_id.clone());
                    if definite(&error, dispatched.load(Ordering::SeqCst)) {
                        operation.state = State::Rejected;
                    } else {
                        operation.state = State::Unknown;
                        error.retryable = false;
                        error = error.with_reason("unknownOutcome");
                    }
                    operation.error = Some(error.clone());
                    Err(error)
                }
            };
            let journal = writes.journal.clone();
            let snapshot = operation.clone();
            if let Err(error) = blocking(move || journal.put(&snapshot)).await {
                tracing::warn!(code = ?error.code, "could not journal a knowledge hub write outcome");
            }
            outcome.map(|(record, value)| (record, operation, value))
        });
        let (record, operation, value) = task
            .await
            .map_err(|_| source_error(Code::ServerError, "the write task was interrupted"))??;
        Ok(Scoped {
            connection_id: record.connection_id.clone(),
            workspace_id: Some(operation.workspace_id.clone()),
            connection_revision: record.revision,
            value: WriteOutcome {
                operation,
                value: Some(value),
            },
        })
    }

    pub(crate) async fn console_write(
        &self,
        params: Arc<kcoder_types::knowledge_hub::KnowledgeHubConsoleParams>,
    ) -> SourceResult<serde_json::Value> {
        let spec = Spec {
            kind: Kind::Console,
            target: KnowledgeHubOperationTarget::default(),
            label: Some(format!("{:?}", params.action)),
            source: None,
            request_digest: None,
            prior_digest: None,
            resubmit: Resubmit::ReconcileFirst,
        };
        let operation = params
            .operation_id
            .clone()
            .ok_or_else(|| invalid_request("operationId required"))?;
        let id = params.connection_id.clone();
        let result = self
            .execute(
                &id,
                &operation,
                spec,
                false,
                move |auth: Authorized| -> OpFuture<_> {
                    let params = params.clone();
                    Box::pin(async move {
                        crate::console::check_scope(&auth, &params)?;
                        auth.adapter.console(auth.scope(), &params).await
                    })
                },
                |_: &serde_json::Value, _| {},
            )
            .await?;
        result.value.value.ok_or_else(|| {
            source_error(
                Code::Conflict,
                "This operation has already been processed. Refresh the list.",
            )
            .with_reason("operationIdReused")
        })
    }

    pub async fn kb_create(
        &self,
        connection_id: &str,
        operation_id: &str,
        draft: KbDraft,
    ) -> SourceResult<Scoped<WriteOutcome<KnowledgeHubKnowledgeBase>>> {
        for id in [
            &draft.embedding_model_id,
            &draft.chat_model_id,
            &draft.rerank_model_id,
        ]
        .into_iter()
        .flatten()
        {
            require_id(id, "modelId")?;
        }
        let draft = KbDraft {
            embedding_model_id: draft.embedding_model_id,
            chat_model_id: draft.chat_model_id,
            rerank_model_id: draft.rerank_model_id,
            name: clean_text(&draft.name, MAX_NAME_CHARS, "name")?,
            description: draft
                .description
                .map(|value| value.trim().chars().take(MAX_DESCRIPTION_CHARS).collect()),
            classification: draft.classification,
            workspace_readable: draft.workspace_readable,
        };
        check_classification(draft.classification)?;
        let spec = Spec {
            kind: Kind::KbCreate,
            target: KnowledgeHubOperationTarget::default(),
            label: label(Some(&draft.name)),
            source: None,
            request_digest: None,
            prior_digest: None,
            resubmit: Resubmit::ReconcileFirst,
        };
        let operation = operation_id.to_owned();
        let draft = Arc::new(draft);
        self.execute(
            connection_id,
            operation_id,
            spec,
            false,
            move |auth: Authorized| -> OpFuture<_> {
                let (draft, operation) = (draft.clone(), operation.clone());
                Box::pin(async move {
                    if draft.workspace_readable.is_some() && !auth.workspace_readable {
                        return Err(invalid_request(
                            "workspaceReadable is not supported by this server",
                        ));
                    }
                    auth.adapter
                        .kb_create(auth.scope(), &operation, &draft)
                        .await
                })
            },
            |kb: &KnowledgeHubKnowledgeBase, operation| {
                operation.target.kb_id = Some(kb.id.clone());
            },
        )
        .await
    }

    pub async fn kb_update(
        &self,
        connection_id: &str,
        operation_id: &str,
        kb_id: &str,
        patch: KbPatch,
        display: Option<&str>,
    ) -> SourceResult<Scoped<WriteOutcome<KnowledgeHubKnowledgeBase>>> {
        require_id(kb_id, "kbId")?;
        let mut settings = patch.settings;
        if let Some(settings) = &mut settings {
            settings.validate_patch().map_err(invalid_request)?;
            if let Some(qa) = &mut settings.qa {
                for text in [&mut qa.system_prompt, &mut qa.no_match_reply]
                    .into_iter()
                    .flatten()
                {
                    *text = text
                        .as_deref()
                        .map(str::trim)
                        .filter(|value| !value.is_empty())
                        .map(str::to_owned);
                }
            }
        }
        let patch = KbPatch {
            name: patch
                .name
                .map(|name| clean_text(&name, MAX_NAME_CHARS, "name"))
                .transpose()?,
            description: patch
                .description
                .map(|value| value.trim().chars().take(MAX_DESCRIPTION_CHARS).collect()),
            classification: patch.classification,
            workspace_readable: patch.workspace_readable,
            settings,
        };
        check_classification(patch.classification)?;
        if patch == KbPatch::default() {
            return Err(invalid_request("nothing to update"));
        }
        let spec = Spec {
            kind: Kind::KbUpdate,
            target: KnowledgeHubOperationTarget {
                kb_id: Some(kb_id.to_owned()),
                ..Default::default()
            },
            label: label(patch.name.as_deref().or(display)),
            source: None,
            request_digest: Some(kb_digest(&patch)),
            prior_digest: None,
            resubmit: Resubmit::ReconcileFirst,
        };
        let (operation, kb_id, patch) =
            (operation_id.to_owned(), kb_id.to_owned(), Arc::new(patch));
        self.execute(
            connection_id,
            operation_id,
            spec,
            false,
            move |auth: Authorized| -> OpFuture<_> {
                let (operation, kb_id, patch) = (operation.clone(), kb_id.clone(), patch.clone());
                Box::pin(async move {
                    if patch.workspace_readable.is_some() && !auth.workspace_readable {
                        return Err(invalid_request(
                            "workspaceReadable is not supported by this server",
                        ));
                    }
                    auth.adapter
                        .kb_update(auth.scope(), &operation, &kb_id, &patch)
                        .await
                })
            },
            |_: &KnowledgeHubKnowledgeBase, _| {},
        )
        .await
    }

    /// Delete a knowledge base. `confirm_name` must equal its current name exactly (after
    /// trimming); the server deletes asynchronously and reports `deleting`.
    pub async fn kb_delete(
        &self,
        connection_id: &str,
        operation_id: &str,
        kb_id: &str,
        confirm_name: &str,
    ) -> SourceResult<Scoped<WriteOutcome<KnowledgeHubKnowledgeBase>>> {
        require_id(kb_id, "kbId")?;
        if !valid_operation_id(operation_id) {
            return Err(
                invalid_request("operationId must be 8-64 letters, digits or dashes")
                    .with_reason("invalidOperationId"),
            );
        }
        let existing = {
            let journal = self.writes.journal.clone();
            let id = operation_id.to_owned();
            blocking(move || journal.get(&id)).await?
        };
        if existing.is_none() {
            let current = self.kb_read(connection_id, kb_id).await?.value;
            if current.name.trim() != confirm_name.trim() || confirm_name.trim().is_empty() {
                return Err(invalid_request(
                    "the confirmation does not match the knowledge base name",
                )
                .with_reason("confirmationMismatch"));
            }
        }
        let spec = Spec {
            kind: Kind::KbDelete,
            target: KnowledgeHubOperationTarget {
                kb_id: Some(kb_id.to_owned()),
                ..Default::default()
            },
            label: label(Some(confirm_name)),
            source: None,
            request_digest: None,
            prior_digest: None,
            resubmit: Resubmit::ReconcileFirst,
        };
        let (operation, kb_id) = (operation_id.to_owned(), kb_id.to_owned());
        self.execute(
            connection_id,
            operation_id,
            spec,
            false,
            move |auth: Authorized| -> OpFuture<_> {
                let (operation, kb_id) = (operation.clone(), kb_id.clone());
                Box::pin(async move {
                    auth.adapter
                        .kb_delete(auth.scope(), &operation, &kb_id)
                        .await
                })
            },
            |_: &KnowledgeHubKnowledgeBase, _| {},
        )
        .await
    }

    /// Create a document from a file, URL or Markdown text. Files are hashed first and
    /// streamed; a file over the known server limit is refused before anything is sent.
    pub async fn doc_upload(
        &self,
        connection_id: &str,
        operation_id: &str,
        upload: DocUpload,
        progress: Option<ProgressSink>,
    ) -> SourceResult<Scoped<WriteOutcome<UploadedDocument>>> {
        require_id(&upload.kb_id, "kbId")?;
        check_classification(upload.classification)?;
        let title = upload
            .title
            .as_deref()
            .map(|title| clean_text(title, MAX_LABEL_CHARS, "title"))
            .transpose()?;
        let record = self.sessions.record(connection_id).await?;
        let max_upload = record.server.limits.max_upload_bytes;
        let supported_types = record.server.limits.supported_file_types.clone();
        let (payload, source, display): (Arc<Payload>, _, _) = match upload.source {
            UploadSource::File {
                file,
                relative_path,
            } => {
                if let Some(path) = &relative_path
                    && !valid_relative_path(path)
                {
                    return Err(invalid_request("invalid relative path"));
                }
                if file.size == 0 {
                    return Err(invalid_request("the file is empty").with_reason("emptyFile"));
                }
                if file.size > max_upload {
                    let mut error = source_error(
                        Code::PayloadTooLarge,
                        "the file is larger than the server accepts",
                    )
                    .with_reason("localLimit");
                    error.limit = Some(max_upload);
                    return Err(error);
                }
                // A published accepted-type list lets an unsupported file fail before it
                // is hashed or sent; an unknown list leaves the decision to the server.
                if file_type_rejected(supported_types.as_deref(), &file.file_name) {
                    let mut error = source_error(
                        Code::Unsupported,
                        "the server does not accept this file type",
                    )
                    .with_reason("unsupportedMediaType");
                    error.supported_file_types = supported_types;
                    return Err(error);
                }
                let sha256 = file.sha256(progress.clone()).await?;
                let source = KnowledgeHubOperationSource {
                    kind: KnowledgeHubUploadSourceKind::File,
                    file_name: Some(file.file_name.clone()),
                    relative_path,
                    size: Some(file.size),
                    sha256: Some(sha256),
                    url_host: None,
                };
                let display = title.clone().or_else(|| Some(file.file_name.clone()));
                (Arc::new(Payload::File(file)), source, display)
            }
            UploadSource::Url { url } => {
                let parsed = url::Url::parse(url.trim())
                    .ok()
                    .filter(|parsed| matches!(parsed.scheme(), "http" | "https"))
                    .filter(|parsed| parsed.host_str().is_some() && url.len() <= MAX_URL_BYTES)
                    .ok_or_else(|| {
                        invalid_request("the address must be an http:// or https:// URL")
                            .with_reason("invalidUrl")
                    })?;
                let host = parsed.host_str().map(str::to_owned);
                let source = KnowledgeHubOperationSource {
                    kind: KnowledgeHubUploadSourceKind::Url,
                    file_name: None,
                    relative_path: None,
                    size: None,
                    sha256: Some(sha256_hex(parsed.as_str().as_bytes())),
                    url_host: host.clone(),
                };
                let display = title.clone().or(host);
                (
                    Arc::new(Payload::Url(parsed.as_str().to_owned())),
                    source,
                    display,
                )
            }
            UploadSource::Text {
                title: text_title,
                markdown,
            } => {
                let text_title = clean_text(&text_title, MAX_LABEL_CHARS, "title")?;
                if markdown.trim().is_empty() {
                    return Err(invalid_request("the text is empty"));
                }
                if markdown.len() > MAX_TEXT_BYTES {
                    let mut error =
                        source_error(Code::PayloadTooLarge, "the text is larger than 2 MiB")
                            .with_reason("localLimit");
                    error.limit = Some(MAX_TEXT_BYTES as u64);
                    return Err(error);
                }
                let source = KnowledgeHubOperationSource {
                    kind: KnowledgeHubUploadSourceKind::Text,
                    file_name: None,
                    relative_path: None,
                    size: Some(markdown.len() as u64),
                    sha256: Some(sha256_hex(markdown.as_bytes())),
                    url_host: None,
                };
                (
                    Arc::new(Payload::Text(text_title.clone(), markdown)),
                    source,
                    Some(text_title),
                )
            }
        };
        let file_size = source.size;
        let spec = Spec {
            kind: Kind::DocUpload,
            target: KnowledgeHubOperationTarget {
                kb_id: Some(upload.kb_id.clone()),
                ..Default::default()
            },
            label: label(display.as_deref()),
            source: Some(source),
            request_digest: None,
            prior_digest: None,
            resubmit: Resubmit::Idempotent,
        };
        let (operation, kb_id) = (operation_id.to_owned(), upload.kb_id.clone());
        let classification = upload.classification;
        let progress_for_body = progress.clone();
        let result = self
            .execute(
                connection_id,
                operation_id,
                spec,
                matches!(*payload, Payload::File(_)),
                move |auth: Authorized| -> OpFuture<_> {
                    let (operation, kb_id, payload, title) = (
                        operation.clone(),
                        kb_id.clone(),
                        payload.clone(),
                        title.clone(),
                    );
                    let progress = progress_for_body.clone();
                    Box::pin(async move {
                        let payload = match &*payload {
                            Payload::File(file) => UploadPayload::File(file.multipart(
                                title.as_deref(),
                                classification,
                                progress,
                            )?),
                            Payload::Url(url) => UploadPayload::Url { url: url.clone() },
                            Payload::Text(title, content) => UploadPayload::Text {
                                title: title.clone(),
                                content: content.clone(),
                            },
                        };
                        let request = UploadRequest {
                            title: title.clone(),
                            classification,
                            payload,
                        };
                        let receipt = auth
                            .adapter
                            .doc_create(auth.scope(), &operation, &kb_id, request)
                            .await?;
                        Ok(receipt)
                    })
                },
                |receipt: &UploadReceipt, operation| {
                    operation.target.doc_id = Some(receipt.document.id.clone());
                    operation.state = if receipt.duplicate {
                        State::Duplicate
                    } else {
                        State::Accepted
                    };
                    operation.receipt = Some(KnowledgeHubOperationReceipt {
                        http_status: Some(receipt.http_status),
                        request_id: receipt.request_id.clone(),
                        replayed: receipt.replayed,
                    });
                },
            )
            .await;
        match result {
            Ok(scoped) => Ok(Scoped {
                connection_id: scoped.connection_id,
                workspace_id: scoped.workspace_id,
                connection_revision: scoped.connection_revision,
                value: WriteOutcome {
                    operation: scoped.value.operation,
                    value: scoped.value.value.map(|receipt| UploadedDocument {
                        document: receipt.document,
                        duplicate: receipt.duplicate,
                    }),
                },
            }),
            Err(error) => {
                if error.code == Code::PayloadTooLarge
                    && !error.has_reason("localLimit")
                    && let Some(size) = file_size
                {
                    let learned = error.limit.unwrap_or(size.saturating_sub(1));
                    self.learn_upload_limit(connection_id, learned).await;
                }
                if error.has_reason("unsupportedMediaType")
                    && let Some(types) = &error.supported_file_types
                {
                    self.learn_file_types(connection_id, types.clone()).await;
                }
                Err(error)
            }
        }
    }

    /// Lower the connection's recorded upload limit after the server answered 413.
    async fn learn_upload_limit(&self, connection_id: &str, limit: u64) {
        self.update_server_limits(connection_id, move |limits| {
            if limit < limits.max_upload_bytes {
                limits.max_upload_bytes = limit;
                true
            } else {
                false
            }
        })
        .await;
    }

    /// Record the accepted file types a 415 answer listed, so later files fail locally.
    async fn learn_file_types(&self, connection_id: &str, types: Vec<String>) {
        self.update_server_limits(connection_id, move |limits| {
            if limits.supported_file_types.as_ref() == Some(&types) {
                return false;
            }
            limits.supported_file_types = Some(types);
            true
        })
        .await;
    }

    /// Apply a learned server limit to the stored connection; announce it only if it changed.
    async fn update_server_limits(
        &self,
        connection_id: &str,
        change: impl FnOnce(&mut KnowledgeHubServerLimits) -> bool + Send + 'static,
    ) {
        let store = self.sessions.store.clone();
        let id = connection_id.to_owned();
        let updated = blocking(move || {
            let mut changed = false;
            let record = store.update_record(&id, None, |record| {
                changed = change(&mut record.server.limits);
                Ok(())
            })?;
            Ok(changed.then_some(record))
        })
        .await;
        if let Ok(Some(record)) = updated {
            self.sessions.emit(
                crate::service::ConnectionChange::Updated,
                Some(&record),
                connection_id,
            );
        }
    }

    pub async fn doc_update(
        &self,
        connection_id: &str,
        operation_id: &str,
        doc_id: &str,
        patch: DocPatch,
        display: Option<&str>,
    ) -> SourceResult<Scoped<WriteOutcome<KnowledgeHubDocument>>> {
        require_id(doc_id, "docId")?;
        let patch = DocPatch {
            title: patch
                .title
                .map(|title| clean_text(&title, MAX_LABEL_CHARS, "title"))
                .transpose()?,
            classification: patch.classification,
        };
        check_classification(patch.classification)?;
        if patch == DocPatch::default() {
            return Err(invalid_request("nothing to update"));
        }
        let spec = Spec {
            kind: Kind::DocUpdate,
            target: KnowledgeHubOperationTarget {
                doc_id: Some(doc_id.to_owned()),
                ..Default::default()
            },
            label: label(patch.title.as_deref().or(display)),
            source: None,
            request_digest: Some(doc_digest(&patch)),
            prior_digest: None,
            resubmit: Resubmit::ReconcileFirst,
        };
        let (operation, doc_id, patch) =
            (operation_id.to_owned(), doc_id.to_owned(), Arc::new(patch));
        self.execute(
            connection_id,
            operation_id,
            spec,
            false,
            move |auth: Authorized| -> OpFuture<_> {
                let (operation, doc_id, patch) = (operation.clone(), doc_id.clone(), patch.clone());
                Box::pin(async move {
                    auth.adapter
                        .doc_update(auth.scope(), &operation, &doc_id, &patch)
                        .await
                })
            },
            |document: &KnowledgeHubDocument, operation| {
                operation.target.kb_id = Some(document.kb_id.clone());
            },
        )
        .await
    }

    /// Delete, reparse or cancel the processing of a document.
    pub async fn doc_action(
        &self,
        connection_id: &str,
        operation_id: &str,
        doc_id: &str,
        action: DocAction,
        display: Option<&str>,
    ) -> SourceResult<Scoped<WriteOutcome<KnowledgeHubDocument>>> {
        require_id(doc_id, "docId")?;
        let kind = match action {
            DocAction::Delete => Kind::DocDelete,
            DocAction::Reparse => Kind::DocReparse,
            DocAction::Cancel => Kind::DocCancel,
        };
        let spec = Spec {
            kind,
            target: KnowledgeHubOperationTarget {
                doc_id: Some(doc_id.to_owned()),
                ..Default::default()
            },
            label: label(display),
            source: None,
            request_digest: None,
            prior_digest: None,
            resubmit: Resubmit::ReconcileFirst,
        };
        let (operation, doc_id) = (operation_id.to_owned(), doc_id.to_owned());
        self.execute(
            connection_id,
            operation_id,
            spec,
            false,
            move |auth: Authorized| -> OpFuture<_> {
                let (operation, doc_id) = (operation.clone(), doc_id.clone());
                Box::pin(async move {
                    auth.adapter
                        .doc_action(auth.scope(), &operation, &doc_id, action)
                        .await
                })
            },
            |document: &KnowledgeHubDocument, operation| {
                operation.target.kb_id = Some(document.kb_id.clone());
            },
        )
        .await
    }

    /// Conditional chunk edit. A stale expectation is a conflict result carrying the
    /// server's current chunk, not an error; nothing changed on the server.
    pub async fn chunk_update(
        &self,
        connection_id: &str,
        operation_id: &str,
        chunk_id: &str,
        patch: ChunkPatch,
        display: Option<&str>,
    ) -> SourceResult<Scoped<WriteOutcome<ChunkEdit>>> {
        require_id(chunk_id, "chunkId")?;
        if patch.content.is_none() && patch.enabled.is_none() {
            return Err(invalid_request("nothing to update"));
        }
        if let Some(content) = &patch.content
            && (content.trim().is_empty() || content.chars().count() > MAX_CHUNK_CHARS)
        {
            return Err(invalid_request("chunk content must be 1-65536 characters"));
        }
        if patch.expected_content_hash.is_none() && patch.expected_updated_at.is_none() {
            return Err(invalid_request(
                "an edit must name the version it is based on (expectedContentHash or expectedUpdatedAt)",
            )
            .with_reason("expectationRequired"));
        }
        let request_digest = match (&patch.content, patch.enabled) {
            (Some(content), _) => format!("sha256:{}", sha256_hex(content.as_bytes())),
            (None, Some(enabled)) => format!("enabled:{enabled}"),
            (None, None) => unreachable!("checked above"),
        };
        let spec = Spec {
            kind: Kind::ChunkUpdate,
            target: KnowledgeHubOperationTarget {
                chunk_id: Some(chunk_id.to_owned()),
                ..Default::default()
            },
            label: label(display),
            source: None,
            request_digest: Some(request_digest),
            prior_digest: patch.expected_content_hash.clone(),
            resubmit: Resubmit::ReconcileFirst,
        };
        let (operation, chunk_id, patch) = (
            operation_id.to_owned(),
            chunk_id.to_owned(),
            Arc::new(patch),
        );
        let scoped = self
            .execute(
                connection_id,
                operation_id,
                spec,
                false,
                move |auth: Authorized| -> OpFuture<_> {
                    let (operation, chunk_id, patch) =
                        (operation.clone(), chunk_id.clone(), patch.clone());
                    Box::pin(async move {
                        auth.adapter
                            .chunk_update(auth.scope(), &operation, &chunk_id, &patch)
                            .await
                    })
                },
                |outcome: &ChunkUpdateOutcome, operation| match outcome {
                    ChunkUpdateOutcome::Updated(chunk) => {
                        operation.target.doc_id = Some(chunk.doc_id.clone());
                        operation.target.kb_id = Some(chunk.kb_id.clone());
                        operation.state = State::Accepted;
                    }
                    ChunkUpdateOutcome::Conflict(_) => {
                        operation.state = State::Rejected;
                        let mut error =
                            source_error(Code::Conflict, "the chunk changed since it was opened")
                                .with_reason("staleChunk");
                        error.operation_id = Some(operation.operation_id.clone());
                        operation.error = Some(error);
                    }
                },
            )
            .await?;
        let workspace = scoped.workspace_id.clone().unwrap_or_default();
        let fill = |mut chunk: KnowledgeHubChunk| {
            chunk.citation_handle = crate::service::handle(
                connection_id,
                &workspace,
                &chunk.kb_id,
                &chunk.doc_id,
                &chunk.id,
            );
            chunk
        };
        Ok(Scoped {
            connection_id: scoped.connection_id.clone(),
            workspace_id: scoped.workspace_id.clone(),
            connection_revision: scoped.connection_revision,
            value: WriteOutcome {
                operation: scoped.value.operation,
                value: scoped.value.value.map(|outcome| match outcome {
                    ChunkUpdateOutcome::Updated(chunk) => ChunkEdit::Updated(fill(chunk)),
                    ChunkUpdateOutcome::Conflict(current) => ChunkEdit::Conflict(current.map(fill)),
                }),
            },
        })
    }

    /// Journaled operations of a connection, newest first.
    pub async fn operation_list(
        &self,
        connection_id: &str,
        unresolved_only: bool,
        limit: usize,
    ) -> SourceResult<Vec<KnowledgeHubOperation>> {
        require_id(connection_id, "connectionId")?;
        self.sessions.record(connection_id).await?;
        let journal = self.writes.journal.clone();
        let id = connection_id.to_owned();
        let items = blocking(move || journal.list(&id)).await?;
        Ok(items
            .into_iter()
            .map(|operation| self.writes.present(operation))
            .filter(|operation| !unresolved_only || operation.state.unresolved())
            .take(limit)
            .collect())
    }

    pub async fn operation_read(
        &self,
        connection_id: &str,
        operation_id: &str,
    ) -> SourceResult<KnowledgeHubOperation> {
        require_id(connection_id, "connectionId")?;
        let journal = self.writes.journal.clone();
        let id = operation_id.to_owned();
        let operation = blocking(move || journal.get(&id))
            .await?
            .filter(|operation| operation.connection_id == connection_id)
            .ok_or_else(operation_not_found)?;
        Ok(self.writes.present(operation))
    }

    /// Read the server state for an operation and record what it shows. Never resends.
    pub async fn reconcile(
        &self,
        connection_id: &str,
        operation_id: &str,
    ) -> SourceResult<Scoped<Reconciled>> {
        let operation = self.operation_read(connection_id, operation_id).await?;
        if self.writes.running(operation_id) {
            return Err(in_progress());
        }
        let checked = Arc::new(operation.clone());
        let (record, decision) = self
            .sessions
            .call(
                connection_id,
                Some(operation.workspace_id.clone()),
                move |auth: Authorized| -> OpFuture<_> {
                    let checked = checked.clone();
                    Box::pin(async move { decide(&auth, &checked).await })
                },
            )
            .await?;
        let mut operation = operation;
        if operation.state.unresolved() || operation.state == State::Reconciled {
            operation.state = State::Reconciled;
            operation.outcome = Some(decision.outcome);
            if let Some(doc_id) = &decision.doc_id {
                operation.target.doc_id = Some(doc_id.clone());
            }
            if let Some(kb_id) = &decision.kb_id {
                operation.target.kb_id = Some(kb_id.clone());
            }
            operation.updated_at_ms = now_ms();
            let journal = self.writes.journal.clone();
            let snapshot = operation.clone();
            blocking(move || journal.put(&snapshot)).await?;
        }
        Ok(Scoped {
            connection_id: record.connection_id.clone(),
            workspace_id: Some(operation.workspace_id.clone()),
            connection_revision: record.revision,
            value: Reconciled {
                operation,
                document: decision.document,
                knowledge_base: decision.knowledge_base,
                chunk: decision.chunk,
            },
        })
    }
}

enum Payload {
    File(UploadFile),
    Url(String),
    Text(String, String),
}

pub(crate) fn kb_digest(patch: &KbPatch) -> String {
    if patch.settings.is_some() || patch.workspace_readable.is_some() {
        return crate::kb_settings::digest(patch);
    }
    fields_digest(&[
        ("name", patch.name.clone()),
        ("description", patch.description.clone()),
        (
            "classification",
            patch.classification.map(|v| v.to_string()),
        ),
    ])
}

pub(crate) fn doc_digest(patch: &DocPatch) -> String {
    fields_digest(&[
        ("title", patch.title.clone()),
        (
            "classification",
            patch.classification.map(|v| v.to_string()),
        ),
    ])
}

fn operation_not_found() -> crate::SourceError {
    source_error(Code::NotFound, "no such operation on this connection")
        .with_reason("operationNotFound")
}

fn stored_error(operation: &KnowledgeHubOperation) -> crate::SourceError {
    let mut error = operation.error.clone().unwrap_or_else(|| {
        source_error(
            Code::Conflict,
            "this operation was already refused by the server",
        )
    });
    error.operation_id = Some(operation.operation_id.clone());
    error
}

fn indeterminate(operation: &KnowledgeHubOperation) -> crate::SourceError {
    let mut error = source_error(
        Code::Conflict,
        "the earlier attempt could not be confirmed; check the item before submitting again",
    )
    .with_reason("indeterminateOutcome");
    error.operation_id = Some(operation.operation_id.clone());
    error
}
