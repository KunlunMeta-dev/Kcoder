//! Live check against a real Kunlun KB. Ignored by default; requires `KH_LIVE_URL`,
//! `KH_LIVE_USER` and `KH_LIVE_PASSWORD` in the environment. It creates and ends its own
//! sign-in session. Browse and Q&A accept a fixture knowledge base via `KH_LIVE_KB_ID`.
//! Q&A creates and deletes a session; writes require a separate opt-in and use a new KB.
mod support;

use kcoder_config::CredentialStoreMode;
use kcoder_knowledge_hub::{ConnectionStore, SearchRequest, TokenVault};
use std::sync::Arc;
use support::*;

fn env(name: &str) -> Option<String> {
    std::env::var(name).ok().filter(|value| !value.is_empty())
}

#[tokio::test]
#[ignore = "requires KH_LIVE_URL pointing to a live Kunlun KB"]
async fn live_kunlun_kb_public_identity() {
    use kcoder_knowledge_hub::{KnowledgeSourceAdapter, KunlunKbAdapter, ServerAddress};

    let url = env("KH_LIVE_URL").expect("KH_LIVE_URL is required");
    let adapter = KunlunKbAdapter::new(ServerAddress::resolve(&url).await.unwrap()).unwrap();
    let server = adapter
        .identify()
        .await
        .expect("identify a compatible Kunlun KB");
    assert_eq!(server.identity.product, "kunlun-kb");
    assert_eq!(server.identity.api_version, "1");
    assert!(!server.identity.version.is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires a live Kunlun KB and KH_LIVE_* credentials"]
async fn live_kunlun_kb_relogin_after_own_session_is_revoked() {
    use futures::FutureExt as _;
    use kcoder_knowledge_hub::{KnowledgeSourceAdapter, KunlunKbAdapter, ServerAddress};
    use kcoder_types::knowledge_hub::{
        KnowledgeHubConnectionState as State, KnowledgeHubErrorCode as Code,
    };

    let url = env("KH_LIVE_URL").expect("KH_LIVE_URL is required");
    let user = env("KH_LIVE_USER").expect("KH_LIVE_USER is required");
    let sign_in = || {
        login_request(
            &url,
            &user,
            &env("KH_LIVE_PASSWORD").expect("KH_LIVE_PASSWORD is required"),
        )
    };
    let profile = tempfile::tempdir().unwrap();
    let hub = file_service(profile.path());
    let (original, _) = hub.login(sign_in()).await.unwrap();
    let id = original.connection_id;
    let result = std::panic::AssertUnwindSafe(async {
        let state = profile.path().join("state/knowledge-hub");
        let record = ConnectionStore::new(&state).get(&id).unwrap();
        let vault = TokenVault::new(
            state.join("tokens"),
            CredentialStoreMode::File,
            Arc::new(MemoryKeyring::default()),
        );
        let tokens = vault
            .load(&record.token_ref, record.token_storage)
            .unwrap()
            .unwrap();
        // Revoke only the test's newly created server session, without changing local state.
        let adapter = KunlunKbAdapter::new(ServerAddress::resolve(&url).await.unwrap()).unwrap();
        adapter.logout(&tokens.access_token).await.unwrap();
        drop(tokens);
        let err = hub.kb_list(&id, None, None, Some(1)).await.unwrap_err();
        assert_eq!(err.code, Code::SessionExpired);
        assert_eq!(hub.list().await.unwrap()[0].state, State::ReloginRequired);
        let mut login = sign_in();
        login.connection_id = Some(id.clone());
        let (restored, created) = hub.login(login).await.unwrap();
        assert!(!created);
        assert_eq!(restored.connection_id, id);
        assert_eq!(restored.principal.user_id, original.principal.user_id);
        assert_eq!(restored.state, State::Active);
        hub.kb_list(&id, None, None, Some(1)).await.unwrap();
    })
    .catch_unwind()
    .await;
    let (_, confirmed) = hub.logout(&id, None).await.unwrap();
    if let Err(panic) = result {
        std::panic::resume_unwind(panic);
    }
    assert!(confirmed);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires a live Kunlun KB and KH_LIVE_* credentials"]
async fn live_kunlun_kb_login_browse_search_rotate_logout() {
    let (Some(url), Some(user), Some(password)) = (
        env("KH_LIVE_URL"),
        env("KH_LIVE_USER"),
        env("KH_LIVE_PASSWORD"),
    ) else {
        panic!("KH_LIVE_URL, KH_LIVE_USER and KH_LIVE_PASSWORD are required");
    };
    let profile = tempfile::tempdir().unwrap();
    let hub = file_service(profile.path());
    let (connection, created) = hub
        .login(login_request(&url, &user, &password))
        .await
        .unwrap_or_else(|error| panic!("login failed: {:?} {:?}", error.code, error.reason));
    drop(password);
    assert!(created);
    println!(
        "live: server {} {} apiVersion {}; workspaces {}; insecureTransport {}",
        connection.server_identity.product,
        connection.server_identity.version,
        connection.server_identity.api_version,
        connection.workspaces.len(),
        connection.insecure_transport
    );
    let id = connection.connection_id.clone();

    // Collect knowledge bases across every workspace page.
    let mut kbs = Vec::new();
    let mut cursor = None;
    loop {
        let page = hub
            .kb_list(&id, None, cursor.clone(), Some(100))
            .await
            .unwrap();
        kbs.extend(page.value.items);
        cursor = page.value.next_cursor;
        if cursor.is_none() {
            break;
        }
    }
    println!(
        "live: {} knowledge bases in the active workspace",
        kbs.len()
    );
    assert!(
        !kbs.is_empty(),
        "the test server should expose knowledge bases"
    );
    let kb = match env("KH_LIVE_KB_ID") {
        Some(selected) => kbs
            .iter()
            .find(|kb| kb.id == selected && kb.access.can_read),
        None => kbs
            .iter()
            .find(|kb| kb.name.starts_with("Backend KB") && kb.access.can_read)
            .or_else(|| kbs.iter().find(|kb| kb.access.can_read)),
    }
    .expect("a readable fixture knowledge base in the active workspace");

    let docs = hub
        .doc_list(&id, &kb.id, Default::default(), None, Some(20))
        .await
        .unwrap();
    println!(
        "live: {} documents on the first page",
        docs.value.items.len()
    );
    let capabilities = hub.capabilities(&id, Some(&kb.id)).await.unwrap();
    assert!(capabilities.value.operations["kb.read"].supported);

    let fixture_query = env("KH_LIVE_SEARCH_QUERY");
    let query_rewrite = env("KH_LIVE_QUERY_REWRITE").as_deref() == Some("1");
    if query_rewrite {
        assert!(capabilities.value.operations["search.queryRewrite"].supported);
    }
    let search = hub
        .search(
            &id,
            SearchRequest {
                kb_ids: vec![kb.id.clone()],
                query: fixture_query.clone().unwrap_or_else(|| "handbook".into()),
                top_k: Some(5),
                query_rewrite: query_rewrite.then_some(true),
                ..SearchRequest::default()
            },
        )
        .await
        .unwrap_or_else(|error| panic!("search failed: {:?} {:?}", error.code, error.reason));
    println!(
        "live: search returned {} hits (tookMs {:?})",
        search.value.hits.len(),
        search.value.took_ms
    );
    if fixture_query.is_some() {
        assert!(
            !search.value.hits.is_empty(),
            "the fixture query must retrieve a passage"
        );
    }
    if query_rewrite {
        let outcome = search
            .value
            .diagnostics
            .as_ref()
            .and_then(|diagnostics| diagnostics.query_rewrite_outcome)
            .expect("the deployed server should report the outcome of the requested rewrite");
        let variants = &search.value.query_rewrites;
        assert!(variants.len() <= 3);
        assert_eq!(outcome.code() == "ok", !variants.is_empty());
        assert_eq!(search.value.rewritten_query.as_ref(), variants.first());
        println!(
            "live: query rewrite outcome {}, executed alternatives {}",
            outcome.code(),
            variants.len()
        );
    }
    if let Some(hit) = search.value.hits.first() {
        let resolved = hub.citation_resolve(&hit.citation_handle).await.unwrap();
        assert!(resolved.value.available);
        assert_eq!(resolved.value.citation.unwrap().kb_id, kb.id);
    }

    // Force a refresh by marking the stored access token expired locally.
    let store = ConnectionStore::new(profile.path().join("state/knowledge-hub"));
    let record = store.get(&id).unwrap();
    let vault = TokenVault::new(
        profile.path().join("state/knowledge-hub/tokens"),
        CredentialStoreMode::File,
        Arc::new(MemoryKeyring::default()),
    );
    let mut tokens = vault
        .load(&record.token_ref, record.token_storage)
        .unwrap()
        .unwrap();
    let before = tokens.refresh_token.clone();
    tokens.access_expires_at_ms = 0;
    vault
        .store(&record.token_ref, record.token_storage, &tokens)
        .unwrap();
    hub.kb_list(&id, None, None, Some(1)).await.unwrap();
    let rotated = vault
        .load(&record.token_ref, record.token_storage)
        .unwrap()
        .unwrap();
    assert!(
        rotated.refresh_token != before,
        "refresh token should rotate"
    );
    hub.kb_list(&id, None, None, Some(1)).await.unwrap();
    println!("live: refresh token rotated and the new pair works");

    let current = hub.list().await.unwrap().remove(0);
    let (signed_out, confirmed) = hub.logout(&id, Some(current.revision)).await.unwrap();
    assert!(confirmed, "the server should confirm logout");
    println!("live: logout confirmed; state {:?}", signed_out.state);
}

/// Live Q&A: creates its own session in the "Backend KB" knowledge base, streams one answer
/// and deletes the session again. Only the session created here is touched.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires a live Kunlun KB with a chat model and KH_LIVE_* credentials"]
async fn live_kunlun_kb_chat_streams_an_answer_with_references() {
    use kcoder_knowledge_hub::{ChatOwner, ChatTurn};
    use kcoder_types::knowledge_hub::KnowledgeHubChatEvent as Event;
    let (Some(url), Some(user), Some(password)) = (
        env("KH_LIVE_URL"),
        env("KH_LIVE_USER"),
        env("KH_LIVE_PASSWORD"),
    ) else {
        panic!("KH_LIVE_URL, KH_LIVE_USER and KH_LIVE_PASSWORD are required");
    };
    let profile = tempfile::tempdir().unwrap();
    let hub = file_service(profile.path());
    let (connection, _) = hub
        .login(login_request(&url, &user, &password))
        .await
        .unwrap_or_else(|error| panic!("login failed: {:?} {:?}", error.code, error.reason));
    drop(password);
    let id = connection.connection_id.clone();
    let kb = if let Some(selected) = env("KH_LIVE_KB_ID") {
        hub.kb_read(&id, &selected)
            .await
            .expect("read the selected fixture KB")
            .value
    } else {
        hub.kb_list(&id, None, None, Some(100))
            .await
            .unwrap()
            .value
            .items
            .into_iter()
            .find(|kb| kb.name.starts_with("Backend KB") && kb.access.can_read)
            .expect("set KH_LIVE_KB_ID to a readable test KB or supply a Backend KB sample")
    };
    let session = hub
        .chat_session_create(&id, vec![kb.id.clone()], Some("KCoder live check".into()))
        .await
        .unwrap()
        .value;
    println!("live: created a test chat session");
    let owner = ChatOwner::new();
    let result = async {
        let mut stream = hub
            .chat_start(
                &owner,
                &id,
                &session.id,
                ChatTurn {
                    retry_message_id: None,
                    query: "What is the expense policy?".into(),
                    kb_ids: vec![kb.id.clone()],
                    doc_ids: Vec::new(),
                },
            )
            .await
            .unwrap_or_else(|error| panic!("chat failed: {:?} {:?}", error.code, error.reason));
        let mut answer = String::new();
        let mut references = 0;
        let mut kinds = Vec::new();
        let mut last = 0;
        let finished = tokio::time::timeout(std::time::Duration::from_secs(300), async {
            while let Some(item) = stream.next().await {
                assert!(item.seq >= last, "sequence numbers never go back");
                last = item.seq;
                match &item.event {
                    Event::Answer { delta } => answer.push_str(delta),
                    Event::References { references: items } => {
                        references = items.len();
                        assert!(items.iter().all(|item| item.citation_handle.starts_with("kh1:")));
                    }
                    _ => {}
                }
                let kind = serde_json::to_value(&item.event).unwrap()["kind"]
                    .as_str()
                    .unwrap()
                    .to_owned();
                if kinds.last() != Some(&kind) {
                    kinds.push(kind);
                }
                if let Event::Complete { finish_reason, unknown_events, duplicate_events, .. } =
                    &item.event
                {
                    println!(
                        "live: complete {finish_reason:?}; unknown {unknown_events}, duplicate {duplicate_events}"
                    );
                }
                if let Event::Interrupted { error, .. } = &item.event {
                    panic!("stream interrupted: {:?} {:?}", error.code, error.reason);
                }
            }
        })
        .await;
        assert!(finished.is_ok(), "the answer did not finish in time");
        println!("live: event kinds {kinds:?}");
        println!(
            "live: {} answer characters, {references} references, last seq {last}",
            answer.chars().count()
        );
        assert!(
            !answer.trim().is_empty(),
            "an answer or the no-match reply streams"
        );
        assert!(kinds.first().map(String::as_str) == Some("started"));
        let messages = hub
            .chat_messages(&id, &session.id, None, None)
            .await
            .unwrap();
        assert!(
            messages.value.items.len() >= 2,
            "question and answer are saved"
        );
        let sessions = hub.chat_sessions(&id, None, Some(50)).await.unwrap();
        assert!(
            sessions
                .value
                .items
                .iter()
                .any(|item| item.id == session.id)
        );
    };
    // Clean up the session created here even when an assertion fails.
    let outcome = futures::FutureExt::catch_unwind(std::panic::AssertUnwindSafe(result)).await;
    hub.chat_session_delete(&id, &session.id).await.unwrap();
    println!("live: deleted session {}", session.id);
    let current = hub.list().await.unwrap().remove(0);
    hub.logout(&id, Some(current.revision)).await.unwrap();
    if let Err(panic) = outcome {
        std::panic::resume_unwind(panic);
    }
}

/// Writes against a live server, in a knowledge base this test creates and deletes. Also
/// requires `KH_LIVE_WRITE=1`: it never touches existing knowledge bases.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires a live Kunlun KB, KH_LIVE_* credentials and KH_LIVE_WRITE=1"]
async fn live_kunlun_kb_write_journal_and_cleanup() {
    use kcoder_knowledge_hub::{
        ChunkEdit, ChunkPatch, DocAction, DocPatch, DocUpload, KbDraft, UploadFile, UploadSource,
    };
    use kcoder_types::knowledge_hub::{
        KnowledgeHubDocumentStatusKind as Status, KnowledgeHubErrorCode as Code,
        KnowledgeHubOperationState as State,
    };
    use std::time::Duration;
    let (Some(url), Some(user), Some(password), Some("1")) = (
        env("KH_LIVE_URL"),
        env("KH_LIVE_USER"),
        env("KH_LIVE_PASSWORD"),
        env("KH_LIVE_WRITE").as_deref(),
    ) else {
        panic!("KH_LIVE_URL, KH_LIVE_USER, KH_LIVE_PASSWORD and KH_LIVE_WRITE=1 are required");
    };
    let profile = tempfile::tempdir().unwrap();
    let hub = file_service(profile.path());
    let (connection, _) = hub
        .login(login_request(&url, &user, &password))
        .await
        .unwrap_or_else(|error| panic!("login failed: {:?} {:?}", error.code, error.reason));
    drop(password);
    let id = connection.connection_id.clone();
    let op = || uuid::Uuid::new_v4().to_string();
    let name = format!(
        "kcoder-p5-test-{}",
        &uuid::Uuid::new_v4().simple().to_string()[..8]
    );
    let kb = hub
        .kb_create(
            &id,
            &op(),
            KbDraft {
                workspace_readable: None,
                name: name.clone(),
                description: Some(
                    "Created by the KCoder live write test; deleted at the end.".into(),
                ),
                classification: Some(0),
                ..KbDraft::default()
            },
        )
        .await
        .unwrap_or_else(|error| panic!("create failed: {error:?}"))
        .value
        .value
        .unwrap();
    println!("live: created test knowledge base {name}");
    use futures::FutureExt as _;
    // Catch a failed assertion so the test knowledge base is always deleted.
    let result = std::panic::AssertUnwindSafe(async {
        let dir = tempfile::tempdir().unwrap();
        let file = |name: &str, text: &str| {
            let path = dir.path().join(name);
            std::fs::write(&path, text).unwrap();
            UploadFile::from_file(std::fs::File::open(&path).unwrap(), name).unwrap()
        };
        let upload = |file: UploadFile| DocUpload {
            kb_id: kb.id.clone(),
            source: UploadSource::File {
                file,
                relative_path: None,
            },
            title: None,
            classification: None,
        };
        let first = hub
            .doc_upload(
                &id,
                &op(),
                upload(file(
                    "alpha.md",
                    "# Alpha\n\nKCoder live write test alpha.\n",
                )),
                None,
            )
            .await
            .unwrap();
        assert_eq!(first.value.operation.state, State::Accepted);
        let alpha = first.value.value.unwrap().document;
        let second = hub
            .doc_upload(
                &id,
                &op(),
                upload(file("beta.md", "# Beta\n\nKCoder live write test beta.\n")),
                None,
            )
            .await
            .unwrap();
        let beta = second.value.value.unwrap().document;
        let again = hub
            .doc_upload(
                &id,
                &op(),
                upload(file(
                    "alpha-copy.md",
                    "# Alpha\n\nKCoder live write test alpha.\n",
                )),
                None,
            )
            .await
            .unwrap();
        assert_eq!(again.value.operation.state, State::Duplicate);
        assert_eq!(again.value.value.unwrap().document.id, alpha.id);
        let text = hub
            .doc_upload(
                &id,
                &op(),
                DocUpload {
                    kb_id: kb.id.clone(),
                    source: UploadSource::Text {
                        title: "Gamma notes".into(),
                        markdown: "# Gamma\n\nAdded as text by the KCoder live write test.\n"
                            .into(),
                    },
                    title: None,
                    classification: None,
                },
                None,
            )
            .await
            .unwrap()
            .value
            .value
            .unwrap()
            .document;
        // Wait for processing (CPU embeddings on the test server).
        let mut ids = vec![alpha.id.clone(), beta.id.clone(), text.id.clone()];
        if let Some(url) = env("KH_LIVE_DOCUMENT_URL") {
            let imported = hub
                .doc_upload(
                    &id,
                    &op(),
                    DocUpload {
                        kb_id: kb.id.clone(),
                        source: UploadSource::Url { url },
                        title: Some("KCoder live URL sample".into()),
                        classification: Some(0),
                    },
                    None,
                )
                .await
                .unwrap()
                .value
                .value
                .unwrap()
                .document;
            assert_eq!(imported.kb_id, kb.id);
            ids.push(imported.id);
        }
        let deadline = tokio::time::Instant::now() + Duration::from_secs(300);
        loop {
            let statuses = hub
                .doc_status_batch(&id, ids.clone())
                .await
                .unwrap()
                .value
                .0;
            if statuses.iter().all(|doc| doc.status == Status::Ready) && statuses.len() == ids.len()
            {
                break;
            }
            assert!(
                statuses.iter().all(|doc| doc.status != Status::Failed),
                "processing failed: {statuses:?}"
            );
            assert!(
                tokio::time::Instant::now() < deadline,
                "documents did not become ready"
            );
            tokio::time::sleep(Duration::from_secs(3)).await;
        }
        let renamed = hub
            .doc_update(
                &id,
                &op(),
                &beta.id,
                DocPatch {
                    title: Some("Beta (renamed)".into()),
                    classification: None,
                },
                None,
            )
            .await
            .unwrap()
            .value
            .value
            .unwrap();
        assert_eq!(renamed.title, "Beta (renamed)");
        let chunk = hub
            .chunk_list(&id, &alpha.id, None, Some(10))
            .await
            .unwrap()
            .value
            .items
            .remove(0);
        let stale = hub
            .chunk_update(
                &id,
                &op(),
                &chunk.id,
                ChunkPatch {
                    content: Some("stale edit".into()),
                    enabled: None,
                    expected_content_hash: Some("sha256:0000".into()),
                    expected_updated_at: None,
                },
                None,
            )
            .await
            .unwrap();
        assert!(
            matches!(stale.value.value, Some(ChunkEdit::Conflict(_))),
            "stale edit must conflict"
        );
        let edited = hub
            .chunk_update(
                &id,
                &op(),
                &chunk.id,
                ChunkPatch {
                    content: Some(format!(
                        "{}\n\nEdited by the KCoder live write test.",
                        chunk.content
                    )),
                    enabled: None,
                    expected_content_hash: chunk.content_hash.clone(),
                    expected_updated_at: Some(chunk.updated_at.clone()),
                },
                None,
            )
            .await
            .unwrap();
        assert!(matches!(edited.value.value, Some(ChunkEdit::Updated(_))));
        let deleted = hub
            .doc_action(&id, &op(), &text.id, DocAction::Delete, Some("Gamma notes"))
            .await
            .unwrap();
        assert_eq!(deleted.value.value.unwrap().status, Status::Deleting);
        let operations = hub.operation_list(&id, false, 50).await.unwrap();
        println!(
            "live: journal has {} operations; states {:?}",
            operations.len(),
            operations.iter().map(|op| op.state).collect::<Vec<_>>()
        );
        assert!(operations.iter().all(|op| !op.state.unresolved()));
    })
    .catch_unwind()
    .await;
    // Always delete the test knowledge base, then wait until it is gone.
    let deleted = hub.kb_delete(&id, &op(), &kb.id, &name).await;
    println!(
        "live: delete requested: {:?}",
        deleted.as_ref().map(|d| d.value.operation.state)
    );
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(180);
    loop {
        match hub.kb_read(&id, &kb.id).await {
            Err(error) if error.code == Code::NotFound => break,
            _ if tokio::time::Instant::now() > deadline => {
                panic!("test knowledge base was not removed")
            }
            _ => tokio::time::sleep(std::time::Duration::from_secs(3)).await,
        }
    }
    println!("live: test knowledge base removed");
    let connection = hub.list().await.unwrap().remove(0);
    hub.logout(&id, Some(connection.revision)).await.unwrap();
    if let Err(panic) = result {
        std::panic::resume_unwind(panic);
    }
}
