//! Authenticated calls with single-flight, cross-process serialized token refresh.
//!
//! Kunlun KB rotates refresh tokens and revokes the whole session when an already-rotated
//! refresh token is presented, so at most one refresh per session may be in flight anywhere:
//! - in-process: one owned gate per connection; the refresh runs in a detached task that holds
//!   the gate, so a cancelled request cannot release it while the server is rotating;
//! - cross-process: an exclusive lock file next to the credential entry; after acquiring it the
//!   stored pair is re-read and reused when another process already rotated it;
//! - the new pair is persisted before it is used. If persisting fails the connection moves to
//!   `reloginRequired` instead of retrying with a refresh token the server already retired.
//!
//! A request rejected with 401 is refreshed once and retried once (the server authenticates
//! before any handler runs, so the rejected attempt had no side effect).
use crate::adapter::{KnowledgeSourceAdapter, RequestScope, TokenPair};
use crate::error::{SourceResult, session_expired, source_error};
use crate::kunlun::KunlunKbAdapter;
use crate::service::{ConnectionChange, ConnectionEvent};
use crate::store::{ConnectionRecord, ConnectionStore};
use crate::transport::ServerAddress;
use crate::vault::TokenVault;
use kcoder_types::knowledge_hub::{
    KnowledgeHubAdapterKind, KnowledgeHubConnectionState, KnowledgeHubErrorCode as Code,
};
use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::{Semaphore, broadcast};
use zeroize::Zeroizing;

/// Refresh the access token this long before its local expiry estimate.
const EXPIRY_SKEW_MS: i64 = 30_000;
/// Longer than one refresh request so a peer process can finish its rotation.
const REFRESH_LOCK_WAIT: Duration = Duration::from_secs(45);
/// Concurrent ordinary requests per connection.
const REQUESTS_PER_CONNECTION: usize = 4;
/// Concurrent document uploads per connection, counted apart from ordinary requests so a
/// long upload never starves browsing.
pub const UPLOADS_PER_CONNECTION: usize = 2;

pub(crate) type OpFuture<T> = Pin<Box<dyn Future<Output = SourceResult<T>> + Send>>;

/// Credentials and workspace for one attempt of an authenticated operation.
pub(crate) struct Authorized {
    pub adapter: Arc<dyn KnowledgeSourceAdapter>,
    pub access_token: Arc<Zeroizing<String>>,
    pub workspace_id: Option<String>,
    query_rewrite: bool,
    pub workspace_readable: bool,
    pub retry_turn: bool,
    pub revision: u64,
}

impl Authorized {
    pub fn scope(&self) -> RequestScope<'_> {
        RequestScope {
            access_token: self.access_token.as_str(),
            workspace_id: self.workspace_id.as_deref(),
        }
    }

    pub async fn search(
        &self,
        request: &crate::adapter::SearchRequest,
    ) -> SourceResult<crate::adapter::SearchOutcome> {
        let legacy_request;
        let request = if !self.query_rewrite && request.query_rewrite.is_some() {
            legacy_request = crate::adapter::SearchRequest {
                query_rewrite: None,
                ..request.clone()
            };
            &legacy_request
        } else {
            request
        };
        self.adapter.search(self.scope(), request).await
    }
}

struct ConnectionRuntime {
    base_url: String,
    insecure_transport: bool,
    adapter: Arc<dyn KnowledgeSourceAdapter>,
    refresh_gate: Arc<tokio::sync::Mutex<()>>,
    permits: Arc<Semaphore>,
    upload_slots: Arc<Semaphore>,
}

pub(crate) async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> SourceResult<T> + Send + 'static,
) -> SourceResult<T> {
    tokio::task::spawn_blocking(work)
        .await
        .map_err(|_| source_error(Code::ServerError, "a local knowledge hub task failed"))?
}

pub(crate) fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

pub(crate) fn build_adapter(
    kind: KnowledgeHubAdapterKind,
    address: ServerAddress,
) -> SourceResult<Arc<dyn KnowledgeSourceAdapter>> {
    match kind {
        KnowledgeHubAdapterKind::KunlunKb => Ok(Arc::new(KunlunKbAdapter::new(address)?)),
    }
}

