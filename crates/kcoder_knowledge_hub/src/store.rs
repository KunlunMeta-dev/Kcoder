//! Non-secret connection records in the target profile's private state domain:
//! `<profile>/state/knowledge-hub/connections.json`.
//!
//! Records are written only by sign-in and connection management, never by settings or
//! project files. Writers serialize through `connections.lock`; replacement is atomic, so
//! readers never see a partial document. Each change bumps the record's `revision`.
use crate::adapter::ServerInfo;
use crate::error::{SourceResult, invalid_request, source_error, storage_error};
use anyhow::{Context, Result};
use kcoder_config::PrivateDirectory;
use kcoder_types::knowledge_hub::{
    KnowledgeHubAdapterKind, KnowledgeHubConnection, KnowledgeHubConnectionState,
    KnowledgeHubErrorCode as Code, KnowledgeHubPrincipal, KnowledgeHubTokenStorage,
    KnowledgeHubWorkspace,
};
use serde::{Deserialize, Serialize};
use std::ffi::OsStr;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::Duration;

const DOCUMENT: &str = "connections.json";
const LOCK: &str = "connections.lock";
const VERSION: u32 = 1;
const MAX_CONNECTIONS: usize = 64;
const MAX_DOCUMENT_BYTES: u64 = 4 * 1024 * 1024;
const LOCK_WAIT: Duration = Duration::from_secs(5);

/// Stored connection. `token_ref` names the credential entry; it is not a secret but stays
/// on the target and is not part of the wire summary.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionRecord {
    pub connection_id: String,
    pub display_name: String,
    pub adapter: KnowledgeHubAdapterKind,
    pub base_url: String,
    /// Normalized origin; with `adapter` and `principal.user_id` it identifies the account.
    pub origin: String,
    pub insecure_transport: bool,
    pub principal: KnowledgeHubPrincipal,
    pub workspaces: Vec<KnowledgeHubWorkspace>,
    #[serde(default)]
    pub active_workspace_id: Option<String>,
    pub server: ServerInfo,
    pub state: KnowledgeHubConnectionState,
    pub token_ref: String,
    pub token_storage: KnowledgeHubTokenStorage,
    pub revision: u64,
    pub created_at_ms: i64,
    #[serde(default)]
    pub last_success_at_ms: Option<i64>,
}

impl ConnectionRecord {
    pub fn summary(&self) -> KnowledgeHubConnection {
        KnowledgeHubConnection {
            connection_id: self.connection_id.clone(),
            display_name: self.display_name.clone(),
            adapter: self.adapter,
            base_url: self.base_url.clone(),
            insecure_transport: self.insecure_transport,
            principal: self.principal.clone(),
            workspaces: self.workspaces.clone(),
            active_workspace_id: self.active_workspace_id.clone(),
            server_identity: self.server.identity.clone(),
            state: self.state,
            token_storage: self.token_storage,
            revision: self.revision,
            created_at_ms: self.created_at_ms,
            last_success_at_ms: self.last_success_at_ms,
        }
    }

    pub fn same_account(
        &self,
        origin: &str,
        adapter: KnowledgeHubAdapterKind,
        user_id: &str,
    ) -> bool {
        self.origin == origin && self.adapter == adapter && self.principal.user_id == user_id
    }
}

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Document {
    version: u32,
    connections: Vec<ConnectionRecord>,
}

#[derive(Debug, Clone)]
pub struct ConnectionStore {
    root: PathBuf,
}

/// Open (creating if needed) a directory and restrict it to the owner on Unix.
pub(crate) fn open_private_dir(path: &Path) -> Result<PrivateDirectory> {
    let directory = PrivateDirectory::open_or_create(path)
        .with_context(|| "knowledge hub state directory is unavailable")?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
        let held = directory.directory_handle().metadata()?;
        if held.mode() & 0o777 != 0o700 {
            // The held handle may be path-only; reopen the leaf without following links and
            // change mode only when it is the same directory.
            let leaf = std::fs::OpenOptions::new()
                .read(true)
                .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC)
                .open(path)?;
            let reopened = leaf.metadata()?;
            anyhow::ensure!(
                reopened.dev() == held.dev() && reopened.ino() == held.ino(),
                "knowledge hub state directory changed while opening"
            );
            leaf.set_permissions(std::fs::Permissions::from_mode(0o700))?;
        }
    }
    Ok(directory)
}

pub(crate) fn is_not_found(error: &anyhow::Error) -> bool {
    error.chain().any(|cause| {
        cause
            .downcast_ref::<std::io::Error>()
            .is_some_and(|io| io.kind() == std::io::ErrorKind::NotFound)
    })
}

