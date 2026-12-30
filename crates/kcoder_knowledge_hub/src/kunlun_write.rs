//! Kunlun KB writes (`docs/api.md` §8–§10): knowledge bases, document creation and
//! management, and conditional chunk edits.
//!
//! Every write carries `X-Request-ID: kcoder-<operationId>`; document creation also sends
//! `Idempotency-Key: <operationId>`, so a repeated attempt returns the original document
//! (`Idempotent-Replayed: true`) instead of creating another one. A `409 duplicate_document`
//! with `details.existing` is a receipt for the existing document, not a failure.
use super::{
    CallKind, KunlunKbAdapter, WireChunk, WireDocument, WireErrorEnvelope, WireKnowledgeBase,
    map_error,
};
use crate::adapter::{
    ChunkPatch, ChunkUpdateOutcome, DocAction, DocPatch, KbDraft, KbPatch, RequestScope,
    UploadPayload, UploadReceipt, UploadRequest,
};
use crate::error::{SourceResult, incompatible};
use crate::transport::{HttpRequest, HttpResponse, WriteIdentity};
use kcoder_types::knowledge_hub::{
    KnowledgeHubDocument, KnowledgeHubErrorCode as Code, KnowledgeHubKnowledgeBase,
};
use serde::de::DeserializeOwned;
use serde_json::{Map, Value, json};
use std::time::Duration;

/// A content edit re-embeds the chunk before the server answers.
const CHUNK_EDIT_TIMEOUT: Duration = Duration::from_secs(120);
/// The server fetches an imported URL before it answers.
const URL_IMPORT_TIMEOUT: Duration = Duration::from_secs(90);
const TEXT_TIMEOUT: Duration = Duration::from_secs(90);

fn parse<T: DeserializeOwned>(body: &[u8], endpoint: &'static str) -> SourceResult<T> {
    serde_json::from_slice(body)
        .map_err(|_| incompatible(endpoint, "the server returned an unexpected response"))
}

fn details(response: &HttpResponse) -> Option<(String, Value)> {
    let envelope = serde_json::from_slice::<WireErrorEnvelope>(&response.body).ok()?;
    Some((
        envelope.error.code,
        envelope.error.details.unwrap_or(Value::Null),
    ))
}

fn insert_some(body: &mut Map<String, Value>, key: &str, value: Option<Value>) {
    if let Some(value) = value {
        body.insert(key.to_owned(), value);
    }
}

impl KunlunKbAdapter {
    async fn write(
        &self,
        request: HttpRequest<'_>,
        scope: RequestScope<'_>,
        operation_id: &str,
        idempotent: bool,
    ) -> SourceResult<HttpResponse> {
        let request = Self::scoped(request, scope).identified(WriteIdentity {
            operation_id,
            idempotent,
        });
        self.http.send(request).await
    }

    async fn write_json<T: DeserializeOwned>(
        &self,
        request: HttpRequest<'_>,
        scope: RequestScope<'_>,
        operation_id: &str,
        endpoint: &'static str,
    ) -> SourceResult<T> {
        let response = self.write(request, scope, operation_id, false).await?;
        if !(200..300).contains(&response.status) {
            return Err(map_error(&response, endpoint, CallKind::Authenticated));
        }
        parse(&response.body, endpoint)
    }

    pub(super) async fn create_kb(
        &self,
        scope: RequestScope<'_>,
        operation_id: &str,
        draft: &KbDraft,
    ) -> SourceResult<KnowledgeHubKnowledgeBase> {
        let mut body = Map::new();
        body.insert("name".into(), json!(draft.name));
        for (key, id) in [
            ("embeddingModelId", &draft.embedding_model_id),
            ("chatModelId", &draft.chat_model_id),
            ("rerankModelId", &draft.rerank_model_id),
        ] {
            insert_some(&mut body, key, id.as_ref().map(|v| json!(v)));
        }
        // Send the defaults explicitly so new libraries are consistent with older Kunlun KB deployments.
        body.insert(
            "chunking".into(),
            json!({ "strategy": "heading", "chunkSize": 1024, "chunkOverlap": 0 }),
        );
        insert_some(
            &mut body,
            "description",
            draft.description.as_ref().map(|value| json!(value)),
        );
        insert_some(
            &mut body,
            "classification",
            draft.classification.map(|value| json!(value)),
        );
        insert_some(
            &mut body,
            "workspaceReadable",
            draft.workspace_readable.map(|v| json!(v)),
        );
        let request = HttpRequest::post("/api/v1/knowledge-bases", Some(Value::Object(body)));
        self.write_json::<WireKnowledgeBase>(request, scope, operation_id, "knowledge-bases")
            .await
            .map(Into::into)
    }