pub(crate) struct SessionManager {
    pub store: ConnectionStore,
    pub vault: TokenVault,
    pub events: broadcast::Sender<ConnectionEvent>,
    runtimes: Mutex<HashMap<String, Arc<ConnectionRuntime>>>,
}

impl SessionManager {
    pub fn new(store: ConnectionStore, vault: TokenVault) -> Self {
        Self {
            store,
            vault,
            events: broadcast::channel(64).0,
            runtimes: Mutex::new(HashMap::new()),
        }
    }

    pub fn emit(&self, change: ConnectionChange, record: Option<&ConnectionRecord>, id: &str) {
        let _ = self.events.send(ConnectionEvent {
            connection_id: id.to_owned(),
            change,
            connection: record.map(ConnectionRecord::summary),
        });
    }

    pub fn forget(&self, connection_id: &str) {
        if let Ok(mut runtimes) = self.runtimes.lock() {
            runtimes.remove(connection_id);
        }
    }

    fn runtime(&self, record: &ConnectionRecord) -> SourceResult<Arc<ConnectionRuntime>> {
        let mut runtimes = self
            .runtimes
            .lock()
            .map_err(|_| source_error(Code::ServerError, "knowledge hub state is unavailable"))?;
        if let Some(runtime) = runtimes.get(&record.connection_id)
            && runtime.base_url == record.base_url
            && runtime.insecure_transport == record.insecure_transport
        {
            return Ok(runtime.clone());
        }
        let address = ServerAddress::from_record(&record.base_url, record.insecure_transport)?;
        let runtime = Arc::new(ConnectionRuntime {
            base_url: record.base_url.clone(),
            insecure_transport: record.insecure_transport,
            adapter: build_adapter(record.adapter, address)?,
            refresh_gate: Arc::new(tokio::sync::Mutex::new(())),
            permits: Arc::new(Semaphore::new(REQUESTS_PER_CONNECTION)),
            upload_slots: Arc::new(Semaphore::new(UPLOADS_PER_CONNECTION)),
        });
        runtimes.insert(record.connection_id.clone(), runtime.clone());
        Ok(runtime)
    }

    pub async fn record(&self, connection_id: &str) -> SourceResult<ConnectionRecord> {
        let store = self.store.clone();
        let id = connection_id.to_owned();
        blocking(move || store.get(&id)).await
    }

    /// Read public deployment metadata through the connection's existing transport policy.
    pub async fn identify_server(
        &self,
        record: &ConnectionRecord,
    ) -> SourceResult<crate::ServerInfo> {
        ensure_active(record)?;
        let runtime = self.runtime(record)?;
        let _permit = runtime
            .permits
            .acquire()
            .await
            .map_err(|_| source_error(Code::ServerError, "knowledge hub is shutting down"))?;
        runtime.adapter.server_info().await
    }

    /// Run `op` with a valid access token, refreshing once on expiry or a 401.
    /// `workspace_override` replaces the connection's active workspace for this call.
    pub async fn call<T, F>(
        &self,
        connection_id: &str,
        workspace_override: Option<String>,
        op: F,
    ) -> SourceResult<(ConnectionRecord, T)>
    where
        F: Fn(Authorized) -> OpFuture<T>,
    {
        self.call_with(connection_id, workspace_override, true, op)
            .await
    }

    /// Claim one of the connection's upload slots without waiting. A busy connection fails
    /// with `rateLimited` (`uploadSlotsBusy`) before anything is journaled or sent.
    pub fn upload_slot(
        &self,
        record: &ConnectionRecord,
    ) -> SourceResult<tokio::sync::OwnedSemaphorePermit> {
        self.runtime(record)?
            .upload_slots
            .clone()
            .try_acquire_owned()
            .map_err(|_| {
                source_error(
                    Code::RateLimited,
                    "two uploads are already running on this connection; try again when one finishes",
                )
                .with_reason("uploadSlotsBusy")
            })
    }

