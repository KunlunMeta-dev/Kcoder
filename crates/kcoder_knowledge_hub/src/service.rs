//! Knowledge Hub operations behind the app-server RPC.
//!
//! The service owns connection records, tokens and adapters for one KCoder profile. Results
//! carry the connection ID, effective workspace and connection revision they were made for.
use crate::adapter::{DocFilter, Page, SearchOutcome, SearchRequest, TokenPair};
use crate::chat::ChatRelay;
use crate::citation::{CitationHandle, valid_id};
use crate::error::{SourceResult, invalid_request, source_error};
use crate::session::{Authorized, OpFuture, SessionManager, blocking, build_adapter, now_ms};
use crate::store::{ConnectionRecord, ConnectionStore, check_revision};
use crate::transport::ServerAddress;
use crate::vault::{TokenVault, new_token_ref};
use kcoder_config::{CredentialBackend, CredentialStoreMode, OsCredentialBackend};
use kcoder_types::knowledge_hub::{
    KnowledgeHubCapabilities, KnowledgeHubCapability, KnowledgeHubCapabilityReason,
    KnowledgeHubChunk, KnowledgeHubCitation, KnowledgeHubCitationLocator, KnowledgeHubConnection,
    KnowledgeHubConnectionState, KnowledgeHubDocument, KnowledgeHubDocumentPreview,
    KnowledgeHubDocumentStatus, KnowledgeHubErrorCode as Code, KnowledgeHubKbAccess,
    KnowledgeHubKnowledgeBase, KnowledgeHubTokenStorage,
};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::broadcast;
use zeroize::Zeroizing;

const LOGOUT_TIMEOUT: Duration = Duration::from_secs(10);
const TOKEN_LOCK_WAIT: Duration = Duration::from_secs(45);
const CITATION_EXCERPT_CHARS: usize = 400;

/// Operations this KCoder version implements, with the server capability each one needs.
const IMPLEMENTED_OPERATIONS: &[(&str, &str)] = &[
    ("kb.read", "kb.read"),
    ("doc.read", "doc.read"),
    ("doc.preview", "doc.preview"),
    ("chunk.read", "chunk.read"),
    ("search", "search"),
    ("search.queryRewrite", "search.queryRewrite"),
    ("citation.resolve", "chunk.read"),
    ("chat", "chat"),
    ("chat.retryTurn", "chat.retryTurn"),
    ("kb.workspaceReadable", "kb.workspaceReadable"),
    ("models", "models"),
    ("models.testDraft", "models.testDraft"),
    ("acl", "acl"),
    ("departments", "departments"),
    ("workspaces", "workspaces"),
    ("kb.write", "kb.write"),
    ("doc.upload", "doc.upload"),
    ("doc.manage", "doc.manage"),
    ("chunk.write", "chunk.write"),
];
/// Whether a knowledge base access grants one write operation.
type AccessCheck = fn(&KnowledgeHubKbAccess) -> bool;
/// Write operations and the knowledge base access each one needs.
const KB_WRITE_OPERATIONS: &[(&str, AccessCheck)] = &[
    ("kb.write", |access| access.can_manage),
    ("kb.workspaceReadable", |access| access.can_manage),
    ("acl", |access| access.can_manage),
    ("doc.upload", |access| access.can_upload),
    ("doc.manage", |access| access.can_edit),
    ("chunk.write", |access| access.can_edit),
];
/// Operations gated by read access to a specific knowledge base.
const KB_READ_OPERATIONS: &[&str] = &[
    "doc.read",
    "doc.preview",
    "chunk.read",
    "search",
    "search.queryRewrite",
    "citation.resolve",
    "chat",
    "chat.retryTurn",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConnectionChange {
    Created,
    Updated,
    Removed,
}

/// Emitted after a connection was created, changed state/workspace/revision, or removed.
#[derive(Debug, Clone)]
pub struct ConnectionEvent {
    pub connection_id: String,
    pub change: ConnectionChange,
    pub connection: Option<KnowledgeHubConnection>,
}

/// A result tagged with the connection state it was produced for.
#[derive(Debug, Clone)]
pub struct Scoped<T> {
    pub connection_id: String,
    pub workspace_id: Option<String>,
    pub connection_revision: u64,
    pub value: T,
}

pub struct ServiceOptions {
    /// `<profile>/state/knowledge-hub`.
    pub state_dir: PathBuf,
    pub credential_store: CredentialStoreMode,
    pub keyring: Arc<dyn CredentialBackend>,
    /// Silence after which an answer stream is reported as interrupted.
    pub chat_idle_timeout: Duration,
}

impl ServiceOptions {
    pub fn for_profile(profile_dir: &Path, credential_store: CredentialStoreMode) -> Self {
        Self {
            state_dir: profile_dir.join("state").join("knowledge-hub"),
            credential_store,
            keyring: Arc::new(OsCredentialBackend::new()),
            chat_idle_timeout: crate::chat::CHAT_IDLE_TIMEOUT,
        }
    }
}

/// Sign-in input. The password is used for one login request and wiped on drop.
pub struct LoginRequest {
    pub base_url: String,
    pub username: String,
    pub password: Zeroizing<String>,
    pub connection_id: Option<String>,
    pub display_name: Option<String>,
}

impl LoginRequest {
    /// Takes ownership of the password so it is wiped when the request is dropped.
    pub fn new(
        base_url: String,
        username: String,
        password: String,
        connection_id: Option<String>,
        display_name: Option<String>,
    ) -> Self {
        Self {
            base_url,
            username,
            password: Zeroizing::new(password),
            connection_id,
            display_name,
        }
    }
}

impl std::fmt::Debug for LoginRequest {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("LoginRequest")
            .field("base_url", &self.base_url)
            .field("connection_id", &self.connection_id)
            .finish_non_exhaustive()
    }
}

