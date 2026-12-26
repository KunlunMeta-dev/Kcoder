//! Remote writes and the operation journal against the fake server: idempotent replay,
//! duplicate receipts, lost receipts and reconciliation, 413 limit learning, accepted file
//! types (published and learned from 415), conditional
//! chunk edits, delete reconciliation, journal persistence, workspace path containment and
//! the per-connection upload slots.
mod support;

use kcoder_knowledge_hub::KbPatch;
use kcoder_knowledge_hub::{
    ChunkEdit, ChunkPatch, DocAction, DocPatch, DocUpload, KbDraft, KnowledgeHubService,
    UploadFile, UploadSource, open_workspace_file,
};
use kcoder_types::knowledge_hub::{
    KnowledgeHubErrorCode as Code, KnowledgeHubOperationKind as Kind,
    KnowledgeHubOperationState as State, KnowledgeHubReconcileOutcome as Outcome,
};
use std::io::Write as _;
use std::time::Duration;
use support::writes::{WRITABLE_CHUNK, edit_chunk_elsewhere, sha256};
use support::*;

async fn signed_in() -> (FakeKunlun, tempfile::TempDir, KnowledgeHubService, String) {
    let server = FakeKunlun::start().await;
    let profile = tempfile::tempdir().unwrap();
    let hub = file_service(profile.path());
    let (connection, _) = hub
        .login(login_request(&server.base_url, "alice", ALICE_PASSWORD))
        .await
        .unwrap();
    (server, profile, hub, connection.connection_id)
}

async fn new_kb(hub: &KnowledgeHubService, id: &str, name: &str) -> String {
    let created = hub
        .kb_create(
            id,
            &uuid(),
            KbDraft {
                workspace_readable: None,
                name: name.into(),
                description: Some("test".into()),
                classification: Some(0),
                ..KbDraft::default()
            },
        )
        .await
        .unwrap();
    created.value.value.unwrap().id
}

fn uuid() -> String {
    uuid::Uuid::new_v4().to_string()
}

fn text(kb: &str, title: &str, markdown: &str) -> DocUpload {
    DocUpload {
        kb_id: kb.into(),
        source: UploadSource::Text {
            title: title.into(),
            markdown: markdown.into(),
        },
        title: None,
        classification: None,
    }
}

fn file(dir: &std::path::Path, name: &str, bytes: &[u8]) -> UploadFile {
    let path = dir.join(name);
    std::fs::File::create(&path)
        .unwrap()
        .write_all(bytes)
        .unwrap();
    UploadFile::from_file(std::fs::File::open(&path).unwrap(), name).unwrap()
}

