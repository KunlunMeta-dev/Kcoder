//! Owner-scoped management and bounded downloads for the server console.
use crate::error::{SourceResult, invalid_request, source_error};
use crate::service::{ConnectionChange, require_id};
use crate::session::Authorized;
use crate::session::blocking;
use crate::{ChatOwner, KnowledgeHubService};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use kcoder_types::knowledge_hub::{
    KnowledgeHubConsoleAction as Action, KnowledgeHubConsoleParams as Params,
    KnowledgeHubConsoleResult as Reply, KnowledgeHubErrorCode as Code,
};
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const PART: usize = 512 * 1024;
const MAX_BYTES: u64 = 512 * 1024 * 1024;
const IDLE: Duration = Duration::from_secs(60);
struct Download {
    id: String,
    owner: ChatOwner,
    connection_id: String,
    revision: u64,
    doc_id: String,
    content_hash: Option<String>,
    filename: String,
    response: reqwest::Response,
    offset: u64,
    total: u64,
    pending: Vec<u8>,
    touched: Instant,
    _permit: tokio::sync::OwnedSemaphorePermit,
}
#[derive(Default)]
struct ActiveDownloads {
    entries: Vec<Download>,
    sweeping: bool,
}
pub(crate) struct Downloads {
    active: Mutex<ActiveDownloads>,
    capacity: Arc<tokio::sync::Semaphore>,
}
impl Default for Downloads {
    fn default() -> Self {
        Self {
            active: Mutex::default(),
            capacity: Arc::new(tokio::sync::Semaphore::new(4)),
        }
    }
}
fn stale() -> crate::SourceError {
    source_error(
        Code::Conflict,
        "The connection changed. Refresh and try again.",
    )
    .with_reason("revisionMismatch")
}
pub(crate) fn check_scope(auth: &Authorized, p: &Params) -> SourceResult<()> {
    if auth.revision != p.expected_revision || auth.workspace_id != p.workspace_id {
        return Err(stale());
    }
    Ok(())
}
impl KnowledgeHubService {
    pub async fn console(
        &self,
        owner: &ChatOwner,
        params: Params,
        write: bool,
    ) -> SourceResult<Reply> {
        require_id(&params.connection_id, "connectionId")?;
        if write == params.action.is_read()
            || params.operation_id.is_some() != write
            || serde_json::to_vec(&params.input).map_or(true, |v| v.len() > 128 * 1024)
        {
            return Err(invalid_request("invalid knowledge console request"));
        }
        let record = self.sessions.record(&params.connection_id).await?;
        crate::store::check_revision(&record, Some(params.expected_revision))?;
        if record.active_workspace_id != params.workspace_id {
            return Err(stale());
        }
        if (params.action == Action::TestModelDraft
            || (params.action == Action::TestModel && params.input.contains_key("body")))
            && record.server.capabilities.get("models.testDraft") != Some(&true)
        {
            return Err(source_error(
                Code::Unsupported,
                "Draft model tests are not available",
            ));
        }
        let connection_id = record.connection_id.clone();
        let p = Arc::new(params);
        let data = if write {
            self.console_write(p.clone()).await?
        } else {
            let owner = owner.clone();
            let downloads = self.downloads.clone();
            let params = p.clone();
            self.sessions
                .call(&connection_id, None, move |auth| {
                    let p = params.clone();
                    let owner = owner.clone();
                    let downloads = downloads.clone();
                    Box::pin(async move {
                        check_scope(&auth, &p)?;
                        if p.action == Action::Download {
                            downloads.read(&auth, &owner, &p).await
                        } else {
                            auth.adapter.console(auth.scope(), &p).await
                        }
                    })
                })
                .await?
                .1
        };
        let latest = self.sessions.record(&connection_id).await?;
        if latest.revision != record.revision
            || latest.principal.user_id != record.principal.user_id
            || latest.active_workspace_id != record.active_workspace_id
        {
            return Err(stale());
        }
        let stale_account = p.action == Action::Account
            && (data["user"]["mustChangePassword"]
                .as_bool()
                .is_some_and(|v| v != record.principal.must_change_password)
                || data["user"]["role"]
                    .as_str()
                    .is_some_and(|v| v != record.principal.role));
        if stale_account
            || matches!(
                p.action,
                Action::UpdateAccount
                    | Action::ChangePassword
                    | Action::CreateWorkspace
                    | Action::UpdateWorkspace
                    | Action::DeleteWorkspace
            )
            || (matches!(
                p.action,
                Action::SetWorkspaceMember | Action::RemoveWorkspaceMember | Action::UpdateUser
            ) && p.input.get("userId").and_then(Value::as_str)
                == Some(record.principal.user_id.as_str()))
        {
            // A failed metadata refresh cannot undo an acknowledged change. Never replay it.
            if self.refresh_membership(&p).await.is_err() {
                self.sessions
                    .emit(ConnectionChange::Updated, None, &connection_id);
            }
        }
        // Return the scope that authorized the operation, even if it updated its own membership.
        Ok(Reply {
            connection_id,
            workspace_id: record.active_workspace_id,
            connection_revision: record.revision,
            data,
        })
    }
    async fn refresh_membership(&self, p: &Params) -> SourceResult<()> {
        let revision = p.expected_revision;
        let (_, me) = self
            .sessions
            .call(&p.connection_id, None, move |auth| {
                Box::pin(async move {
                    if auth.revision != revision {
                        return Err(stale());
                    }
                    // A deleted workspace can no longer be used in the request header.
                    let mut scope = auth.scope();
                    scope.workspace_id = None;
                    auth.adapter.me(scope).await
                })
            })
            .await?;
        let store = self.sessions.store.clone();
        let id = p.connection_id.clone();
        let record = blocking(move || {
            store.update_record(&id, Some(revision), |current| {
                if current.principal.user_id != me.principal.user_id {
                    return Err(stale());
                }
                current.principal = me.principal;
                current.workspaces = me.workspaces;
                current.active_workspace_id = current
                    .active_workspace_id
                    .take()
                    .filter(|id| current.workspaces.iter().any(|w| w.id == *id))
                    .or_else(|| {
                        me.active_workspace_id
                            .filter(|id| current.workspaces.iter().any(|w| w.id == *id))
                    })
                    .or_else(|| current.workspaces.first().map(|w| w.id.clone()));
                Ok(())
            })
        })
        .await?;
        if record.revision != revision {
            self.sessions
                .emit(ConnectionChange::Updated, Some(&record), &p.connection_id);
        }
        Ok(())
    }
}