#[derive(Debug, Clone)]
pub struct CitationOutcome {
    pub available: bool,
    pub citation: Option<KnowledgeHubCitation>,
    pub content: Option<String>,
    pub reason: Option<Code>,
}

pub struct KnowledgeHubService {
    pub(crate) downloads: Arc<crate::console::Downloads>,
    pub(crate) sessions: Arc<SessionManager>,
    pub(crate) chats: Arc<ChatRelay>,
    pub(crate) writes: Arc<crate::write::WriteState>,
}

fn scoped<T>(record: &ConnectionRecord, workspace_id: Option<String>, value: T) -> Scoped<T> {
    Scoped {
        connection_id: record.connection_id.clone(),
        workspace_id,
        connection_revision: record.revision,
        value,
    }
}

pub(crate) fn require_id(value: &str, field: &'static str) -> SourceResult<()> {
    if valid_id(value) {
        Ok(())
    } else {
        Err(invalid_request(format!("invalid {field}")).with_reason("invalidIdentifier"))
    }
}

fn default_display_name(login: &str, address: &ServerAddress) -> String {
    let host = url::Url::parse(&address.base_url())
        .ok()
        .and_then(|url| {
            url.host_str().map(|host| match url.port() {
                Some(port) => format!("{host}:{port}"),
                None => host.to_owned(),
            })
        })
        .unwrap_or_default();
    let name = format!("{login} @ {host}");
    name.chars().take(80).collect()
}

impl KnowledgeHubService {
    pub fn new(options: ServiceOptions) -> Self {
        let store = ConnectionStore::new(options.state_dir.clone());
        let vault = TokenVault::new(
            options.state_dir.join("tokens"),
            options.credential_store,
            options.keyring,
        );
        Self {
            downloads: Arc::default(),
            sessions: Arc::new(SessionManager::new(store, vault)),
            chats: Arc::new(ChatRelay::new(options.chat_idle_timeout)),
            writes: Arc::new(crate::write::WriteState::new(
                crate::journal::OperationJournal::new(options.state_dir.clone()),
            )),
        }
    }

    pub fn subscribe(&self) -> broadcast::Receiver<ConnectionEvent> {
        self.sessions.events.subscribe()
    }

    pub async fn list(&self) -> SourceResult<Vec<KnowledgeHubConnection>> {
        let store = self.sessions.store.clone();
        let records = blocking(move || store.list()).await?;
        Ok(records.iter().map(ConnectionRecord::summary).collect())
    }

    /// Refresh only the selected server's recorded deployment metadata.
    pub async fn refresh_server_info(
        &self,
        connection_id: &str,
        expected_revision: Option<u64>,
    ) -> SourceResult<(KnowledgeHubConnection, bool)> {
        require_id(connection_id, "connectionId")?;
        let current = self.sessions.record(connection_id).await?;
        check_revision(&current, expected_revision)?;
        let revision = current.revision;
        let server = self.sessions.identify_server(&current).await?;
        let store = self.sessions.store.clone();
        let id = connection_id.to_owned();
        let record = blocking(move || {
            store.update_record(&id, Some(revision), |record| {
                record.server = server;
                Ok(())
            })
        })
        .await?;
        let changed = record.revision != revision;
        if changed {
            self.sessions
                .emit(ConnectionChange::Updated, Some(&record), connection_id);
        }
        Ok((record.summary(), changed))
    }