fn file_upload(kb: &str, upload: UploadFile) -> DocUpload {
    DocUpload {
        kb_id: kb.into(),
        source: UploadSource::File {
            file: upload,
            relative_path: Some("notes/a.md".into()),
        },
        title: None,
        classification: None,
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn writes_carry_the_operation_identity_and_settle_in_the_journal() {
    let (server, _profile, hub, id) = signed_in().await;
    let kb = new_kb(&hub, &id, "Notes").await;
    let op = uuid();
    let result = hub
        .doc_upload(&id, &op, text(&kb, "Guide", "# Guide\nhello"), None)
        .await
        .unwrap();
    let uploaded = result.value.value.unwrap();
    assert!(!uploaded.duplicate);
    assert_eq!(result.value.operation.state, State::Accepted);
    assert_eq!(result.value.operation.kind, Kind::DocUpload);
    assert_eq!(
        result.value.operation.target.doc_id.as_deref(),
        Some(uploaded.document.id.as_str())
    );
    let source = result.value.operation.source.clone().unwrap();
    assert_eq!(
        format!("sha256:{}", source.sha256.unwrap()),
        sha256(b"# Guide\nhello")
    );
    // The journal never stores the Markdown itself.
    let journal =
        std::fs::read_to_string(_profile.path().join("state/knowledge-hub/operations.jsonl"))
            .unwrap();
    assert!(!journal.contains("hello"));
    let identity = server.with(|state| state.writes.identities.last().cloned().unwrap());
    assert_eq!(identity.0, Some(format!("kcoder-{op}")));
    assert_eq!(identity.1, Some(op.clone()));

    // Submitting the same operation again returns the journaled result without a request.
    let attempts = server.with(|state| state.writes.create_attempts);
    let again = hub
        .doc_upload(&id, &op, text(&kb, "Guide", "# Guide\nhello"), None)
        .await
        .unwrap();
    assert_eq!(again.value.operation.state, State::Accepted);
    assert!(again.value.value.is_none());
    assert_eq!(server.with(|state| state.writes.create_attempts), attempts);

    // Reusing the ID for a different change is refused.
    let other_kb = new_kb(&hub, &id, "Other").await;
    let error = hub
        .doc_upload(&id, &op, text(&other_kb, "Guide", "x"), None)
        .await
        .unwrap_err();
    assert!(error.has_reason("operationIdReused"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn lost_upload_receipt_is_unknown_and_resubmission_replays_the_key() {
    let (server, _profile, hub, id) = signed_in().await;
    let kb = new_kb(&hub, &id, "Replay").await;
    server.with(|state| state.writes.drop_after_apply.push("doc.text"));
    let op = uuid();
    let error = hub
        .doc_upload(&id, &op, text(&kb, "Lost", "body"), None)
        .await
        .unwrap_err();
    assert!(error.has_reason("unknownOutcome"), "{error:?}");
    assert_eq!(error.operation_id.as_deref(), Some(op.as_str()));
    assert!(!error.retryable);
    let listed = hub.operation_list(&id, true, 50).await.unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].state, State::Unknown);

    // An explicit resubmission with the same ID is answered from the idempotency record.
    let replayed = hub
        .doc_upload(&id, &op, text(&kb, "Lost", "body"), None)
        .await
        .unwrap();
    let operation = replayed.value.operation;
    assert_eq!(operation.state, State::Accepted);
    assert!(operation.receipt.unwrap().replayed);
    assert_eq!(operation.attempts, 2);
    server.with(|state| {
        assert_eq!(
            state.writes.creations, 2,
            "the knowledge base and one document"
        );
        assert_eq!(state.writes.replays, 1);
    });
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn duplicate_content_is_a_receipt_for_the_existing_document() {
    let (server, profile, hub, id) = signed_in().await;
    let kb = new_kb(&hub, &id, "Dups").await;
    let first = hub
        .doc_upload(
            &id,
            &uuid(),
            file_upload(&kb, file(profile.path(), "a.md", b"same bytes")),
            None,
        )
        .await
        .unwrap();
    let seen = server.with(|state| state.writes.last_upload.clone().unwrap());
    assert_eq!(seen.file_name, "a.md");
    assert_eq!(seen.bytes, b"same bytes");
    let second = hub
        .doc_upload(
            &id,
            &uuid(),
            file_upload(&kb, file(profile.path(), "b.md", b"same bytes")),
            None,
        )
        .await
        .unwrap();
    assert_eq!(second.value.operation.state, State::Duplicate);
    let duplicate = second.value.value.unwrap();
    assert!(duplicate.duplicate);
    assert_eq!(
        duplicate.document.id,
        first.value.value.unwrap().document.id
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn knowledge_base_settings_preserve_other_fields_and_reconcile_lost_response() {
    let (server, _profile, hub, connection) = signed_in().await;
    let kb = new_kb(&hub, &connection, "Advanced settings").await;
    let patch = KbPatch {
        settings: Some(
            serde_json::from_value(serde_json::json!({
                "chunking": {"strategy": "recursive"},
                "retrieval": {"queryRewrite": true},
                "qa": {"temperature": null, "systemPrompt": "Use the source material."},
            }))
            .unwrap(),
        ),
        ..KbPatch::default()
    };
    server.with(|state| state.writes.drop_after_apply.push("kb.update"));
    let operation_id = uuid();
    let error = hub
        .kb_update(&connection, &operation_id, &kb, patch.clone(), None)
        .await
        .unwrap_err();
    assert!(error.has_reason("unknownOutcome"));
    let reconciled = hub
        .reconcile(&connection, &operation_id)
        .await
        .unwrap()
        .value;
    assert_eq!(reconciled.operation.outcome, Some(Outcome::Applied));
    let settings = reconciled.knowledge_base.unwrap().settings.unwrap();
    let chunking = settings.chunking.unwrap();
    assert_eq!(chunking.chunk_size, Some(1024));
    assert_eq!(chunking.chunk_overlap, Some(0));
    assert_eq!(
        settings.retrieval.as_ref().unwrap().query_rewrite,
        Some(true)
    );
    assert_eq!(settings.retrieval.unwrap().top_k, Some(10));
    assert_eq!(settings.qa.unwrap().temperature, Some(None));
    let read = hub.kb_read(&connection, &kb).await.unwrap().value;
    assert_eq!(read.chunking.unwrap().strategy, "recursive");

    server.with(|state| state.writes.drop_before_apply.push("kb.update"));
    let not_confirmed = uuid();
    let mut patch = patch;
    patch
        .settings
        .as_mut()
        .unwrap()
        .retrieval
        .as_mut()
        .unwrap()
        .query_rewrite = Some(false);
    hub.kb_update(&connection, &not_confirmed, &kb, patch, None)
        .await
        .unwrap_err();
    assert_eq!(
        hub.reconcile(&connection, &not_confirmed)
            .await
            .unwrap()
            .value
            .operation
            .outcome,
        Some(Outcome::Indeterminate)
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn reconcile_reads_the_server_instead_of_resending() {
    let (server, _profile, hub, id) = signed_in().await;
    let kb = new_kb(&hub, &id, "Reconcile").await;
    // Applied, receipt lost: found again by content hash.
    server.with(|state| state.writes.drop_after_apply.push("doc.text"));
    let applied = uuid();
    hub.doc_upload(&id, &applied, text(&kb, "Applied", "applied body"), None)
        .await
        .unwrap_err();
    let attempts = server.with(|state| state.writes.create_attempts);
    let reconciled = hub.reconcile(&id, &applied).await.unwrap();
    assert_eq!(reconciled.value.operation.state, State::Reconciled);
    assert_eq!(reconciled.value.operation.outcome, Some(Outcome::Applied));
    assert!(reconciled.value.document.is_some());
    assert_eq!(server.with(|state| state.writes.create_attempts), attempts);

    // Dropped before it was applied: not applied.
    server.with(|state| state.writes.drop_before_apply.push("doc.text"));
    let lost = uuid();
    hub.doc_upload(&id, &lost, text(&kb, "Lost", "never stored"), None)
        .await
        .unwrap_err();
    let reconciled = hub.reconcile(&id, &lost).await.unwrap();
    assert_eq!(
        reconciled.value.operation.outcome,
        Some(Outcome::NotApplied)
    );

    // A 500 after applying is also an unknown outcome, not a failure.
    server.with(|state| state.writes.fail_after_apply.push("kb.create"));
    let kb_op = uuid();
    let error = hub
        .kb_create(
            &id,
            &kb_op,
            KbDraft {
                name: "Half created".into(),
                ..KbDraft::default()
            },
        )
        .await
        .unwrap_err();
    assert!(error.has_reason("unknownOutcome"));
    let reconciled = hub.reconcile(&id, &kb_op).await.unwrap();
    assert_eq!(reconciled.value.operation.outcome, Some(Outcome::Applied));
    assert!(reconciled.value.operation.target.kb_id.is_some());
    // Submitting it again returns the reconciled result instead of creating a second one.
    let creations = server.with(|state| state.writes.creations);
    let again = hub
        .kb_create(
            &id,
            &kb_op,
            KbDraft {
                name: "Half created".into(),
                ..KbDraft::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(again.value.operation.outcome, Some(Outcome::Applied));
    assert_eq!(server.with(|state| state.writes.creations), creations);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn delete_with_lost_receipt_reconciles_from_the_object_state() {
    let (server, _profile, hub, id) = signed_in().await;
    let kb = new_kb(&hub, &id, "Deletes").await;
    let doc = hub
        .doc_upload(&id, &uuid(), text(&kb, "Gone", "x"), None)
        .await
        .unwrap()
        .value
        .value
        .unwrap()
        .document
        .id;
    server.with(|state| state.writes.drop_after_apply.push("doc.delete"));
    let op = uuid();
    let error = hub
        .doc_action(&id, &op, &doc, DocAction::Delete, Some("Gone"))
        .await
        .unwrap_err();
    assert!(error.has_reason("unknownOutcome"));
    let reconciled = hub.reconcile(&id, &op).await.unwrap();
    assert_eq!(reconciled.value.operation.outcome, Some(Outcome::Applied));
    assert_eq!(reconciled.value.operation.label.as_deref(), Some("Gone"));

    // A knowledge base is deleted only with its exact name.
    let error = hub
        .kb_delete(&id, &uuid(), &kb, "deletes")
        .await
        .unwrap_err();
    assert!(error.has_reason("confirmationMismatch"));
    let deleted = hub.kb_delete(&id, &uuid(), &kb, "Deletes").await.unwrap();
    assert_eq!(deleted.value.value.unwrap().status, "deleting");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn payload_too_large_lowers_the_known_limit() {
    let (server, profile, hub, id) = signed_in().await;
    let kb = new_kb(&hub, &id, "Limits").await;
    server.with(|state| state.writes.upload_limit = Some(10));
    let error = hub
        .doc_upload(
            &id,
            &uuid(),
            file_upload(&kb, file(profile.path(), "big.md", &[b'x'; 20])),
            None,
        )
        .await
        .unwrap_err();
    assert_eq!(error.code, Code::PayloadTooLarge);
    assert_eq!(error.limit, Some(10));
    let connection = hub.list().await.unwrap().remove(0);
    let capabilities = hub
        .capabilities(&connection.connection_id, None)
        .await
        .unwrap();
    assert_eq!(capabilities.value.limits.max_upload_bytes, 10);
    // The next oversized file is refused locally; nothing reaches the server or the journal.
    let attempts = server.with(|state| state.writes.create_attempts);
    let journaled = hub.operation_list(&id, false, 100).await.unwrap().len();
    let error = hub
        .doc_upload(
            &id,
            &uuid(),
            file_upload(&kb, file(profile.path(), "big2.md", &[b'y'; 15])),
            None,
        )
        .await
        .unwrap_err();
    assert!(error.has_reason("localLimit"));
    assert_eq!(server.with(|state| state.writes.create_attempts), attempts);
    assert_eq!(
        hub.operation_list(&id, false, 100).await.unwrap().len(),
        journaled
    );
}

async fn signed_in_with_types(
    types: Option<serde_json::Value>,
) -> (FakeKunlun, tempfile::TempDir, KnowledgeHubService, String) {
    let server = FakeKunlun::start().await;
    server.with(|state| state.supported_file_types = types);
    let profile = tempfile::tempdir().unwrap();
    let hub = file_service(profile.path());
    let (connection, _) = hub
        .login(login_request(&server.base_url, "alice", ALICE_PASSWORD))
        .await
        .unwrap();
    (server, profile, hub, connection.connection_id)
}

async fn supported_types(hub: &KnowledgeHubService, id: &str) -> Option<Vec<String>> {
    hub.capabilities(id, None)
        .await
        .unwrap()
        .value
        .limits
        .supported_file_types
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn published_file_types_refuse_other_files_before_sending() {
    let (server, profile, hub, id) = signed_in().await;
    let expected: Vec<String> = FAKE_FILE_TYPES.iter().map(|t| (*t).to_owned()).collect();
    assert_eq!(supported_types(&hub, &id).await, Some(expected.clone()));
    let kb = new_kb(&hub, &id, "Types").await;
    let attempts = server.with(|state| state.writes.create_attempts);
    let journaled = hub.operation_list(&id, false, 100).await.unwrap().len();
    for name in ["bundle.zip", "Makefile", "backup.tar"] {
        let error = hub
            .doc_upload(
                &id,
                &uuid(),
                file_upload(&kb, file(profile.path(), name, b"bytes")),
                None,
            )
            .await
            .unwrap_err();
        assert_eq!(error.code, Code::Unsupported, "{name}");
        assert!(error.has_reason("unsupportedMediaType"), "{name}");
        assert_eq!(error.supported_file_types.as_ref(), Some(&expected));
    }
    assert_eq!(server.with(|state| state.writes.create_attempts), attempts);
    assert_eq!(
        hub.operation_list(&id, false, 100).await.unwrap().len(),
        journaled
    );
    // Extensions compare case-insensitively.
    hub.doc_upload(
        &id,
        &uuid(),
        file_upload(&kb, file(profile.path(), "Guide.PDF", b"%PDF")),
        None,
    )
    .await
    .unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn missing_or_malformed_file_types_stay_unknown() {
    for published in [
        None,
        Some(serde_json::json!("pdf")),
        Some(serde_json::json!(["pdf", "PDF"])),
        Some(serde_json::json!([])),
    ] {
        let (_server, profile, hub, id) = signed_in_with_types(published.clone()).await;
        assert_eq!(supported_types(&hub, &id).await, None, "{published:?}");
        // Unknown: the server decides, so the file is sent.
        let kb = new_kb(&hub, &id, "Unknown").await;
        hub.doc_upload(
            &id,
            &uuid(),
            file_upload(&kb, file(profile.path(), "bundle.zip", b"zip")),
            None,
        )
        .await
        .unwrap();
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn unsupported_media_type_teaches_the_accepted_types() {
    let (server, profile, hub, id) = signed_in_with_types(None).await;
    let kb = new_kb(&hub, &id, "Learned").await;
    server.with(|state| state.writes.accepted_types = Some(vec!["md".into(), "txt".into()]));
    let error = hub
        .doc_upload(
            &id,
            &uuid(),
            file_upload(&kb, file(profile.path(), "slides.pptx", b"pptx")),
            None,
        )
        .await
        .unwrap_err();
    assert_eq!(error.code, Code::Unsupported);
    assert!(error.has_reason("unsupportedMediaType"));
    let learned = Some(vec!["md".to_owned(), "txt".to_owned()]);
    assert_eq!(error.supported_file_types, learned);
    assert_eq!(supported_types(&hub, &id).await, learned);
    // The next unsupported file is refused locally; nothing reaches the server.
    let attempts = server.with(|state| state.writes.create_attempts);
    let error = hub
        .doc_upload(
            &id,
            &uuid(),
            file_upload(&kb, file(profile.path(), "sheet.xlsx", b"xlsx")),
            None,
        )
        .await
        .unwrap_err();
    assert!(error.has_reason("unsupportedMediaType"));
    assert_eq!(server.with(|state| state.writes.create_attempts), attempts);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn stale_chunk_edits_return_the_current_version() {
    let (server, _profile, hub, id) = signed_in().await;
    let base = hub.chunk_read(&id, WRITABLE_CHUNK).await.unwrap().value;
    server.with(|state| edit_chunk_elsewhere(&mut state.writes, "Someone else's text."));
    let patch = |content: &str, hash: Option<String>| ChunkPatch {
        content: Some(content.into()),
        enabled: None,
        expected_content_hash: hash,
        expected_updated_at: None,
    };
    let stale = hub
        .chunk_update(
            &id,
            &uuid(),
            WRITABLE_CHUNK,
            patch("My edit.", base.content_hash.clone()),
            None,
        )
        .await
        .unwrap();
    assert_eq!(stale.value.operation.state, State::Rejected);
    let ChunkEdit::Conflict(Some(current)) = stale.value.value.unwrap() else {
        panic!("expected a conflict with the current chunk");
    };
    assert_eq!(current.content, "Someone else's text.");
    assert!(current.citation_handle.starts_with("kh1:"));
    // Retrying on top of the server's version succeeds.
    let op = uuid();
    let updated = hub
        .chunk_update(
            &id,
            &op,
            WRITABLE_CHUNK,
            patch("My edit.", current.content_hash.clone()),
            None,
        )
        .await
        .unwrap();
    let ChunkEdit::Updated(chunk) = updated.value.value.unwrap() else {
        panic!("expected an update");
    };
    assert_eq!(chunk.content, "My edit.");
    assert!(chunk.edited);
    let reconciled = hub.reconcile(&id, &op).await.unwrap();
    assert_eq!(
        reconciled.value.operation.outcome, None,
        "settled entries keep their state"
    );
    assert_eq!(reconciled.value.operation.state, State::Accepted);
    // An edit must name the version it is based on.
    let error = hub
        .chunk_update(&id, &uuid(), WRITABLE_CHUNK, patch("x", None), None)
        .await
        .unwrap_err();
    assert!(error.has_reason("expectationRequired"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn lost_chunk_edit_reconciles_by_content_hash() {
    let (server, _profile, hub, id) = signed_in().await;
    let base = hub.chunk_read(&id, WRITABLE_CHUNK).await.unwrap().value;
    server.with(|state| state.writes.drop_after_apply.push("chunk.update"));
    let op = uuid();
    let error = hub
        .chunk_update(
            &id,
            &op,
            WRITABLE_CHUNK,
            ChunkPatch {
                content: Some("Edited offline.".into()),
                enabled: None,
                expected_content_hash: base.content_hash.clone(),
                expected_updated_at: None,
            },
            None,
        )
        .await
        .unwrap_err();
    assert!(error.has_reason("unknownOutcome"));
    let reconciled = hub.reconcile(&id, &op).await.unwrap();
    assert_eq!(reconciled.value.operation.outcome, Some(Outcome::Applied));
    assert_eq!(reconciled.value.chunk.unwrap().content, "Edited offline.");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_rejected_401_is_refreshed_and_retried_once() {
    let (server, _profile, hub, id) = signed_in().await;
    let kb = new_kb(&hub, &id, "Auth").await;
    server.expire_access_tokens();
    let result = hub
        .doc_update(
            &id,
            &uuid(),
            &{
                hub.doc_upload(&id, &uuid(), text(&kb, "Before", "x"), None)
                    .await
                    .unwrap()
                    .value
                    .value
                    .unwrap()
                    .document
                    .id
            },
            DocPatch {
                title: Some("After".into()),
                classification: None,
            },
            None,
        )
        .await
        .unwrap();
    assert_eq!(result.value.value.unwrap().title, "After");
    assert_eq!(server.with(|state| state.refresh_calls), 1);
    server.with(|state| assert_eq!(state.writes.creations, 2));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn journal_survives_restart_and_reports_abandoned_sends_as_unknown() {
    let (server, profile, hub, id) = signed_in().await;
    let kb = new_kb(&hub, &id, "Persist").await;
    server.with(|state| state.writes.drop_after_apply.push("doc.text"));
    let op = uuid();
    hub.doc_upload(&id, &op, text(&kb, "Persist", "y"), None)
        .await
        .unwrap_err();
    drop(hub);
    let restarted = file_service(profile.path());
    let operation = restarted.operation_read(&id, &op).await.unwrap();
    assert_eq!(operation.state, State::Unknown);
    let listed = restarted.operation_list(&id, false, 10).await.unwrap();
    assert_eq!(listed.len(), 2, "knowledge base creation and the upload");
    assert_eq!(listed[0].operation_id, op, "newest first");
    // Another connection cannot read it.
    let error = restarted
        .operation_read("khc-other", &op)
        .await
        .unwrap_err();
    assert_eq!(error.code, Code::NotFound);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn uploads_use_two_slots_per_connection() {
    let (server, profile, hub, id) = signed_in().await;
    let kb = new_kb(&hub, &id, "Slots").await;
    server.with(|state| state.writes.upload_delay = Duration::from_millis(600));
    let hub = std::sync::Arc::new(hub);
    let mut running = Vec::new();
    for index in 0..2 {
        let hub = hub.clone();
        let (id, kb) = (id.clone(), kb.clone());
        let upload = file(
            profile.path(),
            &format!("slot{index}.md"),
            format!("slot {index}").as_bytes(),
        );
        running.push(tokio::spawn(async move {
            hub.doc_upload(&id, &uuid(), file_upload(&kb, upload), None)
                .await
        }));
    }
    tokio::time::sleep(Duration::from_millis(200)).await;
    let error = hub
        .doc_upload(
            &id,
            &uuid(),
            file_upload(&kb, file(profile.path(), "third.md", b"third")),
            None,
        )
        .await
        .unwrap_err();
    assert!(error.has_reason("uploadSlotsBusy"), "{error:?}");
    // Ordinary requests are not blocked by the running uploads.
    hub.kb_list(&id, None, None, None).await.unwrap();
    for task in running {
        task.await.unwrap().unwrap();
    }
    hub.doc_upload(
        &id,
        &uuid(),
        file_upload(&kb, file(profile.path(), "third.md", b"third")),
        None,
    )
    .await
    .unwrap();
}

#[test]
fn workspace_files_must_stay_inside_the_workspace() {
    let root = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    std::fs::create_dir(root.path().join("docs")).unwrap();
    std::fs::write(root.path().join("docs/a.md"), "inside").unwrap();
    std::fs::write(outside.path().join("secret.md"), "outside").unwrap();
    let opened = open_workspace_file(root.path(), "docs/a.md").unwrap();
    assert_eq!(opened.file_name, "a.md");
    assert_eq!(opened.size, 6);
    let absolute = root.path().join("docs/a.md");
    assert!(open_workspace_file(root.path(), absolute.to_str().unwrap()).is_ok());
    for escape in [
        "../secret.md".to_owned(),
        "docs/../../secret.md".to_owned(),
        outside.path().join("secret.md").display().to_string(),
        "docs".to_owned(),
        String::new(),
    ] {
        let error = open_workspace_file(root.path(), &escape).unwrap_err();
        assert!(error.has_reason("pathOutsideWorkspace"), "{escape}");
    }
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(
            outside.path().join("secret.md"),
            root.path().join("link.md"),
        )
        .unwrap();
        std::os::unix::fs::symlink(outside.path(), root.path().join("linked-dir")).unwrap();
        std::fs::hard_link(
            outside.path().join("secret.md"),
            root.path().join("hard.md"),
        )
        .unwrap();
        for escape in ["link.md", "linked-dir/secret.md", "hard.md"] {
            let error = open_workspace_file(root.path(), escape).unwrap_err();
            assert!(error.has_reason("pathOutsideWorkspace"), "{escape}");
        }
    }
}

#[tokio::test]
async fn kb_creation_sends_explicit_models_without_replacing_server_defaults() {
    let (server, _profile, hub, id) = signed_in().await;
    new_kb(&hub, &id, "Server defaults").await;
    let before = server.with(|s| s.writes.last_kb_create.clone()).unwrap();
    for key in ["embeddingModelId", "chatModelId", "rerankModelId"] {
        assert!(before.get(key).is_none());
    }
    let draft = KbDraft {
        name: "Configured".into(),
        embedding_model_id: Some("embedding-1".into()),
        chat_model_id: Some("chat-1".into()),
        rerank_model_id: Some("rerank-1".into()),
        ..KbDraft::default()
    };
    hub.kb_create(&id, &uuid(), draft.clone()).await.unwrap();
    let body = server.with(|s| s.writes.last_kb_create.clone()).unwrap();
    assert_eq!(body["embeddingModelId"], "embedding-1");
    assert_eq!(body["chatModelId"], "chat-1");
    assert_eq!(body["rerankModelId"], "rerank-1");
    let bad = KbDraft {
        embedding_model_id: Some("../foreign".into()),
        ..draft
    };
    assert_eq!(
        hub.kb_create(&id, &uuid(), bad).await.unwrap_err().code,
        Code::InvalidRequest
    );
    assert_eq!(server.with(|s| s.writes.create_attempts), 2);
}