    /// Like [`Self::call`]; `metered=false` skips the ordinary request permit for a caller
    /// that already holds an upload slot.
    pub async fn call_with<T, F>(
        &self,
        connection_id: &str,
        workspace_override: Option<String>,
        metered: bool,
        op: F,
    ) -> SourceResult<(ConnectionRecord, T)>
    where
        F: Fn(Authorized) -> OpFuture<T>,
    {
        let record = self.record(connection_id).await?;
        ensure_active(&record)?;
        let runtime = self.runtime(&record)?;
        let _permit =
            if metered {
                Some(runtime.permits.clone().acquire_owned().await.map_err(|_| {
                    source_error(Code::ServerError, "knowledge hub is shutting down")
                })?)
            } else {
                None
            };
        let workspace_id = workspace_override.or_else(|| record.active_workspace_id.clone());
        let mut tokens = match self.load_tokens(&record).await? {
            Some(tokens) => tokens,
            None => return Err(self.require_relogin(&record, "tokensMissing").await),
        };
        if tokens.access_expires_at_ms <= now_ms() + EXPIRY_SKEW_MS {
            tokens = self.refresh(&record, &runtime, &tokens).await?;
        }
        let attempt = |tokens: &TokenPair| Authorized {
            adapter: runtime.adapter.clone(),
            access_token: Arc::new(tokens.access_token.clone()),
            workspace_id: workspace_id.clone(),
            revision: record.revision,
            query_rewrite: record.server.supports_query_rewrite(),
            workspace_readable: record.server.capabilities.get("kb.workspaceReadable")
                == Some(&true),
            retry_turn: record.server.capabilities.get("chat.retryTurn") == Some(&true),
        };
        match op(attempt(&tokens)).await {
            Err(error) if error.code == Code::SessionExpired => {}
            other => return other.map(|value| (record, value)),
        }
        let tokens = self.refresh(&record, &runtime, &tokens).await?;
        match op(attempt(&tokens)).await {
            Err(error) if error.code == Code::SessionExpired => {
                Err(self.require_relogin(&record, "tokenRejected").await)
            }
            other => other.map(|value| (record, value)),
        }
    }

    async fn load_tokens(&self, record: &ConnectionRecord) -> SourceResult<Option<TokenPair>> {
        let vault = self.vault.clone();
        let token_ref = record.token_ref.clone();
        let storage = record.token_storage;
        blocking(move || vault.load(&token_ref, storage)).await
    }

    /// Mark the connection `reloginRequired` and return the error to report.
    pub async fn require_relogin(
        &self,
        record: &ConnectionRecord,
        reason: &str,
    ) -> crate::SourceError {
        mark_relogin(
            &self.store,
            &self.events,
            &record.connection_id,
            &record.token_ref,
        )
        .await;
        session_expired(reason)
    }

    /// Single-flight refresh. Returns the pair that replaces `stale`, which may have been
    /// produced by another task or process.
    async fn refresh(
        &self,
        record: &ConnectionRecord,
        runtime: &ConnectionRuntime,
        stale: &TokenPair,
    ) -> SourceResult<TokenPair> {
        let gate = runtime.refresh_gate.clone();
        let adapter = runtime.adapter.clone();
        let vault = self.vault.clone();
        let store = self.store.clone();
        let events = self.events.clone();
        let record = record.clone();
        let stale_refresh = stale.refresh_token.clone();
        // Detached so cancellation of the caller cannot interrupt a rotation in progress.
        let task = tokio::spawn(async move {
            let _gate = gate.lock_owned().await;
            let load = {
                let vault = vault.clone();
                let token_ref = record.token_ref.clone();
                let storage = record.token_storage;
                move || {
                    let vault = vault.clone();
                    let token_ref = token_ref.clone();
                    async move { blocking(move || vault.load(&token_ref, storage)).await }
                }
            };
            let relogin = |reason: &'static str| {
                let store = store.clone();
                let events = events.clone();
                let id = record.connection_id.clone();
                let token_ref = record.token_ref.clone();
                async move {
                    mark_relogin(&store, &events, &id, &token_ref).await;
                    session_expired(reason)
                }
            };
            match load().await? {
                Some(current) if current.refresh_token != stale_refresh => return Ok(current),
                Some(_) => {}
                None => return Err(relogin("tokensMissing").await),
            }
            let lock = {
                let vault = vault.clone();
                let token_ref = record.token_ref.clone();
                blocking(move || vault.lock(&token_ref, REFRESH_LOCK_WAIT)).await?
            };
            let Some(_lock) = lock else {
                return Err(source_error(
                    Code::ServerError,
                    "another process is refreshing this session; try again",
                )
                .with_reason("refreshBusy"));
            };
            match load().await? {
                Some(current) if current.refresh_token != stale_refresh => return Ok(current),
                Some(_) => {}
                None => return Err(relogin("tokensMissing").await),
            }
            let outcome = match adapter.refresh(&stale_refresh).await {
                Ok(outcome) => outcome,
                Err(error)
                    if matches!(error.code, Code::SessionExpired | Code::InvalidCredentials) =>
                {
                    let reason = if error.has_reason("tokenRevoked") {
                        "tokenRevoked"
                    } else {
                        "refreshRejected"
                    };
                    return Err(relogin(reason).await);
                }
                Err(error) => return Err(error),
            };
            if outcome.principal.user_id != record.principal.user_id {
                return Err(relogin("accountChanged").await);
            }
            let persisted = {
                let vault = vault.clone();
                let token_ref = record.token_ref.clone();
                let storage = record.token_storage;
                let tokens = outcome.tokens.clone();
                blocking(move || vault.store(&token_ref, storage, &tokens)).await
            };
            if persisted.is_err() {
                // The server already retired the old refresh token; never present it again.
                return Err(relogin("tokenPersistFailed").await);
            }
            refresh_membership(&store, &events, &record, &outcome).await;
            Ok(outcome.tokens)
        });
        task.await
            .map_err(|_| source_error(Code::ServerError, "token refresh was interrupted"))?
    }
}