    /// Sign in. Re-login into an existing connection must keep the same server account.
    pub async fn login(
        &self,
        request: LoginRequest,
    ) -> SourceResult<(KnowledgeHubConnection, bool)> {
        if let Some(id) = &request.connection_id {
            require_id(id, "connectionId")?;
        }
        let address = ServerAddress::resolve(&request.base_url).await?;
        let adapter = build_adapter(
            kcoder_types::knowledge_hub::KnowledgeHubAdapterKind::KunlunKb,
            address.clone(),
        )?;
        let server = adapter.identify().await?;
        let LoginRequest {
            username,
            password,
            connection_id,
            display_name,
            ..
        } = request;
        let outcome = adapter.login(&username, &password).await;
        drop(password);
        let outcome = outcome?;
        let origin = address.origin();
        let kind = adapter.kind();
        let user_id = outcome.principal.user_id.clone();

        let store = self.sessions.store.clone();
        let records = blocking(move || store.list()).await?;
        let existing = match &connection_id {
            Some(id) => {
                let record = records
                    .iter()
                    .find(|record| &record.connection_id == id)
                    .cloned()
                    .ok_or_else(|| {
                        source_error(
                            Code::NotFound,
                            "the knowledge server connection does not exist",
                        )
                        .with_reason("connectionNotFound")
                    });
                let record = match record {
                    Ok(record) => record,
                    Err(error) => {
                        revoke_quietly(adapter.clone(), outcome.tokens.access_token.clone()).await;
                        return Err(error);
                    }
                };
                if !record.same_account(&origin, kind, &user_id) {
                    revoke_quietly(adapter.clone(), outcome.tokens.access_token.clone()).await;
                    return Err(source_error(
                        Code::Conflict,
                        "this is a different account; add it as a new connection instead",
                    )
                    .with_reason("differentAccount"));
                }
                Some(record)
            }
            None => records
                .iter()
                .find(|record| record.same_account(&origin, kind, &user_id))
                .cloned(),
        };

        let vault = self.sessions.vault.clone();
        let storage = match blocking(move || vault.choose_storage()).await {
            Ok(storage) => storage,
            Err(error) => {
                revoke_quietly(adapter.clone(), outcome.tokens.access_token.clone()).await;
                return Err(error);
            }
        };
        let token_ref = existing
            .as_ref()
            .map(|record| record.token_ref.clone())
            .unwrap_or_else(new_token_ref);
        // Persist under the cross-process token lock so a concurrent refresh of the previous
        // session cannot overwrite the new pair.
        let previous = {
            let vault = self.sessions.vault.clone();
            let token_ref = token_ref.clone();
            let tokens = outcome.tokens.clone();
            let old_storage = existing.as_ref().map(|record| record.token_storage);
            blocking(move || store_login_tokens(&vault, &token_ref, storage, old_storage, &tokens))
                .await
        };
        let previous = match previous {
            Ok(previous) => previous,
            Err(error) => {
                revoke_quietly(adapter.clone(), outcome.tokens.access_token.clone()).await;
                return Err(error);
            }
        };

        let created = existing.is_none();
        let connection_id = existing
            .as_ref()
            .map(|record| record.connection_id.clone())
            .unwrap_or_else(|| format!("khc-{}", uuid::Uuid::new_v4().simple()));
        let display_name = display_name
            .map(|name| name.trim().to_owned())
            .filter(|name| !name.is_empty());
        let now = now_ms();
        let record = {
            let store = self.sessions.store.clone();
            let outcome = outcome.clone();
            let address = address.clone();
            let connection_id = connection_id.clone();
            let token_ref = token_ref.clone();
            blocking(move || {
                store.update(|records| {
                    let index = records
                        .iter()
                        .position(|record| record.connection_id == connection_id);
                    let previous = index.map(|index| records[index].clone());
                    let active_workspace_id = previous
                        .as_ref()
                        .and_then(|record| record.active_workspace_id.clone())
                        .filter(|active| outcome.workspaces.iter().any(|w| &w.id == active))
                        .or(outcome.active_workspace_id.clone())
                        .or_else(|| outcome.workspaces.first().map(|w| w.id.clone()));
                    let record = ConnectionRecord {
                        connection_id: connection_id.clone(),
                        display_name: display_name
                            .clone()
                            .or_else(|| previous.as_ref().map(|record| record.display_name.clone()))
                            .unwrap_or_else(|| {
                                default_display_name(&outcome.principal.login, &address)
                            }),
                        adapter: kind,
                        base_url: address.base_url(),
                        origin: address.origin(),
                        insecure_transport: address.insecure_transport(),
                        principal: outcome.principal.clone(),
                        workspaces: outcome.workspaces.clone(),
                        active_workspace_id,
                        server: server.clone(),
                        state: KnowledgeHubConnectionState::Active,
                        token_ref,
                        token_storage: storage,
                        revision: previous.as_ref().map_or(1, |record| record.revision + 1),
                        created_at_ms: previous.as_ref().map_or(now, |record| record.created_at_ms),
                        last_success_at_ms: Some(now),
                    };
                    match index {
                        Some(index) => records[index] = record.clone(),
                        None => records.push(record.clone()),
                    }
                    Ok(record)
                })
            })
            .await
        };
        let record = match record {
            Ok(record) => record,
            Err(error) => {
                if created {
                    let vault = self.sessions.vault.clone();
                    let token_ref = token_ref.clone();
                    let _ = blocking(move || vault.delete(&token_ref, storage)).await;
                }
                revoke_quietly(adapter.clone(), outcome.tokens.access_token.clone()).await;
                return Err(error);
            }
        };
        self.sessions.forget(&record.connection_id);
        self.sessions.emit(
            if created {
                ConnectionChange::Created
            } else {
                ConnectionChange::Updated
            },
            Some(&record),
            &record.connection_id,
        );
        if let Some(previous) = previous
            && previous.refresh_token != outcome.tokens.refresh_token
        {
            // Best effort: end the replaced server session instead of leaving it orphaned.
            tokio::spawn(revoke_quietly(adapter, previous.access_token));
        }
        Ok((record.summary(), created))
    }

