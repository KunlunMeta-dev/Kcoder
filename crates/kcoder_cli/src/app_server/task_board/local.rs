//! Native task board tool ownership, reauthorization and local pagination.

use super::{Capture, ReadScope, ThreadManager};
use crate::app_server::{
    session_discovery::{Scope, session_directory::SessionDirectory},
    session_messages::{host::verify_captured_attempt, service::PeerMessageService},
};
use anyhow::{Context, Result, ensure};
use kcoder_config::SessionReadAccess;
use kcoder_engine::QueryEngine;
use kcoder_state::AppStateLifecycleIdentity;
use kcoder_tools::{ToolError, session_discovery::SessionDiscoveryCall};
use kcoder_types::task_board::{
    TaskBoardCoverage, TaskBoardItem, TaskBoardRequest, TaskBoardResult, TaskBoardScope,
    TaskBoardScopeObservation, TaskBoardScopeStatus, TaskBoardWorkspace,
};
use std::{
    collections::HashMap,
    path::Path,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio::sync::oneshot;

const PAGE_TTL: Duration = Duration::from_secs(120);
const MAX_PAGES: usize = 8;

pub(in crate::app_server) struct Request {
    pub call: SessionDiscoveryCall,
    pub scope: Scope,
    pub query: TaskBoardRequest,
    pub peer: Option<Arc<PeerMessageService>>,
    pub reply: oneshot::Sender<Result<TaskBoardResult, ToolError>>,
}

struct Snapshot {
    created: Instant,
    owner: AppStateLifecycleIdentity,
    query: TaskBoardRequest,
    workspace: Option<TaskBoardWorkspace>,
    observation: TaskBoardScopeObservation,
    items: Vec<TaskBoardItem>,
}

struct Page {
    snapshot: Arc<Snapshot>,
    offset: usize,
}

#[derive(Default)]
pub(in crate::app_server) struct Pages {
    pending: HashMap<String, Page>,
}

pub(in crate::app_server) struct Prepared {
    request: Request,
    origin: QueryEngine,
    capture: Capture,
    directory: Arc<Mutex<SessionDirectory>>,
    pages: Arc<Mutex<Pages>>,
}

pub(in crate::app_server) struct Completed {
    request: Request,
    result: Result<TaskBoardResult, ToolError>,
    workspace: Option<TaskBoardWorkspace>,
}

fn failure(code: &'static str) -> ToolError {
    ToolError::Execution(code.into())
}

/// Check the registered host contribution and the exact accepted source attempt.
pub(in crate::app_server) fn authorize_source(
    call: &SessionDiscoveryCall,
    query: &TaskBoardRequest,
    manager: &ThreadManager,
    in_scope: impl FnOnce(&QueryEngine) -> bool,
) -> Result<(QueryEngine, kcoder_types::TurnAttemptIdentity), ToolError> {
    let unavailable = || failure("task_board_source_unavailable");
    let id = call.state().session_id();
    let engine = manager.engine(&id).ok_or_else(unavailable)?;
    let input = serde_json::to_value(query).map_err(|_| unavailable())?;
    if call.tool_name() != "ListTaskBoard"
        || !call.matches(&engine.state)
        || !in_scope(&engine)
        || manager.is_ephemeral(&id)
        || !engine.is_independent_discovery_session()
        || !manager.lease(&id).is_some_and(|lease| {
            lease.matches_target(&engine.session_lease_target()) && lease.native_witness().is_ok()
        })
        || !engine
            .active_tool_registry()
            .get("ListTaskBoard")
            .is_some_and(|tool| call.matches_registered_tool(tool.as_ref()))
        || !engine.permissions.try_read().is_ok_and(|permissions| {
            !permissions.is_explicitly_denied("ListTaskBoard", &input)
                && !permissions.is_explicitly_denied("ListTaskBoard", &serde_json::json!({}))
        })
    {
        return Err(unavailable());
    }
    let attempt = verify_captured_attempt(
        &engine,
        call.state(),
        call.lifecycle(),
        call.captured_attempt(),
        "task_board_source_unavailable",
        "task_board_source_changed",
    )?;
    Ok((engine, attempt))
}

fn policy(
    origin: &QueryEngine,
    request: &Request,
) -> Result<Option<TaskBoardWorkspace>, ToolError> {
    let (settings, workspace) = if let Some(peer) = &request.peer {
        let settings = peer.admission_settings().map_err(|error| {
            if error.to_string() == "peer_message_policy_denied" {
                failure("task_board_not_permitted")
            } else {
                failure("task_board_policy_unavailable")
            }
        })?;
        let workspace = peer.identity().ok().map(|identity| TaskBoardWorkspace {
            target_id: identity.target_id,
            workspace_id: identity.workspace_id,
        });
        (settings, workspace)
    } else {
        let settings = origin
            .settings
            .try_read()
            .map_err(|_| failure("task_board_policy_unavailable"))?;
        (settings.cross_session_messages.clone(), None)
    };
    if !settings.enabled || settings.read_access == SessionReadAccess::None {
        return Err(failure("task_board_not_permitted"));
    }
    Ok(workspace)
}

pub(in crate::app_server) fn prepare(
    request: Request,
    manager: &ThreadManager,
    directory: Arc<Mutex<SessionDirectory>>,
    pages: Arc<Mutex<Pages>>,
) -> Result<Prepared, Box<(Request, ToolError)>> {
    let prepare = || {
        if !matches!(&request.query.scope, TaskBoardScope::CurrentWorkspace {}) {
            return Err(failure("task_board_unsupported_target"));
        }
        let (origin, _) = authorize_source(&request.call, &request.query, manager, |engine| {
            request.scope.matches(engine)
        })?;
        let history = origin
            .state
            .history_path()
            .as_deref()
            .and_then(Path::parent)
            .map(Path::to_owned);
        let capture = Capture::new(&origin, history, manager)
            .map_err(|_| failure("task_board_directory_unavailable"))?;
        Ok((origin, capture))
    };
    match prepare() {
        Ok((origin, capture)) => Ok(Prepared {
            request,
            origin,
            capture,
            directory,
            pages,
        }),
        Err(error) => Err(Box::new((request, error))),
    }
}

impl Prepared {
    pub(in crate::app_server) fn run(self) -> Completed {
        let mut workspace = None;
        let result = (|| {
            workspace = policy(&self.origin, &self.request)?;
            let mut query = self.request.query.clone();
            let cursor = query.cursor.take();
            let cancellation = tokio_util::sync::CancellationToken::new();
            let check = || -> Result<()> {
                ensure!(
                    !self.request.reply.is_closed()
                        && self.request.call.is_current()
                        && self.request.scope.matches(&self.origin),
                    "task_board_source_changed"
                );
                Ok(())
            };
            let invalid = || failure("task_board_source_changed");
            check().map_err(|_| invalid())?;
            let binding = uuid::Uuid::new_v4().to_string();
            let source = self.request.call.state().session_id();
            let principal = std::env::var("KCODER_ACCOUNT_PRINCIPAL_ID").ok();
            let read_scope = || ReadScope {
                request: &query,
                workspace: workspace.as_ref(),
                excluded_source: Some(&source),
                only_thread_id: None,
                account_principal: principal.as_deref(),
                binding: &binding,
                directory: &self.directory,
                verify: &check,
                cancel: &cancellation,
            };
            let page = if cursor.is_none() {
                let observed = self
                    .capture
                    .observe(read_scope())
                    .map_err(|_| failure("task_board_directory_unavailable"))?;
                Page {
                    snapshot: Arc::new(Snapshot {
                        created: Instant::now(),
                        owner: self.request.call.lifecycle().clone(),
                        query: query.clone(),
                        workspace: workspace.clone(),
                        observation: TaskBoardScopeObservation {
                            workspace: workspace.clone(),
                            status: if observed.partial {
                                TaskBoardScopeStatus::Partial
                            } else {
                                TaskBoardScopeStatus::Observed
                            },
                            observed_at_ms: Some(observed.observed_at_ms),
                        },
                        items: observed.items,
                    }),
                    offset: 0,
                }
            } else {
                let mut pages = self
                    .pages
                    .try_lock()
                    .map_err(|_| failure("task_board_host_busy"))?;
                pages
                    .pending
                    .retain(|_, page| page.snapshot.created.elapsed() < PAGE_TTL);
                let page = cursor
                    .as_ref()
                    .and_then(|cursor| pages.pending.get(cursor))
                    .filter(|page| {
                        page.snapshot.query == query
                            && page.snapshot.workspace == workspace
                            && page
                                .snapshot
                                .owner
                                .same_lifecycle(self.request.call.lifecycle())
                    })
                    .context("task_board_cursor_invalid")
                    .map_err(|_| failure("task_board_cursor_invalid"))?;
                Page {
                    snapshot: page.snapshot.clone(),
                    offset: page.offset,
                }
            };
            check().map_err(|_| invalid())?;
            if policy(&self.origin, &self.request)? != workspace {
                return Err(invalid());
            }
            let end = (page.offset + query.limit()).min(page.snapshot.items.len());
            let items = page.snapshot.items[page.offset..end].to_vec();
            if cursor.is_some() {
                let ids = items
                    .iter()
                    .map(|item| item.thread_id.clone())
                    .collect::<std::collections::BTreeSet<_>>();
                self.capture
                    .verify_rows(read_scope(), &ids.into_iter().collect::<Vec<_>>())
                    .map_err(|_| failure("task_board_cursor_invalid"))?;
                if policy(&self.origin, &self.request)? != workspace {
                    return Err(invalid());
                }
            }
            let observation = page.snapshot.observation.clone();
            let mut pages = self
                .pages
                .try_lock()
                .map_err(|_| failure("task_board_host_busy"))?;
            pages
                .pending
                .retain(|_, page| page.snapshot.created.elapsed() < PAGE_TTL);
            if let Some(cursor) = cursor.as_ref() {
                if !pages.pending.get(cursor).is_some_and(|saved| {
                    Arc::ptr_eq(&saved.snapshot, &page.snapshot) && saved.offset == page.offset
                }) {
                    return Err(failure("task_board_cursor_invalid"));
                }
                pages.pending.remove(cursor);
            }
            let next_cursor = if end < page.snapshot.items.len() {
                let next = format!("board-local-{}", uuid::Uuid::new_v4());
                if pages.pending.len() >= MAX_PAGES
                    && let Some(oldest) = pages
                        .pending
                        .iter()
                        .min_by_key(|(_, page)| page.snapshot.created)
                        .map(|(id, _)| id.clone())
                {
                    pages.pending.remove(&oldest);
                }
                pages.pending.insert(
                    next.clone(),
                    Page {
                        snapshot: page.snapshot,
                        offset: end,
                    },
                );
                Some(next)
            } else {
                None
            };
            Ok(TaskBoardResult {
                coverage: if observation.status == TaskBoardScopeStatus::Observed {
                    TaskBoardCoverage::Complete
                } else {
                    TaskBoardCoverage::Partial
                },
                scopes: vec![observation],
                items,
                next_cursor,
            })
        })();
        Completed {
            request: self.request,
            result,
            workspace,
        }
    }
}

pub(in crate::app_server) fn publish(completed: Completed, manager: &ThreadManager) {
    let result = completed.result.and_then(|result| {
        let request = &completed.request;
        let (origin, _) = authorize_source(&request.call, &request.query, manager, |engine| {
            request.scope.matches(engine)
        })?;
        if policy(&origin, request)? != completed.workspace {
            return Err(failure("task_board_source_changed"));
        }
        Ok(result)
    });
    let _ = completed.request.reply.send(result);
}
