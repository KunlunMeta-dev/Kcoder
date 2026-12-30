//! `knowledgeHub/*` write and operation-journal RPC (`knowledgeHubWriteV1`). Parses typed
//! params, resolves the local upload source under the client connection's authority and
//! calls the target-side service; journaling, reconciliation and retries live there.
//!
//! Upload sources:
//! - `stagedAttachment`: opened here, synchronously, only when the file was staged by this
//!   client connection (`attachment/upload/*`); another connection's path is refused.
//! - `workspaceFile`: opened from the workspace root without following links.
//!
//! Upload progress goes only to the connection that sent the request, as
//! `knowledgeHub/operation/progress`.
#![expect(
    clippy::result_large_err,
    reason = "SourceError is the shared wire error; boxing it only adds indirection on a rare path"
)]
use super::attachments::{AttachmentDirectories, open_owned_staged_attachment};
use super::{notification, send};
use kcoder_app_protocol::{self as protocol, knowledge_hub_method as method};
use kcoder_knowledge_hub::{
    ChunkEdit, ChunkPatch, DocAction, DocPatch, DocUpload, KbDraft, KbPatch, KnowledgeHubService,
    ProgressSink, SourceError, UploadFile, UploadSource,
};
use kcoder_types::knowledge_hub::{KnowledgeHubErrorCode as Code, KnowledgeHubOperationPhase};
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio::sync::mpsc;

const DEFAULT_OPERATION_PAGE: usize = 50;

/// A local file resolved before the request task starts.
pub(super) enum PreparedSource {
    None,
    File(Result<UploadFile, SourceError>),
    Workspace { root: PathBuf },
}

fn invalid(message: impl Into<String>) -> SourceError {
    SourceError::new(Code::InvalidRequest, message).with_reason("invalidParams")
}

fn parse<T: DeserializeOwned>(params: &Value) -> Result<T, SourceError> {
    let empty = json!({});
    let params = if params.is_null() { &empty } else { params };
    T::deserialize(params).map_err(|error| invalid(format!("invalid params: {error}")))
}

fn checked(result: Result<(), &'static str>) -> Result<(), SourceError> {
    result.map_err(invalid)
}

fn to_value<T: serde::Serialize>(value: T) -> Result<Value, SourceError> {
    serde_json::to_value(value)
        .map_err(|_| SourceError::new(Code::ServerError, "could not encode the result"))
}

/// Open the staged attachment of a `doc/upload` while the connection's attachment
/// ownership is in hand. Other methods and sources need nothing here.
pub(super) fn prepare(
    method_name: &str,
    params: &Value,
    workspace_root: &Path,
    attachments: &AttachmentDirectories,
) -> PreparedSource {
    if method_name != method::DOC_UPLOAD {
        return PreparedSource::None;
    }
    let Ok(params) = parse::<protocol::KnowledgeHubDocUploadParams>(params) else {
        return PreparedSource::None;
    };
    match params.source {
        protocol::KnowledgeHubUploadSource::StagedAttachment {
            attachment_path,
            file_name,
            ..
        } => PreparedSource::File(
            open_owned_staged_attachment(Path::new(&attachment_path), attachments)
                .map_err(|_| {
                    SourceError::new(
                        Code::NotFound,
                        "the staged file does not belong to this connection or no longer exists",
                    )
                    .with_reason("attachmentNotOwned")
                })
                .and_then(|file| UploadFile::from_file(file, &file_name)),
        ),
        protocol::KnowledgeHubUploadSource::WorkspaceFile { .. } => PreparedSource::Workspace {
            root: workspace_root.to_path_buf(),
        },
        _ => PreparedSource::None,
    }
}

fn kb_result(
    scoped: kcoder_knowledge_hub::Scoped<
        kcoder_knowledge_hub::WriteOutcome<kcoder_types::knowledge_hub::KnowledgeHubKnowledgeBase>,
    >,
) -> Result<Value, SourceError> {
    to_value(protocol::KnowledgeHubKbWriteResult {
        connection_id: scoped.connection_id,
        workspace_id: scoped.workspace_id.unwrap_or_default(),
        connection_revision: scoped.connection_revision,
        operation: scoped.value.operation,
        knowledge_base: scoped.value.value,
    })
}