    /// Sign out: revoke the server session when possible, delete local tokens, keep the record.
    pub async fn logout(
        &self,
        connection_id: &str,
        expected_revision: Option<u64>,
    ) -> SourceResult<(KnowledgeHubConnection, bool)> {
        require_id(connection_id, "connectionId")?;
        let record = self.sessions.record(connection_id).await?;
        check_revision(&record, expected_revision)?;
        let confirmed = self.revoke_server_session(&record).await;
        self.delete_tokens(&record).await?;
        let store = self.sessions.store.clone();
        let id = connection_id.to_owned();
        let record = blocking(move || {
            store.update_record(&id, None, |record| {
                record.state = KnowledgeHubConnectionState::SignedOut;
                Ok(())
            })
        })
        .await?;
        self.sessions.forget(connection_id);
        self.sessions
            .emit(ConnectionChange::Updated, Some(&record), connection_id);
        Ok((record.summary(), confirmed))
    }

    /// Remove the connection record and its tokens. The ID is never reused.
    pub async fn remove(&self, connection_id: &str, expected_revision: u64) -> SourceResult<bool> {
        require_id(connection_id, "connectionId")?;
        let record = self.sessions.record(connection_id).await?;
        check_revision(&record, Some(expected_revision))?;
        let confirmed = self.revoke_server_session(&record).await;
        self.delete_tokens(&record).await?;
        let store = self.sessions.store.clone();
        let id = connection_id.to_owned();
        blocking(move || {
            store.update(|records| {
                if let Some(index) = records.iter().position(|record| record.connection_id == id) {
                    records.remove(index);
                }
                Ok(())
            })
        })
        .await?;
        let journal = self.writes.journal.clone();
        let id = connection_id.to_owned();
        if let Err(error) = blocking(move || journal.remove_connection(&id)).await {
            tracing::warn!(code = ?error.code, "could not forget the removed connection's operations");
        }
        self.sessions.forget(connection_id);
        self.sessions
            .emit(ConnectionChange::Removed, None, connection_id);
        Ok(confirmed)
    }

    pub async fn rename(
        &self,
        connection_id: &str,
        display_name: &str,
        expected_revision: u64,
    ) -> SourceResult<KnowledgeHubConnection> {
        require_id(connection_id, "connectionId")?;
        let name = display_name.trim().to_owned();
        if name.is_empty() || name.chars().count() > 80 || name.chars().any(char::is_control) {
            return Err(invalid_request("displayName must be 1-80 characters"));
        }
        let store = self.sessions.store.clone();
        let id = connection_id.to_owned();
        let record = blocking(move || {
            store.update_record(&id, Some(expected_revision), |record| {
                record.display_name = name;
                Ok(())
            })
        })
        .await?;
        self.sessions
            .emit(ConnectionChange::Updated, Some(&record), connection_id);
        Ok(record.summary())
    }

