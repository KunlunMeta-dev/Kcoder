//! The agent tool's channel reaches only read endpoints, in the session-selected workspace.
mod support;

use kcoder_knowledge_hub::AgentReader;
use kcoder_types::knowledge_hub::{KnowledgeHubErrorCode as Code, KnowledgeHubQueryRewriteOutcome};
use std::sync::Arc;
use support::*;

/// Endpoints the agent channel may reach: reads, search and the session's own token refresh.
fn allowed(method: &str, path: &str) -> bool {
    method == "GET" || path == "/api/v1/search" || path == "/api/v1/auth/refresh"
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn agent_search_rewrite_uses_the_selected_connection_and_workspace() {
    let server = FakeKunlun::start().await;
    server.with(|state| {
        state.query_rewrite_supported = Some(true);
        state.search_rewrite = Some((
            "ok".into(),
            vec!["proxy setup".into(), "network settings".into()],
        ));
    });
    let profile = tempfile::tempdir().unwrap();
    let hub = Arc::new(file_service(profile.path()));
    let (connection, _) = hub
        .login(login_request(&server.base_url, "alice", ALICE_PASSWORD))
        .await
        .unwrap();
    let id = connection.connection_id;
    hub.select_workspace(&id, "ws-2", Some(connection.revision))
        .await
        .unwrap();
    let reader = AgentReader::new(hub);
    assert!(reader.connections().await.unwrap()[0].query_rewrite);
    server.with(|state| state.requests.clear());

    let outcome = reader
        .search_with_rewrite(&id, "ws-1", &["kb-1".into()], "proxy", 5, Some(true))
        .await
        .unwrap();
    assert_eq!(outcome.query_rewrites, ["proxy setup", "network settings"]);
    assert_eq!(
        outcome.diagnostics.unwrap().query_rewrite_outcome,
        Some(KnowledgeHubQueryRewriteOutcome::Ok)
    );
    assert_eq!(
        outcome.hits[0].citation_handle,
        format!("kh1:{id}:ws-1:kb-1:doc-1:chunk-1")
    );
    server.with(|state| {
        assert_eq!(
            state.requests,
            [("POST".into(), "/api/v1/search".into(), Some("ws-1".into()))]
        );
        assert_eq!(state.search_requests[0]["queryRewrite"], true);
    });
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn agent_reader_reaches_only_read_endpoints_in_the_selected_workspace() {
    let server = FakeKunlun::start().await;
    let profile = tempfile::tempdir().unwrap();
    let hub = Arc::new(file_service(profile.path()));
    let (connection, _) = hub
        .login(login_request(&server.base_url, "alice", ALICE_PASSWORD))
        .await
        .unwrap();
    let id = connection.connection_id;
    // The user later browses another workspace; the agent keeps the selected one.
    hub.select_workspace(&id, "ws-2", Some(connection.revision))
        .await
        .unwrap();
    server.with(|state| state.requests.clear());
    let reader = AgentReader::new(hub.clone());

    let connections = reader.connections().await.unwrap();
    assert!(connections[0].active);
    assert_eq!(connections[0].workspace_ids, ["ws-1", "ws-2"]);
    let kb = reader.kb_get(&id, "ws-1", "kb-1").await.unwrap();
    assert_eq!(kb.name, "Backend KB");
    let doc = reader.doc_get(&id, "ws-1", "doc-1").await.unwrap();
    assert_eq!(doc.kb_id, "kb-1");
    let page = reader
        .chunk_list(&id, "ws-1", "doc-1", None, 10)
        .await
        .unwrap();
    assert_eq!(
        page.items[0].citation_handle,
        format!("kh1:{id}:ws-1:kb-1:doc-1:chunk-1")
    );
    server.expire_access_tokens();
    let chunk = reader.chunk_get(&id, "ws-1", "chunk-1").await.unwrap();
    assert_eq!(chunk.content, "Proxy configuration lives in settings.");
    let hits = reader
        .search(&id, "ws-1", &["kb-1".into()], "proxy", 5)
        .await
        .unwrap();
    assert_eq!(
        hits[0].citation_handle,
        format!("kh1:{id}:ws-1:kb-1:doc-1:chunk-1")
    );
    let forbidden = reader
        .search(&id, "ws-1", &["kb-secret".into()], "proxy", 5)
        .await
        .unwrap_err();
    assert_eq!(forbidden.code, Code::Forbidden);
    let foreign = reader.kb_get(&id, "ws-9", "kb-1").await.unwrap_err();
    assert_eq!(foreign.code, Code::Forbidden);

    let requests = server.with(|state| state.requests.clone());
    assert!(!requests.is_empty());
    for (method, path, workspace) in &requests {
        assert!(
            allowed(method, path),
            "agent channel reached {method} {path}"
        );
        if path != "/api/v1/auth/refresh" {
            assert_eq!(workspace.as_deref(), Some("ws-1"), "{method} {path}");
        }
    }
    assert!(
        requests
            .iter()
            .any(|(_, path, _)| path == "/api/v1/auth/refresh"),
        "an expired token is refreshed through the shared session manager"
    );
    // Session management stays untouched: the connection is still signed in.
    assert_eq!(server.with(|state| state.logout_calls), 0);
    assert_eq!(server.active_sessions(), 1);
}
