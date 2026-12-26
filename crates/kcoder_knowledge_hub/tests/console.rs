//! The console must respect request scope even for a successful response or a lost receipt.
mod support;
use kcoder_knowledge_hub::{ChatOwner, SearchRequest};
use kcoder_types::knowledge_hub::{
    KnowledgeHubConnection, KnowledgeHubConsoleAction as Action,
    KnowledgeHubConsoleParams as Params, KnowledgeHubErrorCode as Code,
};
use serde_json::{Value, json};
use support::*;

fn request(c: &KnowledgeHubConnection, action: Action, input: Value) -> Params {
    Params {
        connection_id: c.connection_id.clone(),
        workspace_id: c.active_workspace_id.clone(),
        expected_revision: c.revision,
        operation_id: (!action.is_read()).then(|| uuid::Uuid::new_v4().to_string()),
        action,
        input: serde_json::from_value(input).unwrap(),
    }
}

#[tokio::test]
async fn profile_writes_refresh_connection_and_exclude_stale_requests() {
    let server = FakeKunlun::start().await;
    let dir = tempfile::tempdir().unwrap();
    let hub = file_service(dir.path());
    let (connection, _) = hub
        .login(login_request(&server.base_url, "alice", ALICE_PASSWORD))
        .await
        .unwrap();
    let owner = ChatOwner::new();
    let mut observed = hub.subscribe();
    let saved = hub
        .console(
            &owner,
            request(
                &connection,
                Action::UpdateAccount,
                json!({"body":{"displayName":"Updated"}}),
            ),
            true,
        )
        .await
        .unwrap();
    assert_eq!(saved.connection_revision, connection.revision);
    assert_eq!(saved.data["displayName"], "Updated");
    assert_eq!(saved.data["nested"], json!({}));
    let current = hub.list().await.unwrap().pop().unwrap();
    assert_eq!(current.revision, connection.revision + 1);
    assert_eq!(current.principal.display_name, "Updated");
    assert_eq!(
        observed.try_recv().unwrap().connection.unwrap().revision,
        current.revision
    );
    let stale = hub
        .console(
            &owner,
            request(&connection, Action::Account, json!({})),
            false,
        )
        .await
        .unwrap_err();
    assert_eq!(stale.code, Code::Conflict);
    let denied = hub
        .console(
            &owner,
            request(&current, Action::KbPolicy, json!({"kbId":"kb-1"})),
            false,
        )
        .await
        .unwrap_err();
    assert_eq!(denied.code, Code::Forbidden);
}

#[tokio::test]
async fn model_changes_accept_the_same_type_but_do_not_replay_or_leak_credentials() {
    let server = FakeKunlun::start().await;
    let dir = tempfile::tempdir().unwrap();
    let hub = file_service(dir.path());
    let (connection, _) = hub
        .login(login_request(&server.base_url, "alice", ALICE_PASSWORD))
        .await
        .unwrap();
    let owner = ChatOwner::new();
    let params = || {
        request(
            &connection,
            Action::UpdateModel,
            json!({"modelId":"model-1","body":{"type":"chat","apiKey":"synthetic-secret"}}),
        )
    };
    let first = params();
    let op = first.operation_id.clone();
    assert!(!format!("{first:?}").contains("synthetic-secret"));
    let result = hub.console(&owner, first, true).await.unwrap();
    assert_eq!(result.data, json!({"id":"model-1","type":"chat"}));
    let mut duplicate = params();
    duplicate.operation_id = op;
    let error = hub.console(&owner, duplicate, true).await.unwrap_err();
    assert!(error.has_reason("operationIdReused"));
    assert_eq!(
        hub.console(&owner, params(), false).await.unwrap_err().code,
        Code::InvalidRequest
    );
    for input in [
        json!({"modelId":"../secret"}),
        json!({"modelId":"model-1","body":{"headers":{}}}),
        json!({"modelId":"model-1","body":{"name":"a"},"url":"file:///x"}),
    ] {
        let result = hub
            .console(
                &owner,
                request(&connection, Action::UpdateModel, input),
                true,
            )
            .await;
        assert_eq!(result.unwrap_err().code, Code::InvalidRequest);
    }
    assert_eq!(
        server.with(|s| s
            .requests
            .iter()
            .filter(|(method, _, _)| method == "PATCH")
            .count()),
        1
    );
    let journal =
        std::fs::read_to_string(dir.path().join("state/knowledge-hub/operations.jsonl")).unwrap();
    assert!(!journal.contains("synthetic-secret"));
}

#[tokio::test]
async fn old_booleans_and_new_search_diagnostics_both_keep_the_hits() {
    let server = FakeKunlun::start().await;
    let dir = tempfile::tempdir().unwrap();
    let hub = file_service(dir.path());
    let (connection, _) = hub
        .login(login_request(&server.base_url, "alice", ALICE_PASSWORD))
        .await
        .unwrap();
    for (keyword, vector) in [
        (json!(true), json!(false)),
        (json!("unsupported"), json!("")),
    ] {
        server.with(|s|s.search_diagnostics=Some(json!({"keywordSkipped":keyword,"vectorSkipped":vector,"rerankError":"private upstream text","rerankOutcome":"no_model"})));
        let result = hub
            .search(
                &connection.connection_id,
                SearchRequest {
                    kb_ids: vec!["kb-1".into()],
                    query: "proxy".into(),
                    ..Default::default()
                },
            )
            .await
            .unwrap()
            .value;
        assert_eq!(result.hits.len(), 1);
        let d = result.diagnostics.unwrap();
        assert_eq!(d.keyword_skipped, Some(true));
        assert_eq!(d.vector_skipped, Some(false));
        assert_eq!(d.rerank_error.as_deref(), Some("no_model"));
    }
}