    /// Select the workspace used by later requests. Membership is refreshed from the server
    /// when the requested workspace is not in the recorded list.
    pub async fn select_workspace(
        &self,
        connection_id: &str,
        workspace_id: &str,
        expected_revision: Option<u64>,
    ) -> SourceResult<KnowledgeHubConnection> {
        require_id(connection_id, "connectionId")?;
        require_id(workspace_id, "workspaceId")?;
        let record = self.sessions.record(connection_id).await?;
        check_revision(&record, expected_revision)?;
        let mut workspaces = None;
        if !record.workspaces.iter().any(|w| w.id == workspace_id) {
            let (_, me) = self
                .sessions
                .call(connection_id, None, |auth: Authorized| -> OpFuture<_> {
                    Box::pin(async move { auth.adapter.me(auth.scope()).await })
                })
                .await?;
            if !me.workspaces.iter().any(|w| w.id == workspace_id) {
                return Err(source_error(
                    Code::NotFound,
                    "the workspace is not available to this account",
                )
                .with_reason("workspaceNotFound"));
            }
            workspaces = Some(me.workspaces);
        }
        let store = self.sessions.store.clone();
        let id = connection_id.to_owned();
        let selected = workspace_id.to_owned();
        let record = blocking(move || {
            store.update_record(&id, expected_revision, |record| {
                if let Some(workspaces) = workspaces {
                    record.workspaces = workspaces;
                }
                if !record.workspaces.iter().any(|w| w.id == selected) {
                    return Err(source_error(
                        Code::NotFound,
                        "the workspace is not available to this account",
                    )
                    .with_reason("workspaceNotFound"));
                }
                record.active_workspace_id = Some(selected);
                Ok(())
            })
        })
        .await?;
        self.sessions
            .emit(ConnectionChange::Updated, Some(&record), connection_id);
        Ok(record.summary())
    }

    /// Adapter ∩ server deployment ∩ account (∩ knowledge base access when `kb_id` is given).
    pub async fn capabilities(
        &self,
        connection_id: &str,
        kb_id: Option<&str>,
    ) -> SourceResult<Scoped<KnowledgeHubCapabilities>> {
        require_id(connection_id, "connectionId")?;
        if let Some(kb_id) = kb_id {
            require_id(kb_id, "kbId")?;
        }
        let record = self.sessions.record(connection_id).await?;
        let active = record.state == KnowledgeHubConnectionState::Active;
        let (record, kb_access) = match (kb_id, active) {
            (Some(kb_id), true) => {
                let kb_id = kb_id.to_owned();
                let (record, kb) = self
                    .sessions
                    .call(
                        connection_id,
                        None,
                        move |auth: Authorized| -> OpFuture<_> {
                            let kb_id = kb_id.clone();
                            Box::pin(async move { auth.adapter.kb_get(auth.scope(), &kb_id).await })
                        },
                    )
                    .await?;
                (record, Some(kb.access))
            }
            _ => (record, None),
        };
        let capabilities = compute_capabilities(&record, kb_access);
        let workspace = record.active_workspace_id.clone();
        Ok(scoped(&record, workspace, capabilities))
    }

    pub(crate) async fn browse<T, F>(&self, connection_id: &str, op: F) -> SourceResult<Scoped<T>>
    where
        F: Fn(Authorized) -> OpFuture<T>,
    {
        require_id(connection_id, "connectionId")?;
        let record = self.sessions.record(connection_id).await?;
        let Some(workspace) = record.active_workspace_id.clone() else {
            return Err(
                invalid_request("select a workspace on the knowledge server first")
                    .with_reason("workspaceRequired"),
            );
        };
        let (record, value) = self
            .sessions
            .call(connection_id, Some(workspace.clone()), op)
            .await?;
        Ok(scoped(&record, Some(workspace), value))
    }

    pub async fn kb_list(
        &self,
        connection_id: &str,
        query: Option<String>,
        cursor: Option<String>,
        page_size: Option<u32>,
    ) -> SourceResult<Scoped<Page<KnowledgeHubKnowledgeBase>>> {
        self.browse(connection_id, move |auth| -> OpFuture<_> {
            let (query, cursor) = (query.clone(), cursor.clone());
            Box::pin(async move {
                auth.adapter
                    .kb_list(auth.scope(), query.as_deref(), cursor.as_deref(), page_size)
                    .await
            })
        })
        .await
    }

    pub async fn kb_read(
        &self,
        connection_id: &str,
        kb_id: &str,
    ) -> SourceResult<Scoped<KnowledgeHubKnowledgeBase>> {
        require_id(kb_id, "kbId")?;
        let kb_id = kb_id.to_owned();
        self.browse(connection_id, move |auth| -> OpFuture<_> {
            let kb_id = kb_id.clone();
            Box::pin(async move { auth.adapter.kb_get(auth.scope(), &kb_id).await })
        })
        .await
    }