    pub(super) async fn update_kb(
        &self,
        scope: RequestScope<'_>,
        operation_id: &str,
        kb_id: &str,
        patch: &KbPatch,
    ) -> SourceResult<KnowledgeHubKnowledgeBase> {
        let mut body = Map::new();
        insert_some(&mut body, "name", patch.name.as_ref().map(|v| json!(v)));
        insert_some(
            &mut body,
            "description",
            patch.description.as_ref().map(|v| json!(v)),
        );
        insert_some(
            &mut body,
            "classification",
            patch.classification.map(|v| json!(v)),
        );
        insert_some(
            &mut body,
            "workspaceReadable",
            patch.workspace_readable.map(|v| json!(v)),
        );
        if let Some(settings) = &patch.settings {
            insert_some(
                &mut body,
                "chunking",
                settings.chunking.as_ref().map(|value| json!(value)),
            );
            insert_some(
                &mut body,
                "retrieval",
                settings.retrieval.as_ref().map(|value| json!(value)),
            );
            insert_some(
                &mut body,
                "qa",
                settings.qa.as_ref().map(|value| json!(value)),
            );
        }
        let request =
            HttpRequest::patch("/api/v1/knowledge-bases", Value::Object(body)).segment(kb_id);
        let kb = self
            .write_json::<WireKnowledgeBase>(request, scope, operation_id, "knowledge-bases/{id}")
            .await?
            .into_detail();
        if patch.settings.is_some()
            && (kb.id != kb_id
                || scope.workspace_id != Some(kb.workspace_id.as_str())
                || crate::kb_settings::matches(&crate::kb_settings::digest(patch), &kb)
                    != Some(true))
        {
            return Err(incompatible(
                "knowledge-bases/{id}",
                "the knowledge base settings were not confirmed",
            ));
        }
        Ok(kb)
    }

    pub(super) async fn delete_kb(
        &self,
        scope: RequestScope<'_>,
        operation_id: &str,
        kb_id: &str,
    ) -> SourceResult<KnowledgeHubKnowledgeBase> {
        let request = HttpRequest::delete("/api/v1/knowledge-bases").segment(kb_id);
        self.write_json::<WireKnowledgeBase>(request, scope, operation_id, "knowledge-bases/{id}")
            .await
            .map(Into::into)
    }

    pub(super) async fn create_document(
        &self,
        scope: RequestScope<'_>,
        operation_id: &str,
        kb_id: &str,
        upload: UploadRequest,
    ) -> SourceResult<UploadReceipt> {
        let (request, endpoint) = match upload.payload {
            UploadPayload::File(stream) => {
                // Title and classification travel inside the multipart body built by the caller.
                let timeout = crate::upload::upload_timeout(stream.length);
                let request = HttpRequest {
                    stream: Some(stream),
                    timeout,
                    ..HttpRequest::post("/api/v1/knowledge-bases", None)
                };
                (request, "knowledge-bases/{id}/documents/file")
            }
            UploadPayload::Url { url } => {
                let mut body = Map::new();
                body.insert("url".into(), json!(url));
                insert_some(&mut body, "title", upload.title.map(|v| json!(v)));
                insert_some(
                    &mut body,
                    "classification",
                    upload.classification.map(|v| json!(v)),
                );
                let request = HttpRequest {
                    timeout: URL_IMPORT_TIMEOUT,
                    ..HttpRequest::post("/api/v1/knowledge-bases", Some(Value::Object(body)))
                };
                (request, "knowledge-bases/{id}/documents/url")
            }
            UploadPayload::Text { title, content } => {
                let mut body = Map::new();
                body.insert("title".into(), json!(title));
                body.insert("content".into(), json!(content));
                insert_some(
                    &mut body,
                    "classification",
                    upload.classification.map(|v| json!(v)),
                );
                let request = HttpRequest {
                    timeout: TEXT_TIMEOUT,
                    ..HttpRequest::post("/api/v1/knowledge-bases", Some(Value::Object(body)))
                };
                (request, "knowledge-bases/{id}/documents/text")
            }
        };
        let leaf = match endpoint {
            "knowledge-bases/{id}/documents/file" => "file",
            "knowledge-bases/{id}/documents/url" => "url",
            _ => "text",
        };
        let request = request.segment(kb_id).segment("documents").segment(leaf);
        let response = self.write(request, scope, operation_id, true).await?;
        if (200..300).contains(&response.status) {
            let document: WireDocument = parse(&response.body, endpoint)?;
            return Ok(UploadReceipt {
                document: document.into(),
                duplicate: false,
                replayed: response.replayed,
                http_status: response.status,
                request_id: response.request_id.clone(),
            });
        }
        if response.status == 409
            && let Some((code, details)) = details(&response)
            && code == "duplicate_document"
            && let Some(existing) = details.get("existing")
        {
            let document: WireDocument =
                serde_json::from_value(existing.clone()).map_err(|_| {
                    incompatible(endpoint, "the server returned an unexpected response")
                })?;
            return Ok(UploadReceipt {
                document: document.into(),
                duplicate: true,
                replayed: false,
                http_status: 409,
                request_id: response.request_id.clone(),
            });
        }
        let mut error = map_error(&response, endpoint, CallKind::Authenticated);
        if error.upstream_code.as_deref() == Some("duplicate_document") {
            // The existing document is above the caller's clearance; nothing was created.
            error = error.with_reason("duplicateDocument");
        }
        if error.code == Code::Unsupported && response.status == 415 {
            error = error.with_reason("unsupportedMediaType");
        }
        Err(error)
    }

