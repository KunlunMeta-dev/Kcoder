//! Sign-in, token rotation, refresh serialization and account pinning against the fake server.
mod support;

use kcoder_config::CredentialStoreMode;
use kcoder_knowledge_hub::{ConnectionStore, TokenVault};
use kcoder_types::knowledge_hub::{
    KnowledgeHubConnectionState, KnowledgeHubErrorCode as Code, KnowledgeHubTokenStorage,
};
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::Duration;
use support::*;

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn login_errors_fall_into_distinct_classes() {
    let server = FakeKunlun::start().await;
    let profile = tempfile::tempdir().unwrap();
    let hub = file_service(profile.path());

    // Unreachable: nothing listens on this loopback port.
    let closed = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let closed_url = format!("http://{}", closed.local_addr().unwrap());
    drop(closed);
    let error = hub
        .login(login_request(&closed_url, "alice", ALICE_PASSWORD))
        .await
        .unwrap_err();
    assert_eq!(error.code, Code::Unreachable);

    // Wrong password.
    let error = hub
        .login(login_request(&server.base_url, "alice", "wrong-password"))
        .await
        .unwrap_err();
    assert_eq!(error.code, Code::InvalidCredentials);
    assert_eq!(error.upstream_code.as_deref(), Some("invalid_credentials"));

    // Account locked: rate limited with Retry-After.
    server.with(|state| state.login_failure = Some((429, "account_locked".into())));
    let error = hub
        .login(login_request(&server.base_url, "alice", ALICE_PASSWORD))
        .await
        .unwrap_err();
    assert_eq!(error.code, Code::RateLimited);
    assert!(error.has_reason("accountLocked"));
    assert_eq!(error.retry_after_secs, Some(900));

    // Server failure.
    server.with(|state| state.login_failure = Some((500, "internal".into())));
    let error = hub
        .login(login_request(&server.base_url, "alice", ALICE_PASSWORD))
        .await
        .unwrap_err();
    assert_eq!(error.code, Code::ServerError);
    assert!(error.retryable);

    // Not a Kunlun KB server: refused before any credential is sent.
    server.with(|state| {
        state.login_failure = None;
        state.product = "weknora".into();
        state.login_calls = 0;
    });
    let error = hub
        .login(login_request(&server.base_url, "alice", ALICE_PASSWORD))
        .await
        .unwrap_err();
    assert_eq!(error.code, Code::Unsupported);
    assert!(error.has_reason("unsupportedServer"));
    assert_eq!(server.with(|state| state.login_calls), 0);

    // Public plaintext HTTP: refused before any connection.
    let error = hub
        .login(login_request("http://8.8.8.8:1", "alice", ALICE_PASSWORD))
        .await
        .unwrap_err();
    assert_eq!(error.code, Code::Unsupported);
    assert!(error.has_reason("httpsRequired"));

    assert!(hub.list().await.unwrap().is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn login_creates_a_pinned_connection_with_file_tokens() {
    let server = FakeKunlun::start().await;
    let profile = tempfile::tempdir().unwrap();
    let hub = file_service(profile.path());
    let (connection, created) = hub
        .login(login_request(&server.base_url, "alice", ALICE_PASSWORD))
        .await
        .unwrap();
    assert!(created);
    assert_eq!(connection.principal.user_id, "u-alice");
    assert_eq!(connection.active_workspace_id.as_deref(), Some("ws-1"));
    assert_eq!(connection.state, KnowledgeHubConnectionState::Active);
    assert_eq!(connection.token_storage, KnowledgeHubTokenStorage::File);
    assert!(
        !connection.insecure_transport,
        "loopback HTTP carries no warning"
    );
    assert_eq!(connection.revision, 1);

    // The connection record holds only a token reference.
    let document =
        std::fs::read_to_string(profile.path().join("state/knowledge-hub/connections.json"))
            .unwrap();
    assert!(document.contains("\"tokenRef\": \"khtok-"));
    assert!(!document.contains("acc-") && !document.contains("kr1."));

    // Signing in again with the same account reuses the connection.
    let (again, created) = hub
        .login(login_request(&server.base_url, "alice", ALICE_PASSWORD))
        .await
        .unwrap();
    assert!(!created);
    assert_eq!(again.connection_id, connection.connection_id);
    assert_eq!(again.revision, 2);
    assert_eq!(hub.list().await.unwrap().len(), 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn relogin_with_a_different_account_is_refused() {
    let server = FakeKunlun::start().await;
    let profile = tempfile::tempdir().unwrap();
    let hub = file_service(profile.path());
    let (alice, _) = hub
        .login(login_request(&server.base_url, "alice", ALICE_PASSWORD))
        .await
        .unwrap();
    let mut request = login_request(&server.base_url, "bob", BOB_PASSWORD);
    request.connection_id = Some(alice.connection_id.clone());
    let error = hub.login(request).await.unwrap_err();
    assert_eq!(error.code, Code::Conflict);
    assert!(error.has_reason("differentAccount"));
    let connections = hub.list().await.unwrap();
    assert_eq!(connections.len(), 1);
    assert_eq!(connections[0].principal.user_id, "u-alice");
    assert_eq!(connections[0].revision, alice.revision);
    // Bob's just-issued session was revoked instead of being left behind.
    assert_eq!(server.with(|state| state.logout_calls), 1);
    // A different account without connectionId becomes a separate connection.
    let (bob, created) = hub
        .login(login_request(&server.base_url, "bob", BOB_PASSWORD))
        .await
        .unwrap();
    assert!(created);
    assert_ne!(bob.connection_id, alice.connection_id);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn expired_access_is_refreshed_once_and_the_rotated_pair_persisted() {
    let server = FakeKunlun::start().await;
    let profile = tempfile::tempdir().unwrap();
    let hub = file_service(profile.path());
    let (connection, _) = hub
        .login(login_request(&server.base_url, "alice", ALICE_PASSWORD))
        .await
        .unwrap();
    let store = ConnectionStore::new(profile.path().join("state/knowledge-hub"));
    let record = store.get(&connection.connection_id).unwrap();
    let vault = TokenVault::new(
        profile.path().join("state/knowledge-hub/tokens"),
        CredentialStoreMode::File,
        Arc::new(MemoryKeyring::default()),
    );
    let before = vault
        .load(&record.token_ref, record.token_storage)
        .unwrap()
        .unwrap();

    server.expire_access_tokens();
    let page = hub
        .kb_list(&connection.connection_id, None, None, Some(10))
        .await
        .unwrap();
    assert_eq!(page.value.items.len(), 2);
    assert_eq!(server.with(|state| state.refresh_calls), 1);
    let after = vault
        .load(&record.token_ref, record.token_storage)
        .unwrap()
        .unwrap();
    assert_ne!(after.refresh_token, before.refresh_token);
    assert_ne!(after.access_token, before.access_token);
    // A refresh does not change the connection revision.
    assert_eq!(page.connection_revision, connection.revision);

    // The next call uses the persisted pair without another refresh.
    hub.kb_list(&connection.connection_id, None, None, None)
        .await
        .unwrap();
    assert_eq!(server.with(|state| state.refresh_calls), 1);
    assert_eq!(server.with(|state| state.revoked_sessions), 0);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 8)]
async fn concurrent_requests_share_a_single_refresh() {
    let server = FakeKunlun::start().await;
    server.with(|state| state.refresh_delay = Duration::from_millis(300));
    let profile = tempfile::tempdir().unwrap();
    let hub = Arc::new(file_service(profile.path()));
    let (connection, _) = hub
        .login(login_request(&server.base_url, "alice", ALICE_PASSWORD))
        .await
        .unwrap();
    server.expire_access_tokens();
    let mut tasks = Vec::new();
    for _ in 0..8 {
        let hub = hub.clone();
        let id = connection.connection_id.clone();
        tasks.push(tokio::spawn(async move {
            hub.kb_list(&id, None, None, None).await
        }));
    }
    for task in tasks {
        task.await.unwrap().unwrap();
    }
    assert_eq!(server.with(|state| state.refresh_calls), 1);
    assert_eq!(server.with(|state| state.revoked_sessions), 0);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 8)]
async fn separate_service_instances_serialize_refresh_through_the_lock_file() {
    let server = FakeKunlun::start().await;
    server.with(|state| state.refresh_delay = Duration::from_millis(300));
    let profile = tempfile::tempdir().unwrap();
    // Two instances model two app-server processes on the same profile.
    let first = Arc::new(file_service(profile.path()));
    let second = Arc::new(file_service(profile.path()));
    let (connection, _) = first
        .login(login_request(&server.base_url, "alice", ALICE_PASSWORD))
        .await
        .unwrap();
    server.expire_access_tokens();
    let id = connection.connection_id.clone();
    let (a, b) = tokio::join!(
        first.kb_list(&id, None, None, None),
        second.kb_list(&id, None, None, None)
    );
    a.unwrap();
    b.unwrap();
    assert_eq!(server.with(|state| state.refresh_calls), 1);
    assert_eq!(server.with(|state| state.revoked_sessions), 0);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn refresh_followed_by_a_local_write_failure_requires_relogin() {
    let server = FakeKunlun::start().await;
    let profile = tempfile::tempdir().unwrap();
    let keyring = Arc::new(MemoryKeyring::default());
    let hub = service(
        profile.path(),
        CredentialStoreMode::Keyring,
        keyring.clone(),
    );
    let (connection, _) = hub
        .login(login_request(&server.base_url, "alice", ALICE_PASSWORD))
        .await
        .unwrap();
    assert_eq!(connection.token_storage, KnowledgeHubTokenStorage::Keyring);
    assert_eq!(keyring.entries().len(), 1);
    assert!(
        keyring
            .entries()
            .keys()
            .all(|account| account.starts_with("knowledge_hub/khtok-"))
    );

    keyring.fail_set.store(true, Ordering::SeqCst);
    server.expire_access_tokens();
    let error = hub
        .kb_list(&connection.connection_id, None, None, None)
        .await
        .unwrap_err();
    assert_eq!(error.code, Code::SessionExpired);
    assert!(error.has_reason("tokenPersistFailed"));
    assert_eq!(server.with(|state| state.refresh_calls), 1);
    let connections = hub.list().await.unwrap();
    assert_eq!(
        connections[0].state,
        KnowledgeHubConnectionState::ReloginRequired
    );
    assert!(connections[0].revision > connection.revision);

    // The retired refresh token is never presented again.
    let error = hub
        .kb_list(&connection.connection_id, None, None, None)
        .await
        .unwrap_err();
    assert!(error.has_reason("reloginRequired"));
    assert_eq!(server.with(|state| state.refresh_calls), 1);
    assert_eq!(server.with(|state| state.revoked_sessions), 0);

    // Signing in again restores the same connection.
    keyring.fail_set.store(false, Ordering::SeqCst);
    let mut request = login_request(&server.base_url, "alice", ALICE_PASSWORD);
    request.connection_id = Some(connection.connection_id.clone());
    let (restored, created) = hub.login(request).await.unwrap();
    assert!(!created);
    assert_eq!(restored.state, KnowledgeHubConnectionState::Active);
    hub.kb_list(&connection.connection_id, None, None, None)
        .await
        .unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn rejected_refresh_moves_the_connection_to_relogin() {
    let server = FakeKunlun::start().await;
    let profile = tempfile::tempdir().unwrap();
    let hub = file_service(profile.path());
    let (connection, _) = hub
        .login(login_request(&server.base_url, "alice", ALICE_PASSWORD))
        .await
        .unwrap();
    // Revoke every server session (e.g. password reset by an admin).
    server.with(|state| state.login_failure = None);
    server.expire_access_tokens();
    let store = ConnectionStore::new(profile.path().join("state/knowledge-hub"));
    let record = store.get(&connection.connection_id).unwrap();
    let vault = TokenVault::new(
        profile.path().join("state/knowledge-hub/tokens"),
        CredentialStoreMode::File,
        Arc::new(MemoryKeyring::default()),
    );
    let mut tokens = vault
        .load(&record.token_ref, record.token_storage)
        .unwrap()
        .unwrap();
    tokens.refresh_token = zeroize::Zeroizing::new("kr1.unknown".into());
    vault
        .store(&record.token_ref, record.token_storage, &tokens)
        .unwrap();

    let error = hub
        .kb_list(&connection.connection_id, None, None, None)
        .await
        .unwrap_err();
    assert_eq!(error.code, Code::SessionExpired);
    let connections = hub.list().await.unwrap();
    assert_eq!(
        connections[0].state,
        KnowledgeHubConnectionState::ReloginRequired
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn logout_and_remove_revoke_the_server_session_and_delete_tokens() {
    let server = FakeKunlun::start().await;
    let profile = tempfile::tempdir().unwrap();
    let hub = file_service(profile.path());
    let mut events = hub.subscribe();
    let (connection, _) = hub
        .login(login_request(&server.base_url, "alice", ALICE_PASSWORD))
        .await
        .unwrap();
    assert_eq!(
        events.try_recv().unwrap().change,
        kcoder_knowledge_hub::ConnectionChange::Created
    );
    let stale = hub
        .logout(&connection.connection_id, Some(connection.revision + 5))
        .await
        .unwrap_err();
    assert!(stale.has_reason("revisionMismatch"));

    let (signed_out, confirmed) = hub
        .logout(&connection.connection_id, Some(connection.revision))
        .await
        .unwrap();
    assert!(confirmed);
    assert_eq!(signed_out.state, KnowledgeHubConnectionState::SignedOut);
    assert_eq!(server.active_sessions(), 0);
    let tokens_dir = profile.path().join("state/knowledge-hub/tokens");
    assert!(std::fs::read_dir(&tokens_dir).unwrap().all(|entry| {
        !entry
            .unwrap()
            .file_name()
            .to_string_lossy()
            .ends_with(".json")
    }));
    let error = hub
        .kb_list(&connection.connection_id, None, None, None)
        .await
        .unwrap_err();
    assert!(error.has_reason("signedOut"));

    let confirmed = hub
        .remove(&connection.connection_id, signed_out.revision)
        .await
        .unwrap();
    assert!(!confirmed, "no server session remained to revoke");
    assert!(hub.list().await.unwrap().is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn rename_and_workspace_selection_bump_the_revision() {
    let server = FakeKunlun::start().await;
    let profile = tempfile::tempdir().unwrap();
    let hub = file_service(profile.path());
    let (connection, _) = hub
        .login(login_request(&server.base_url, "alice", ALICE_PASSWORD))
        .await
        .unwrap();
    let renamed = hub
        .rename(&connection.connection_id, "Team KB", connection.revision)
        .await
        .unwrap();
    assert_eq!(renamed.display_name, "Team KB");
    assert_eq!(renamed.revision, connection.revision + 1);
    let selected = hub
        .select_workspace(&connection.connection_id, "ws-2", Some(renamed.revision))
        .await
        .unwrap();
    assert_eq!(selected.active_workspace_id.as_deref(), Some("ws-2"));
    let error = hub
        .select_workspace(&connection.connection_id, "ws-missing", None)
        .await
        .unwrap_err();
    assert_eq!(error.code, Code::NotFound);
    // Requests now carry the selected workspace explicitly.
    let page = hub
        .kb_list(&connection.connection_id, None, None, None)
        .await
        .unwrap();
    assert_eq!(page.workspace_id.as_deref(), Some("ws-2"));
    let last = server.with(|state| state.requests.last().cloned().unwrap());
    assert_eq!(last.2.as_deref(), Some("ws-2"));
}