    pub async fn doc_list(
        &self,
        connection_id: &str,
        kb_id: &str,
        filter: DocFilter,
        cursor: Option<String>,
        page_size: Option<u32>,
    ) -> SourceResult<Scoped<Page<KnowledgeHubDocument>>> {
        require_id(kb_id, "kbId")?;
        let kb_id = kb_id.to_owned();
        self.browse(connection_id, move |auth| -> OpFuture<_> {
            let (kb_id, filter, cursor) = (kb_id.clone(), filter.clone(), cursor.clone());
            Box::pin(async move {
                auth.adapter
                    .doc_list(auth.scope(), &kb_id, &filter, cursor.as_deref(), page_size)
                    .await
            })
        })
        .await
    }

    pub async fn doc_read(
        &self,
        connection_id: &str,
        doc_id: &str,
    ) -> SourceResult<Scoped<KnowledgeHubDocument>> {
        require_id(doc_id, "docId")?;
        let doc_id = doc_id.to_owned();
        self.browse(connection_id, move |auth| -> OpFuture<_> {
            let doc_id = doc_id.clone();
            Box::pin(async move { auth.adapter.doc_get(auth.scope(), &doc_id).await })
        })
        .await
    }

    /// Status projection for bounded polling; IDs the server omits are reported as missing.
    pub async fn doc_status_batch(
        &self,
        connection_id: &str,
        doc_ids: Vec<String>,
    ) -> SourceResult<Scoped<(Vec<KnowledgeHubDocumentStatus>, Vec<String>)>> {
        if doc_ids.is_empty() || doc_ids.len() > 100 {
            return Err(invalid_request("docIds must contain 1-100 identifiers"));
        }
        for id in &doc_ids {
            require_id(id, "docIds")?;
        }
        let requested = doc_ids.clone();
        let scoped = self
            .browse(connection_id, move |auth| -> OpFuture<_> {
                let doc_ids = doc_ids.clone();
                Box::pin(async move { auth.adapter.doc_status_batch(auth.scope(), &doc_ids).await })
            })
            .await?;
        let documents = scoped.value;
        let missing = requested
            .iter()
            .filter(|id| !documents.iter().any(|doc| &doc.id == *id))
            .cloned()
            .collect();
        let items = documents
            .into_iter()
            .filter(|doc| requested.contains(&doc.id))
            .map(|doc| KnowledgeHubDocumentStatus {
                id: doc.id,
                status: doc.status,
                stage: doc.stage,
                progress: doc.progress,
                error: doc.error,
                warnings: doc.warnings,
                chunk_count: doc.chunk_count,
                updated_at: doc.updated_at,
            })
            .collect();
        Ok(Scoped {
            connection_id: scoped.connection_id,
            workspace_id: scoped.workspace_id,
            connection_revision: scoped.connection_revision,
            value: (items, missing),
        })
    }

    pub async fn doc_preview(
        &self,
        connection_id: &str,
        doc_id: &str,
    ) -> SourceResult<Scoped<KnowledgeHubDocumentPreview>> {
        require_id(doc_id, "docId")?;
        let doc_id = doc_id.to_owned();
        self.browse(connection_id, move |auth| -> OpFuture<_> {
            let doc_id = doc_id.clone();
            Box::pin(async move { auth.adapter.doc_preview(auth.scope(), &doc_id).await })
        })
        .await
    }

    pub async fn chunk_list(
        &self,
        connection_id: &str,
        doc_id: &str,
        cursor: Option<String>,
        page_size: Option<u32>,
    ) -> SourceResult<Scoped<Page<KnowledgeHubChunk>>> {
        require_id(doc_id, "docId")?;
        let doc_id = doc_id.to_owned();
        let mut scoped = self
            .browse(connection_id, move |auth| -> OpFuture<_> {
                let (doc_id, cursor) = (doc_id.clone(), cursor.clone());
                Box::pin(async move {
                    auth.adapter
                        .chunk_list(auth.scope(), &doc_id, cursor.as_deref(), page_size)
                        .await
                })
            })
            .await?;
        let workspace = scoped.workspace_id.clone().unwrap_or_default();
        for chunk in &mut scoped.value.items {
            chunk.citation_handle = handle(
                connection_id,
                &workspace,
                &chunk.kb_id,
                &chunk.doc_id,
                &chunk.id,
            );
        }
        Ok(scoped)
    }

    pub async fn chunk_read(
        &self,
        connection_id: &str,
        chunk_id: &str,
    ) -> SourceResult<Scoped<KnowledgeHubChunk>> {
        require_id(chunk_id, "chunkId")?;
        let chunk_id = chunk_id.to_owned();
        let mut scoped = self
            .browse(connection_id, move |auth| -> OpFuture<_> {
                let chunk_id = chunk_id.clone();
                Box::pin(async move { auth.adapter.chunk_get(auth.scope(), &chunk_id).await })
            })
            .await?;
        let workspace = scoped.workspace_id.clone().unwrap_or_default();
        let chunk = &mut scoped.value;
        chunk.citation_handle = handle(
            connection_id,
            &workspace,
            &chunk.kb_id,
            &chunk.doc_id,
            &chunk.id,
        );
        Ok(scoped)
    }