fn doc_result(
    scoped: kcoder_knowledge_hub::Scoped<
        kcoder_knowledge_hub::WriteOutcome<kcoder_types::knowledge_hub::KnowledgeHubDocument>,
    >,
) -> Result<Value, SourceError> {
    to_value(protocol::KnowledgeHubDocWriteResult {
        connection_id: scoped.connection_id,
        workspace_id: scoped.workspace_id.unwrap_or_default(),
        connection_revision: scoped.connection_revision,
        operation: scoped.value.operation,
        document: scoped.value.value,
    })
}

/// Handle a write or journal method; `None` for every other method.
pub(super) async fn handle(
    service: &KnowledgeHubService,
    method_name: &str,
    params: &Value,
    prepared: PreparedSource,
    outbound: &mpsc::Sender<Value>,
) -> Option<Result<Value, SourceError>> {
    Some(match method_name {
        method::KB_CREATE => {
            async {
                let params = parse::<protocol::KnowledgeHubKbCreateParams>(params)?;
                checked(params.validate())?;
                let draft = KbDraft {
                    embedding_model_id: params.embedding_model_id,
                    chat_model_id: params.chat_model_id,
                    rerank_model_id: params.rerank_model_id,
                    workspace_readable: params.workspace_readable,
                    name: params.name,
                    description: params.description,
                    classification: params.classification,
                };
                kb_result(
                    service
                        .kb_create(&params.connection_id, &params.operation_id, draft)
                        .await?,
                )
            }
            .await
        }
        method::KB_UPDATE => {
            async {
                let params = parse::<protocol::KnowledgeHubKbUpdateParams>(params)?;
                checked(params.validate())?;
                let patch = KbPatch {
                    workspace_readable: params.workspace_readable,
                    name: params.name,
                    description: params.description,
                    classification: params.classification,
                    settings: params.settings,
                };
                kb_result(
                    service
                        .kb_update(
                            &params.connection_id,
                            &params.operation_id,
                            &params.kb_id,
                            patch,
                            params.label.as_deref(),
                        )
                        .await?,
                )
            }
            .await
        }
        method::KB_DELETE => {
            async {
                let params = parse::<protocol::KnowledgeHubKbDeleteParams>(params)?;
                checked(params.validate())?;
                kb_result(
                    service
                        .kb_delete(
                            &params.connection_id,
                            &params.operation_id,
                            &params.kb_id,
                            &params.confirm_name,
                        )
                        .await?,
                )
            }
            .await
        }
        method::DOC_UPLOAD => upload(service, params, prepared, outbound).await,
        method::DOC_UPDATE => {
            async {
                let params = parse::<protocol::KnowledgeHubDocUpdateParams>(params)?;
                checked(params.validate())?;
                let patch = DocPatch {
                    title: params.title,
                    classification: params.classification,
                };
                doc_result(
                    service
                        .doc_update(
                            &params.connection_id,
                            &params.operation_id,
                            &params.doc_id,
                            patch,
                            params.label.as_deref(),
                        )
                        .await?,
                )
            }
            .await
        }
        method::DOC_DELETE | method::DOC_REPARSE | method::DOC_CANCEL => {
            async {
                let params = parse::<protocol::KnowledgeHubDocActionParams>(params)?;
                checked(params.validate())?;
                let action = match method_name {
                    method::DOC_DELETE => DocAction::Delete,
                    method::DOC_REPARSE => DocAction::Reparse,
                    _ => DocAction::Cancel,
                };
                doc_result(
                    service
                        .doc_action(
                            &params.connection_id,
                            &params.operation_id,
                            &params.doc_id,
                            action,
                            params.label.as_deref(),
                        )
                        .await?,
                )
            }
            .await
        }
        method::CHUNK_UPDATE => {
            async {
                let params = parse::<protocol::KnowledgeHubChunkUpdateParams>(params)?;
                checked(params.validate())?;
                let patch = ChunkPatch {
                    content: params.content,
                    enabled: params.enabled,
                    expected_content_hash: params.expected_content_hash,
                    expected_updated_at: params.expected_updated_at,
                };
                let scoped = service
                    .chunk_update(
                        &params.connection_id,
                        &params.operation_id,
                        &params.chunk_id,
                        patch,
                        params.label.as_deref(),
                    )
                    .await?;
                let (status, chunk) = match scoped.value.value {
                    Some(ChunkEdit::Updated(chunk)) => (
                        protocol::KnowledgeHubChunkUpdateStatus::Updated,
                        Some(chunk),
                    ),
                    Some(ChunkEdit::Conflict(current)) => {
                        (protocol::KnowledgeHubChunkUpdateStatus::Conflict, current)
                    }
                    None => (protocol::KnowledgeHubChunkUpdateStatus::Recorded, None),
                };
                to_value(protocol::KnowledgeHubChunkUpdateResult {
                    connection_id: scoped.connection_id,
                    workspace_id: scoped.workspace_id.unwrap_or_default(),
                    connection_revision: scoped.connection_revision,
                    operation: scoped.value.operation,
                    status,
                    chunk,
                })
            }
            .await
        }
        method::OPERATION_LIST => {
            async {
                let params = parse::<protocol::KnowledgeHubOperationListParams>(params)?;
                checked(params.validate())?;
                let items = service
                    .operation_list(
                        &params.connection_id,
                        params.unresolved_only,
                        params
                            .limit
                            .map_or(DEFAULT_OPERATION_PAGE, |limit| limit as usize),
                    )
                    .await?;
                to_value(protocol::KnowledgeHubOperationListResult {
                    connection_id: params.connection_id,
                    items,
                })
            }
            .await
        }
        method::OPERATION_READ => {
            async {
                let params = parse::<protocol::KnowledgeHubOperationParams>(params)?;
                checked(params.validate())?;
                let operation = service
                    .operation_read(&params.connection_id, &params.operation_id)
                    .await?;
                to_value(protocol::KnowledgeHubOperationReadResult {
                    connection_id: params.connection_id,
                    operation,
                })
            }
            .await
        }
        method::OPERATION_RECONCILE => {
            async {
                let params = parse::<protocol::KnowledgeHubOperationParams>(params)?;
                checked(params.validate())?;
                let scoped = service
                    .reconcile(&params.connection_id, &params.operation_id)
                    .await?;
                to_value(protocol::KnowledgeHubOperationReconcileResult {
                    connection_id: scoped.connection_id,
                    workspace_id: scoped.workspace_id.unwrap_or_default(),
                    connection_revision: scoped.connection_revision,
                    operation: scoped.value.operation,
                    document: scoped.value.document,
                    knowledge_base: scoped.value.knowledge_base,
                    chunk: scoped.value.chunk,
                })
            }
            .await
        }
        _ => return None,
    })
}