pub(crate) fn read_bounded_file(
    directory: &PrivateDirectory,
    name: &str,
    limit: u64,
) -> Result<Option<Vec<u8>>> {
    let file = match directory.open_regular_file(OsStr::new(name)) {
        Ok(file) => file,
        Err(error) if is_not_found(&error) => return Ok(None),
        Err(error) => return Err(error),
    };
    let mut bytes = Vec::new();
    file.take(limit + 1).read_to_end(&mut bytes)?;
    anyhow::ensure!(bytes.len() as u64 <= limit, "{name} exceeds its size limit");
    Ok(Some(bytes))
}

impl ConnectionStore {
    /// `root` is `<profile>/state/knowledge-hub`.
    pub fn new(root: impl Into<PathBuf>) -> Self {
        Self { root: root.into() }
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    fn read_document(directory: &PrivateDirectory) -> Result<Document> {
        let Some(bytes) = read_bounded_file(directory, DOCUMENT, MAX_DOCUMENT_BYTES)? else {
            return Ok(Document {
                version: VERSION,
                connections: Vec::new(),
            });
        };
        let document: Document =
            serde_json::from_slice(&bytes).context("connection document is not valid")?;
        anyhow::ensure!(
            document.version == VERSION,
            "unsupported connection document version"
        );
        Ok(document)
    }

    pub fn list(&self) -> SourceResult<Vec<ConnectionRecord>> {
        let directory = open_private_dir(&self.root)
            .map_err(|error| storage_error("connection read", error))?;
        Self::read_document(&directory)
            .map(|document| document.connections)
            .map_err(|error| storage_error("connection read", error))
    }

    pub fn get(&self, connection_id: &str) -> SourceResult<ConnectionRecord> {
        self.list()?
            .into_iter()
            .find(|record| record.connection_id == connection_id)
            .ok_or_else(|| {
                source_error(
                    Code::NotFound,
                    "the knowledge server connection does not exist",
                )
                .with_reason("connectionNotFound")
            })
    }

    /// Read-modify-write under the cross-process store lock. The closure's error aborts the
    /// write. The document is replaced atomically only when it changed.
    pub fn update<T>(
        &self,
        change: impl FnOnce(&mut Vec<ConnectionRecord>) -> SourceResult<T>,
    ) -> SourceResult<T> {
        let directory = open_private_dir(&self.root)
            .map_err(|error| storage_error("connection update", error))?;
        let _lock = directory
            .exclusive_lock_within(OsStr::new(LOCK), LOCK_WAIT)
            .map_err(|error| storage_error("connection lock", error))?
            .ok_or_else(|| {
                source_error(Code::ServerError, "connection storage is busy; try again")
                    .with_reason("storeBusy")
            })?;
        let mut document = Self::read_document(&directory)
            .map_err(|error| storage_error("connection read", error))?;
        let before = document.connections.clone();
        let value = change(&mut document.connections)?;
        if document.connections.len() > MAX_CONNECTIONS {
            return Err(invalid_request("too many knowledge server connections")
                .with_reason("connectionLimit"));
        }
        if document.connections != before {
            let bytes = serde_json::to_vec_pretty(&document)
                .map_err(|error| storage_error("connection encode", error.into()))?;
            directory
                .atomic_replace(OsStr::new(DOCUMENT), &bytes)
                .map_err(|error| storage_error("connection write", error))?;
        }
        Ok(value)
    }

    /// Update one record, optionally checking its revision, and bump the revision.
    pub fn update_record(
        &self,
        connection_id: &str,
        expected_revision: Option<u64>,
        change: impl FnOnce(&mut ConnectionRecord) -> SourceResult<()>,
    ) -> SourceResult<ConnectionRecord> {
        self.update(|records| {
            let record = records
                .iter_mut()
                .find(|record| record.connection_id == connection_id)
                .ok_or_else(|| {
                    source_error(
                        Code::NotFound,
                        "the knowledge server connection does not exist",
                    )
                    .with_reason("connectionNotFound")
                })?;
            check_revision(record, expected_revision)?;
            let before = record.clone();
            change(record)?;
            if *record != before {
                record.revision = before.revision + 1;
            }
            Ok(record.clone())
        })
    }
}

pub(crate) fn check_revision(record: &ConnectionRecord, expected: Option<u64>) -> SourceResult<()> {
    match expected {
        Some(expected) if expected != record.revision => Err(source_error(
            Code::Conflict,
            "the connection changed; reload and try again",
        )
        .with_reason("revisionMismatch")),
        _ => Ok(()),
    }
}