    pub async fn search(
        &self,
        connection_id: &str,
        request: SearchRequest,
    ) -> SourceResult<Scoped<SearchOutcome>> {
        if request.kb_ids.is_empty() || request.kb_ids.len() > 20 {
            return Err(invalid_request("kbIds must contain 1-20 identifiers"));
        }
        for id in request.kb_ids.iter().chain(&request.doc_ids) {
            require_id(id, "identifier")?;
        }
        if request.query.trim().is_empty() {
            return Err(invalid_request("query is required"));
        }
        let request = Arc::new(request);
        let mut scoped = self
            .browse(connection_id, move |auth| -> OpFuture<_> {
                let request = request.clone();
                Box::pin(async move { auth.search(&request).await })
            })
            .await?;
        let workspace = scoped.workspace_id.clone().unwrap_or_default();
        for hit in &mut scoped.value.hits {
            hit.citation_handle = handle(
                connection_id,
                &workspace,
                &hit.kb_id,
                &hit.doc_id,
                &hit.chunk_id,
            );
        }
        Ok(scoped)
    }

    /// Resolve a citation handle in the workspace it was created in.
    pub async fn citation_resolve(
        &self,
        handle_text: &str,
    ) -> SourceResult<Scoped<CitationOutcome>> {
        let citation = KnowledgeHubCitationLocator::parse(handle_text)?;
        let (record, workspace_id) = self.citation_scope(&citation).await?;
        let unavailable = |record: &ConnectionRecord, reason: Code| {
            scoped(
                record,
                Some(workspace_id.clone()),
                CitationOutcome {
                    available: false,
                    citation: None,
                    content: None,
                    reason: Some(reason),
                },
            )
        };
        if !record.workspaces.iter().any(|w| w.id == workspace_id) {
            return Ok(unavailable(&record, Code::NotFound));
        }
        let chunk_id = citation.chunk_id().into_owned();
        let result = self
            .sessions
            .call(
                &record.connection_id,
                Some(workspace_id.clone()),
                move |auth: Authorized| -> OpFuture<_> {
                    let chunk_id = chunk_id.clone();
                    Box::pin(async move { auth.adapter.chunk_get(auth.scope(), &chunk_id).await })
                },
            )
            .await;
        match result {
            Ok((record, chunk)) => {
                let actual = CitationHandle {
                    connection_id: record.connection_id.clone(),
                    workspace_id: workspace_id.clone(),
                    kb_id: chunk.kb_id.clone(),
                    doc_id: chunk.doc_id.clone(),
                    chunk_id: chunk.id.clone(),
                };
                if !citation.matches(&actual) {
                    return Ok(unavailable(&record, Code::NotFound));
                }
                let excerpt = chunk.content.chars().take(CITATION_EXCERPT_CHARS).collect();
                Ok(scoped(
                    &record,
                    Some(workspace_id.clone()),
                    CitationOutcome {
                        available: true,
                        citation: Some(KnowledgeHubCitation {
                            kb_id: chunk.kb_id,
                            kb_name: chunk.kb_name,
                            doc_id: chunk.doc_id,
                            doc_title: chunk.doc_title,
                            chunk_id: chunk.id,
                            chunk_index: chunk.index,
                            excerpt,
                            start_offset: chunk.start_offset,
                            end_offset: chunk.end_offset,
                            source_locator: chunk.source_locator,
                        }),
                        content: Some(chunk.content),
                        reason: None,
                    },
                ))
            }
            Err(error) if matches!(error.code, Code::NotFound | Code::Forbidden) => {
                Ok(unavailable(&record, error.code))
            }
            Err(error) => Err(error),
        }
    }

    async fn citation_scope(
        &self,
        citation: &KnowledgeHubCitationLocator,
    ) -> SourceResult<(ConnectionRecord, String)> {
        match citation {
            KnowledgeHubCitationLocator::Full(full) => {
                let record = self.sessions.record(&full.connection_id).await?;
                Ok((record, full.workspace_id.clone()))
            }
            KnowledgeHubCitationLocator::Compact(short) => {
                let store = self.sessions.store.clone();
                let records = blocking(move || store.list()).await?;
                let mut matches = records.iter().flat_map(|record| {
                    record.workspaces.iter().filter_map(move |workspace| {
                        short
                            .matches_scope(&record.connection_id, &workspace.id)
                            .then_some((record, &workspace.id))
                    })
                });
                let missing = || {
                    source_error(
                        Code::NotFound,
                        "the citation does not identify an available source",
                    )
                };
                let (record, workspace_id) = matches.next().ok_or_else(missing)?;
                if matches.next().is_some() {
                    return Err(missing());
                }
                Ok((record.clone(), workspace_id.clone()))
            }
        }
    }