    pub(super) async fn update_document(
        &self,
        scope: RequestScope<'_>,
        operation_id: &str,
        doc_id: &str,
        patch: &DocPatch,
    ) -> SourceResult<KnowledgeHubDocument> {
        let mut body = Map::new();
        insert_some(&mut body, "title", patch.title.as_ref().map(|v| json!(v)));
        insert_some(
            &mut body,
            "classification",
            patch.classification.map(|v| json!(v)),
        );
        let request = HttpRequest::patch("/api/v1/documents", Value::Object(body)).segment(doc_id);
        self.write_json::<WireDocument>(request, scope, operation_id, "documents/{id}")
            .await
            .map(Into::into)
    }

    pub(super) async fn document_action(
        &self,
        scope: RequestScope<'_>,
        operation_id: &str,
        doc_id: &str,
        action: DocAction,
    ) -> SourceResult<KnowledgeHubDocument> {
        let (request, endpoint) = match action {
            DocAction::Delete => (
                HttpRequest::delete("/api/v1/documents").segment(doc_id),
                "documents/{id}",
            ),
            DocAction::Reparse => (
                HttpRequest::post("/api/v1/documents", None)
                    .segment(doc_id)
                    .segment("reparse"),
                "documents/{id}/reparse",
            ),
            DocAction::Cancel => (
                HttpRequest::post("/api/v1/documents", None)
                    .segment(doc_id)
                    .segment("cancel"),
                "documents/{id}/cancel",
            ),
        };
        self.write_json::<WireDocument>(request, scope, operation_id, endpoint)
            .await
            .map(Into::into)
    }

    pub(super) async fn update_chunk(
        &self,
        scope: RequestScope<'_>,
        operation_id: &str,
        chunk_id: &str,
        patch: &ChunkPatch,
    ) -> SourceResult<ChunkUpdateOutcome> {
        let mut body = Map::new();
        insert_some(
            &mut body,
            "content",
            patch.content.as_ref().map(|v| json!(v)),
        );
        insert_some(&mut body, "enabled", patch.enabled.map(|v| json!(v)));
        insert_some(
            &mut body,
            "expectedContentHash",
            patch.expected_content_hash.as_ref().map(|v| json!(v)),
        );
        insert_some(
            &mut body,
            "expectedUpdatedAt",
            patch.expected_updated_at.as_ref().map(|v| json!(v)),
        );
        let request = HttpRequest {
            timeout: CHUNK_EDIT_TIMEOUT,
            ..HttpRequest::patch("/api/v1/chunks", Value::Object(body)).segment(chunk_id)
        };
        let response = self.write(request, scope, operation_id, false).await?;
        if (200..300).contains(&response.status) {
            let chunk: WireChunk = parse(&response.body, "chunks/{id}")?;
            return Ok(ChunkUpdateOutcome::Updated(chunk.into()));
        }
        if response.status == 409
            && let Some((code, details)) = details(&response)
            && code == "conflict"
            && (patch.expected_content_hash.is_some() || patch.expected_updated_at.is_some())
        {
            let current = details
                .get("current")
                .and_then(|value| serde_json::from_value::<WireChunk>(value.clone()).ok())
                .map(Into::into);
            if current.is_some() {
                return Ok(ChunkUpdateOutcome::Conflict(current));
            }
        }
        Err(map_error(&response, "chunks/{id}", CallKind::Authenticated))
    }
}