async fn upload(
    service: &KnowledgeHubService,
    params: &Value,
    prepared: PreparedSource,
    outbound: &mpsc::Sender<Value>,
) -> Result<Value, SourceError> {
    let params = parse::<protocol::KnowledgeHubDocUploadParams>(params)?;
    checked(params.validate())?;
    let source = match (params.source, prepared) {
        (
            protocol::KnowledgeHubUploadSource::StagedAttachment { relative_path, .. },
            PreparedSource::File(file),
        ) => UploadSource::File {
            file: file?,
            relative_path,
        },
        (
            protocol::KnowledgeHubUploadSource::WorkspaceFile { path },
            PreparedSource::Workspace { root },
        ) => {
            let file = tokio::task::spawn_blocking(move || {
                kcoder_knowledge_hub::open_workspace_file(&root, &path)
            })
            .await
            .map_err(|_| {
                SourceError::new(Code::ServerError, "a local knowledge hub task failed")
            })??;
            UploadSource::File {
                file,
                relative_path: None,
            }
        }
        (protocol::KnowledgeHubUploadSource::Url { url }, _) => UploadSource::Url { url },
        (protocol::KnowledgeHubUploadSource::Text { title, markdown }, _) => {
            UploadSource::Text { title, markdown }
        }
        _ => return Err(invalid("the upload source could not be resolved")),
    };
    let (progress_tx, mut progress_rx) =
        mpsc::channel::<protocol::KnowledgeHubOperationProgressNotification>(16);
    let connection_id = params.connection_id.clone();
    let operation_id = params.operation_id.clone();
    let sink: ProgressSink = Arc::new(move |phase: KnowledgeHubOperationPhase, done, total| {
        // Progress is advisory: a full channel drops the update instead of slowing the upload.
        let _ = progress_tx.try_send(protocol::KnowledgeHubOperationProgressNotification {
            connection_id: connection_id.clone(),
            operation_id: operation_id.clone(),
            phase,
            done_bytes: done,
            total_bytes: total,
        });
    });
    let upload = DocUpload {
        kb_id: params.kb_id,
        source,
        title: params.title,
        classification: params.classification,
    };
    let work = service.doc_upload(
        &params.connection_id,
        &params.operation_id,
        upload,
        Some(sink),
    );
    tokio::pin!(work);
    let scoped = loop {
        tokio::select! {
            result = &mut work => break result?,
            Some(progress) = progress_rx.recv() => {
                let params = serde_json::to_value(progress).unwrap_or(Value::Null);
                let _ = send(outbound, notification(method::OPERATION_PROGRESS, params)).await;
            }
        }
    };
    let (document, duplicate) = match scoped.value.value {
        Some(uploaded) => (Some(uploaded.document), uploaded.duplicate),
        None => (
            None,
            scoped.value.operation.state
                == kcoder_types::knowledge_hub::KnowledgeHubOperationState::Duplicate,
        ),
    };
    to_value(protocol::KnowledgeHubDocUploadResult {
        connection_id: scoped.connection_id,
        workspace_id: scoped.workspace_id.unwrap_or_default(),
        connection_revision: scoped.connection_revision,
        operation: scoped.value.operation,
        document,
        duplicate,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use kcoder_config::CredentialStoreMode;

    fn service(profile: &Path) -> KnowledgeHubService {
        KnowledgeHubService::new(kcoder_knowledge_hub::ServiceOptions::for_profile(
            profile,
            CredentialStoreMode::File,
        ))
    }

    #[tokio::test]
    async fn staged_uploads_must_belong_to_this_connection() {
        let profile = tempfile::tempdir().unwrap();
        let service = service(profile.path());
        let (outbound, _rx) = mpsc::channel(4);
        let foreign = profile.path().join("not-staged.md");
        std::fs::write(&foreign, "secret").unwrap();
        let params = json!({
            "connectionId": "khc-1", "operationId": "0193b6c2-aaaa-7bbb-8ccc-1234567890ab",
            "kbId": "kb-1",
            "source": {"kind": "stagedAttachment", "attachmentPath": foreign, "fileName": "a.md"}
        });
        let prepared = prepare(
            method::DOC_UPLOAD,
            &params,
            profile.path(),
            &AttachmentDirectories::default(),
        );
        assert!(matches!(prepared, PreparedSource::File(Err(_))));
        let error = handle(&service, method::DOC_UPLOAD, &params, prepared, &outbound)
            .await
            .expect("doc/upload is a write method")
            .unwrap_err();
        assert!(error.has_reason("attachmentNotOwned"), "{error:?}");
        assert!(!serde_json::to_string(&error).unwrap().contains("secret"));
    }

    #[tokio::test]
    async fn write_params_are_validated_before_any_request() {
        let profile = tempfile::tempdir().unwrap();
        let service = service(profile.path());
        let (outbound, _rx) = mpsc::channel(4);
        let call = |method_name: &'static str, params: Value| {
            let service = &service;
            let outbound = outbound.clone();
            async move {
                handle(
                    service,
                    method_name,
                    &params,
                    PreparedSource::None,
                    &outbound,
                )
                .await
                .expect("write method")
            }
        };
        let error = call(
            method::KB_DELETE,
            json!({"connectionId": "khc-1", "operationId": "short", "kbId": "kb-1", "confirmName": "x"}),
        )
        .await
        .unwrap_err();
        assert_eq!(error.code, Code::InvalidRequest);
        let error = call(
            method::CHUNK_UPDATE,
            json!({"connectionId": "khc-1", "operationId": "op-12345678", "chunkId": "c-1", "content": "x"}),
        )
        .await
        .unwrap_err();
        assert_eq!(error.code, Code::InvalidRequest);
        let error = call(
            method::OPERATION_LIST,
            json!({"connectionId": "khc-missing"}),
        )
        .await
        .unwrap_err();
        assert_eq!(error.code, Code::NotFound);
        // The workspace source is resolved only inside the workspace.
        let params = json!({"connectionId": "khc-1", "operationId": "op-12345678", "kbId": "kb-1",
               "source": {"kind": "workspaceFile", "path": "/etc/passwd"}});
        let prepared = prepare(
            method::DOC_UPLOAD,
            &params,
            profile.path(),
            &AttachmentDirectories::default(),
        );
        let error = handle(&service, method::DOC_UPLOAD, &params, prepared, &outbound)
            .await
            .expect("write method")
            .unwrap_err();
        assert!(error.has_reason("pathOutsideWorkspace"), "{error:?}");
        assert!(
            handle(
                &service,
                method::KB_LIST,
                &json!({}),
                PreparedSource::None,
                &outbound
            )
            .await
            .is_none()
        );
    }
}