    async fn revoke_server_session(&self, record: &ConnectionRecord) -> bool {
        if record.state != KnowledgeHubConnectionState::Active {
            return false;
        }
        let result = tokio::time::timeout(
            LOGOUT_TIMEOUT,
            self.sessions.call(
                &record.connection_id,
                None,
                |auth: Authorized| -> OpFuture<_> {
                    Box::pin(async move { auth.adapter.logout(auth.access_token.as_str()).await })
                },
            ),
        )
        .await;
        matches!(result, Ok(Ok(_)))
    }

    async fn delete_tokens(&self, record: &ConnectionRecord) -> SourceResult<()> {
        let vault = self.sessions.vault.clone();
        let token_ref = record.token_ref.clone();
        let storage = record.token_storage;
        blocking(move || {
            let _lock = vault.lock(&token_ref, TOKEN_LOCK_WAIT)?;
            vault.delete(&token_ref, storage)
        })
        .await
    }
}

pub(crate) fn handle(
    connection: &str,
    workspace: &str,
    kb: &str,
    doc: &str,
    chunk: &str,
) -> String {
    CitationHandle {
        connection_id: connection.to_owned(),
        workspace_id: workspace.to_owned(),
        kb_id: kb.to_owned(),
        doc_id: doc.to_owned(),
        chunk_id: chunk.to_owned(),
    }
    .format()
}

/// Write a new sign-in pair under the token lock and return the pair it replaced.
fn store_login_tokens(
    vault: &TokenVault,
    token_ref: &str,
    storage: KnowledgeHubTokenStorage,
    old_storage: Option<KnowledgeHubTokenStorage>,
    tokens: &TokenPair,
) -> SourceResult<Option<TokenPair>> {
    let _lock = vault.lock(token_ref, TOKEN_LOCK_WAIT)?.ok_or_else(|| {
        source_error(
            Code::ServerError,
            "another process is refreshing this session; try again",
        )
        .with_reason("refreshBusy")
    })?;
    let previous = match old_storage {
        Some(old) => vault.load(token_ref, old).ok().flatten(),
        None => None,
    };
    vault.store(token_ref, storage, tokens)?;
    if let Some(old) = old_storage
        && old != storage
    {
        let _ = vault.delete(token_ref, old);
    }
    Ok(previous)
}

/// Best-effort server logout for a session KCoder will not keep; failures are ignored.
async fn revoke_quietly(
    adapter: Arc<dyn crate::KnowledgeSourceAdapter>,
    access_token: Zeroizing<String>,
) {
    let _ = tokio::time::timeout(LOGOUT_TIMEOUT, adapter.logout(&access_token)).await;
}

fn compute_capabilities(
    record: &ConnectionRecord,
    kb_access: Option<KnowledgeHubKbAccess>,
) -> KnowledgeHubCapabilities {
    let active = record.state == KnowledgeHubConnectionState::Active;
    let unsupported = |reason| KnowledgeHubCapability {
        supported: false,
        reason: Some(reason),
    };
    let mut operations = BTreeMap::new();
    for (operation, server_key) in IMPLEMENTED_OPERATIONS {
        let server_supports = if *operation == "search.queryRewrite" {
            record.server.supports_query_rewrite()
        } else {
            record.server.capabilities.get(*server_key) == Some(&true)
        };
        let capability = if !active {
            unsupported(KnowledgeHubCapabilityReason::SessionExpired)
        } else if !server_supports {
            unsupported(KnowledgeHubCapabilityReason::ServerFeatureDisabled)
        } else if kb_access.as_ref().is_some_and(|access| !access.can_read)
            && KB_READ_OPERATIONS.contains(operation)
        {
            unsupported(KnowledgeHubCapabilityReason::RoleRequired)
        } else if let Some(access) = &kb_access
            && KB_WRITE_OPERATIONS
                .iter()
                .any(|(name, allowed)| name == operation && !allowed(access))
        {
            unsupported(KnowledgeHubCapabilityReason::RoleRequired)
        } else {
            KnowledgeHubCapability {
                supported: true,
                reason: None,
            }
        };
        operations.insert((*operation).to_owned(), capability);
    }
    KnowledgeHubCapabilities {
        operations,
        limits: record.server.limits.clone(),
        classification_levels: record.server.classification_levels.clone(),
        kb_access,
    }
}
