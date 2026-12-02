//! Read-only browsing, search, capabilities and citation resolution against the fake server.
mod support;

use kcoder_knowledge_hub::{DocFilter, SearchRequest};
use kcoder_types::knowledge_hub::{
    KnowledgeHubCapabilityReason, KnowledgeHubCitationHandle, KnowledgeHubDocumentStatusKind,
    KnowledgeHubErrorCode as Code, KnowledgeHubQueryRewriteOutcome,
};
use support::*;

async fn signed_in() -> (
    FakeKunlun,
    tempfile::TempDir,
    kcoder_knowledge_hub::KnowledgeHubService,
    String,
) {
    let server = FakeKunlun::start().await;
    let profile = tempfile::tempdir().unwrap();
    let hub = file_service(profile.path());
    let (connection, _) = hub
        .login(login_request(&server.base_url, "alice", ALICE_PASSWORD))
        .await
        .unwrap();
    (server, profile, hub, connection.connection_id)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn browsing_echoes_scope_and_maps_documents() {
    let (server, _profile, hub, id) = signed_in().await;
    let kbs = hub
        .kb_list(&id, Some("backend".into()), None, Some(20))
        .await
        .unwrap();
    assert_eq!(kbs.connection_id, id);
    assert_eq!(kbs.workspace_id.as_deref(), Some("ws-1"));
    assert_eq!(kbs.connection_revision, 1);
    assert_eq!(kbs.value.next_cursor.as_deref(), Some("page-2"));
    assert!(kbs.value.items[0].access.can_read);
    assert_eq!(
        kbs.value.items[0].retrieval.as_ref().unwrap().mode,
        "hybrid"
    );

    let docs = hub
        .doc_list(&id, "kb-1", DocFilter::default(), None, None)
        .await
        .unwrap();
    assert_eq!(
        docs.value.items[0].status,
        KnowledgeHubDocumentStatusKind::Ready
    );
    assert_eq!(
        docs.value.items[1].status,
        KnowledgeHubDocumentStatusKind::Unknown
    );

    let batch = hub
        .doc_status_batch(&id, vec!["doc-1".into(), "doc-gone".into()])
        .await
        .unwrap();
    assert_eq!(batch.value.0.len(), 1);
    assert_eq!(batch.value.1, vec!["doc-gone".to_string()]);

    let preview = hub.doc_preview(&id, "doc-1").await.unwrap();
    assert_eq!(preview.value.content, "# Title");

    let chunks = hub.chunk_list(&id, "doc-1", None, None).await.unwrap();
    assert_eq!(
        chunks.value.items[0].citation_handle,
        format!("kh1:{id}:ws-1:kb-1:doc-1:chunk-1")
    );
    let chunk = hub.chunk_read(&id, "chunk-1").await.unwrap();
    assert_eq!(chunk.value.source_locator.unwrap().kind, "text");

    // Every authenticated request selected the workspace explicitly.
    let requests = server.with(|state| state.requests.clone());
    assert!(
        requests
            .iter()
            .filter(|(_, path, _)| path.contains("knowledge-bases") || path.contains("documents"))
            .all(|(_, _, workspace)| workspace.as_deref() == Some("ws-1"))
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn forbidden_and_missing_resources_map_to_unified_errors() {
    let (_server, _profile, hub, id) = signed_in().await;
    let error = hub.kb_read(&id, "kb-secret").await.unwrap_err();
    assert_eq!(error.code, Code::Forbidden);
    assert!(error.has_reason("clearanceRequired"));
    assert_eq!(error.upstream_code.as_deref(), Some("clearance_required"));

    let error = hub.doc_read(&id, "doc-missing").await.unwrap_err();
    assert_eq!(error.code, Code::NotFound);

    let error = hub
        .search(
            &id,
            SearchRequest {
                kb_ids: vec!["kb-secret".into()],
                query: "plan".into(),
                ..SearchRequest::default()
            },
        )
        .await
        .unwrap_err();
    assert_eq!(error.code, Code::Forbidden);

    // Path-like identifiers never reach the server.
    let error = hub.doc_read(&id, "../admin").await.unwrap_err();
    assert_eq!(error.code, Code::InvalidRequest);
    let error = hub.kb_list("../other", None, None, None).await.unwrap_err();
    assert_eq!(error.code, Code::InvalidRequest);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn search_hits_carry_citation_handles_that_resolve() {
    let (_server, _profile, hub, id) = signed_in().await;
    let result = hub
        .search(
            &id,
            SearchRequest {
                kb_ids: vec!["kb-1".into()],
                query: "proxy".into(),
                top_k: Some(5),
                mode: Some("hybrid".into()),
                ..SearchRequest::default()
            },
        )
        .await
        .unwrap();
    let hit = &result.value.hits[0];
    assert_eq!(hit.snippet.as_ref().unwrap().highlights[0].end, 5);
    assert_eq!(hit.source_locator.as_ref().unwrap().page, Some(4));
    let resolved = hub.citation_resolve(&hit.citation_handle).await.unwrap();
    assert!(resolved.value.available);
    let citation = resolved.value.citation.unwrap();
    assert_eq!(citation.kb_name, "Backend KB");
    assert!(citation.excerpt.starts_with("Proxy"));
    assert!(resolved.value.content.unwrap().starts_with("Proxy"));

    let forbidden = format!("kh1:{id}:ws-1:kb-1:doc-1:chunk-secret");
    let resolved = hub.citation_resolve(&forbidden).await.unwrap();
    assert!(!resolved.value.available);
    assert!(resolved.value.content.is_none());
    assert_eq!(resolved.value.reason, Some(Code::Forbidden));
    let mismatched = format!("kh1:{id}:ws-1:kb-other:doc-1:chunk-1");
    assert!(
        !hub.citation_resolve(&mismatched)
            .await
            .unwrap()
            .value
            .available
    );
    assert!(hub.citation_resolve("kh1:bad").await.is_err());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn compact_reference_resolves_without_a_prior_search_and_rejects_the_wrong_document() {
    let (_server, _profile, hub, id) = signed_in().await;
    let mut full = KnowledgeHubCitationHandle {
        connection_id: id.clone(),
        workspace_id: "ws-1".into(),
        kb_id: "kb-1".into(),
        doc_id: "doc-1".into(),
        chunk_id: "0199a522-eda0-7c77-b762-21f0b4e59863".into(),
    };
    let short = full.preferred_reference();
    let resolved = hub.citation_resolve(&short).await.unwrap();
    assert_eq!(resolved.connection_id, id);
    assert!(resolved.value.available);
    assert_eq!(resolved.value.citation.unwrap().chunk_id, full.chunk_id);
    full.doc_id = "moved-doc".into();
    let mismatch = hub
        .citation_resolve(&full.preferred_reference())
        .await
        .unwrap();
    assert!(!mismatch.value.available);
    assert!(mismatch.value.content.is_none());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn standalone_search_rewrite_keeps_alternatives_and_fallback_hits() {
    let (server, _profile, hub, id) = signed_in().await;
    let request = SearchRequest {
        kb_ids: vec!["kb-1".into()],
        query: "proxy".into(),
        query_rewrite: Some(true),
        ..SearchRequest::default()
    };
    let legacy = hub.search(&id, request.clone()).await.unwrap().value;
    assert_eq!(legacy.hits.len(), 1);
    assert!(legacy.rewritten_query.is_none());
    assert!(legacy.query_rewrites.is_empty());
    assert!(legacy.diagnostics.is_none());
    assert!(server.with(|state| state.search_requests[0].get("queryRewrite").is_none()));

    let alternatives = vec![
        "proxy setup".into(),
        "network settings".into(),
        "configure proxy".into(),
    ];
    server.with(|state| {
        state.query_rewrite_supported = Some(true);
        state.search_rewrite = Some(("ok".into(), alternatives.clone()));
    });
    hub.refresh_server_info(&id, Some(1)).await.unwrap();
    let rewritten = hub.search(&id, request.clone()).await.unwrap().value;
    assert_eq!(rewritten.hits.len(), 1);
    assert_eq!(rewritten.rewritten_query.as_ref(), alternatives.first());
    assert_eq!(rewritten.query_rewrites, alternatives);
    assert_eq!(
        rewritten.diagnostics.unwrap().query_rewrite_outcome,
        Some(KnowledgeHubQueryRewriteOutcome::Ok)
    );
    assert_eq!(
        server.with(|state| state.search_requests[1]["queryRewrite"].clone()),
        true
    );

    let disabled = hub
        .search(
            &id,
            SearchRequest {
                query_rewrite: Some(false),
                ..request.clone()
            },
        )
        .await
        .unwrap()
        .value;
    assert_eq!(disabled.hits.len(), 1);
    assert!(disabled.diagnostics.is_none());
    assert_eq!(
        server.with(|state| state.search_requests[2]["queryRewrite"].clone()),
        false
    );
    for (wire, expected) in [
        (
            "unchanged",
            Some(KnowledgeHubQueryRewriteOutcome::Unchanged),
        ),
        ("no_model", Some(KnowledgeHubQueryRewriteOutcome::NoModel)),
        (
            "model_error",
            Some(KnowledgeHubQueryRewriteOutcome::ModelError),
        ),
        ("future_outcome", None),
    ] {
        server.with(|state| state.search_rewrite = Some((wire.into(), Vec::new())));
        let result = hub.search(&id, request.clone()).await.unwrap().value;
        assert_eq!(result.hits.len(), 1, "{wire}");
        assert!(result.query_rewrites.is_empty(), "{wire}");
        assert_eq!(
            result.diagnostics.unwrap().query_rewrite_outcome,
            expected,
            "{wire}"
        );
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn server_capability_refresh_updates_only_changed_metadata() {
    let (server, profile, hub, id) = signed_in().await;
    let mut events = hub.subscribe();
    let stored = profile.path().join("state/knowledge-hub/connections.json");
    let before = std::fs::metadata(&stored).unwrap();
    server.with(|state| {
        state.query_rewrite_supported = Some(true);
        state.requests.clear();
    });
    let capability = "search.queryRewrite";
    let saved = hub.capabilities(&id, None).await.unwrap();
    assert!(!saved.value.operations[capability].supported);
    assert!(server.with(|state| state.requests.is_empty()));
    assert_eq!(
        std::fs::metadata(&stored).unwrap().modified().unwrap(),
        before.modified().unwrap()
    );

    let (updated, changed) = hub
        .refresh_server_info(&id, Some(saved.connection_revision))
        .await
        .unwrap();
    assert!(changed);
    assert_eq!(updated.revision, saved.connection_revision + 1);
    assert_eq!(updated.active_workspace_id.as_deref(), Some("ws-1"));
    assert!(hub.capabilities(&id, None).await.unwrap().value.operations[capability].supported);
    assert_eq!(events.try_recv().unwrap().connection.unwrap(), updated);

    let written = std::fs::metadata(&stored).unwrap();
    let (unchanged, changed) = hub
        .refresh_server_info(&id, Some(updated.revision))
        .await
        .unwrap();
    assert!(!changed);
    assert_eq!(unchanged, updated);
    let unchanged_file = std::fs::metadata(&stored).unwrap();
    assert_eq!(
        unchanged_file.modified().unwrap(),
        written.modified().unwrap()
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        assert_ne!(written.ino(), before.ino());
        assert_eq!(unchanged_file.ino(), written.ino());
    }
    assert!(events.try_recv().is_err());
    let conflict = hub
        .refresh_server_info(&id, Some(saved.connection_revision))
        .await
        .unwrap_err();
    assert_eq!(conflict.code, Code::Conflict);
    server.with(|state| {
        assert_eq!(state.login_calls, 1);
        assert_eq!(state.refresh_calls, 0);
        assert_eq!(state.logout_calls, 0);
        assert_eq!(state.requests.len(), 2);
        assert!(
            state
                .requests
                .iter()
                .all(|(method, path, _)| method == "GET" && path == "/api/v1/server/info")
        );
    });
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn knowledge_base_detail_preserves_the_servers_qa_rewrite_setting() {
    let (server, _profile, hub, id) = signed_in().await;
    for expected in [None, Some(false), Some(true)] {
        server.with(|state| state.kb_query_rewrite = expected);
        let retrieval = hub
            .kb_read(&id, "kb-1")
            .await
            .unwrap()
            .value
            .retrieval
            .unwrap();
        assert_eq!(retrieval.query_rewrite, expected);
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn capabilities_intersect_server_account_and_kb_access() {
    let (_server, _profile, hub, id) = signed_in().await;
    let capabilities = hub.capabilities(&id, None).await.unwrap().value;
    assert!(capabilities.operations["search"].supported);
    assert!(capabilities.operations["citation.resolve"].supported);
    assert!(capabilities.operations["doc.upload"].supported);
    assert_eq!(capabilities.limits.max_search_top_k, 30);

    let error = hub.capabilities(&id, Some("kb-secret")).await.unwrap_err();
    assert_eq!(error.code, Code::Forbidden);
    let kb = hub.capabilities(&id, Some("kb-1")).await.unwrap().value;
    assert!(kb.kb_access.unwrap().can_read);
    // A viewer may read but not write this knowledge base.
    for operation in ["doc.upload", "doc.manage", "chunk.write", "kb.write"] {
        assert_eq!(
            kb.operations[operation].reason,
            Some(KnowledgeHubCapabilityReason::RoleRequired),
            "{operation}"
        );
    }
    assert!(kb.operations["doc.read"].supported);

    let connection = hub.list().await.unwrap().remove(0);
    hub.logout(&id, Some(connection.revision)).await.unwrap();
    let after = hub.capabilities(&id, None).await.unwrap().value;
    assert_eq!(
        after.operations["kb.read"].reason,
        Some(KnowledgeHubCapabilityReason::SessionExpired)
    );
}