fn ensure_active(record: &ConnectionRecord) -> SourceResult<()> {
    match record.state {
        KnowledgeHubConnectionState::Active => Ok(()),
        KnowledgeHubConnectionState::ReloginRequired => Err(session_expired("reloginRequired")),
        KnowledgeHubConnectionState::SignedOut => Err(session_expired("signedOut")),
        KnowledgeHubConnectionState::Incompatible => Err(source_error(
            Code::Unsupported,
            "the knowledge server is no longer compatible with this KCoder version",
        )
        .with_reason("serverVersion")),
    }
}

/// Move the connection to `reloginRequired` unless a newer sign-in replaced its tokens.
async fn mark_relogin(
    store: &ConnectionStore,
    events: &broadcast::Sender<ConnectionEvent>,
    connection_id: &str,
    token_ref: &str,
) {
    let store = store.clone();
    let id = connection_id.to_owned();
    let token_ref = token_ref.to_owned();
    let updated = blocking(move || {
        store.update_record(&id, None, |record| {
            if record.token_ref == token_ref && record.state == KnowledgeHubConnectionState::Active
            {
                record.state = KnowledgeHubConnectionState::ReloginRequired;
            }
            Ok(())
        })
    })
    .await;
    match updated {
        Ok(record) => {
            let _ = events.send(ConnectionEvent {
                connection_id: record.connection_id.clone(),
                change: ConnectionChange::Updated,
                connection: Some(record.summary()),
            });
        }
        Err(error) => {
            tracing::warn!(code = ?error.code, "could not record knowledge hub relogin state")
        }
    }
}

/// Keep workspace memberships and principal display facts current after a refresh.
async fn refresh_membership(
    store: &ConnectionStore,
    events: &broadcast::Sender<ConnectionEvent>,
    record: &ConnectionRecord,
    outcome: &crate::adapter::LoginOutcome,
) {
    if record.workspaces == outcome.workspaces && record.principal == outcome.principal {
        return;
    }
    let store = store.clone();
    let id = record.connection_id.clone();
    let principal = outcome.principal.clone();
    let workspaces = outcome.workspaces.clone();
    let fallback = outcome.active_workspace_id.clone();
    let updated = blocking(move || {
        store.update_record(&id, None, |record| {
            if record.principal.user_id == principal.user_id {
                record.principal = principal;
                let active_valid = record
                    .active_workspace_id
                    .as_ref()
                    .is_some_and(|active| workspaces.iter().any(|w| &w.id == active));
                if !active_valid {
                    record.active_workspace_id =
                        fallback.or_else(|| workspaces.first().map(|w| w.id.clone()));
                }
                record.workspaces = workspaces;
            }
            Ok(())
        })
    })
    .await;
    if let Ok(record) = updated {
        let _ = events.send(ConnectionEvent {
            connection_id: record.connection_id.clone(),
            change: ConnectionChange::Updated,
            connection: Some(record.summary()),
        });
    }
}