impl Downloads {
    async fn read(
        self: &Arc<Self>,
        auth: &Authorized,
        owner: &ChatOwner,
        p: &Params,
    ) -> SourceResult<Value> {
        if p.input
            .keys()
            .any(|key| !matches!(key.as_str(), "docId" | "offset" | "downloadId"))
        {
            return Err(invalid_request("invalid download fields"));
        }
        let doc_id = p
            .input
            .get("docId")
            .and_then(Value::as_str)
            .ok_or_else(|| invalid_request("missing docId"))?;
        require_id(doc_id, "docId")?;
        let offset = p
            .input
            .get("offset")
            .and_then(Value::as_u64)
            .ok_or_else(|| invalid_request("invalid download offset"))?;
        let Some(workspace) = p.workspace_id.as_ref() else {
            return Err(invalid_request("missing workspace"));
        };
        // Recheck visibility for each part. An open stream is not evidence of current access.
        let doc = auth.adapter.doc_get(auth.scope(), doc_id).await?;
        if doc.id != doc_id || doc.workspace_id != *workspace {
            return Err(stale());
        }
        let previous = if let Some(id) = p.input.get("downloadId") {
            let id = id
                .as_str()
                .ok_or_else(|| invalid_request("invalid downloadId"))?;
            let mut state = self.active.lock().map_err(|_| stale())?;
            let entries = &mut state.entries;
            entries.retain(|v| v.touched.elapsed() < IDLE);
            let idx = entries
                .iter()
                .position(|v| {
                    v.id == id
                        && v.owner == *owner
                        && v.doc_id == doc_id
                        && v.connection_id == p.connection_id
                        && v.revision == p.expected_revision
                        && v.offset == offset
                })
                .ok_or_else(stale)?;
            Some(entries.swap_remove(idx))
        } else if offset != 0 {
            return Err(invalid_request("missing downloadId"));
        } else {
            None
        };
        let mut download = if let Some(mut old) = previous {
            if old.content_hash != doc.content_hash {
                return Err(stale());
            }
            old.touched = Instant::now();
            old
        } else {
            let permit =
                self.capacity.clone().try_acquire_owned().map_err(|_| {
                    source_error(Code::RateLimited, "Too many downloads in progress")
                })?;
            let response = auth.adapter.download(auth.scope(), doc_id).await?;
            let total = response
                .content_length()
                .ok_or_else(|| invalid_request("missing download size"))?;
            if total > MAX_BYTES {
                return Err(source_error(
                    Code::PayloadTooLarge,
                    "Document exceeds the download limit",
                ));
            }
            let filename = doc
                .file_name
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| {
                    if doc.source_type == "text" {
                        format!("{}.md", doc.title)
                    } else {
                        doc.title
                    }
                });
            Download {
                id: uuid::Uuid::new_v4().to_string(),
                owner: owner.clone(),
                connection_id: p.connection_id.clone(),
                revision: p.expected_revision,
                doc_id: doc_id.into(),
                content_hash: doc.content_hash,
                filename,
                response,
                offset: 0,
                total,
                pending: Vec::new(),
                touched: Instant::now(),
                _permit: permit,
            }
        };
        let target = (download.total - offset).min(PART as u64) as usize;
        let bytes = tokio::time::timeout(Duration::from_secs(30), async {
            let mut bytes = std::mem::take(&mut download.pending);
            while bytes.len() < target {
                let chunk = download
                    .response
                    .chunk()
                    .await
                    .map_err(|_| source_error(Code::Unreachable, "Download interrupted"))?
                    .ok_or_else(|| {
                        source_error(Code::IncompatibleResponse, "Incomplete download")
                    })?;
                if bytes.len() + chunk.len() > PART * 3
                    || bytes.len() as u64 + chunk.len() as u64 > download.total - offset
                {
                    return Err(stale());
                }
                bytes.extend_from_slice(&chunk);
            }
            download.pending = bytes.split_off(target);
            Ok::<_, crate::SourceError>(bytes)
        })
        .await
        .map_err(|_| source_error(Code::Unreachable, "Download timed out"))??;
        let part = json!({"offset":offset,"total":download.total,"filename":download.filename,"downloadId":download.id,"base64":STANDARD.encode(bytes)});
        download.offset += target as u64;
        if download.offset < download.total {
            download.touched = Instant::now();
            let mut state = self.active.lock().map_err(|_| stale())?;
            state.entries.push(download);
            // One timer per service. A part being read can temporarily leave the list empty.
            if !state.sweeping {
                state.sweeping = true;
                let owner = Arc::downgrade(self);
                tokio::spawn(async move {
                    loop {
                        tokio::time::sleep(IDLE).await;
                        let Some(state) = owner.upgrade() else { break };
                        let Ok(mut state) = state.active.lock() else {
                            break;
                        };
                        state.entries.retain(|v| v.touched.elapsed() < IDLE);
                        if state.entries.is_empty() {
                            state.sweeping = false;
                            break;
                        }
                    }
                });
            }
        }
        Ok(part)
    }
}
