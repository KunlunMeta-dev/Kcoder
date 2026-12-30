//! Target-owned, bounded task board observation used by local and routed tools.

use super::{
    ThreadManager, continuous_work_read,
    session_discovery::session_directory::{DirectoryEntry, DirectorySourceView, SessionDirectory},
    thread_goal_status_batch_requests, thread_metadata,
};
use anyhow::{Result, ensure};
use kcoder_app_protocol::{
    Thread, ThreadRunFacts, ThreadStatus,
    cross_session_messages::{
        AgentMessageDiscoveryCompleteness, AgentMessageDiscoveryCoverage, AgentMessageTarget,
        AgentMessageTargetPresence, AgentMessageTargetRunSummary, SessionDiscoveryQuery,
    },
};
use kcoder_cli_storage::{
    session_lease::DeferredSessionLeaseWitness, tracked_history_list::candidate_thread_history_path,
};
use kcoder_engine::QueryEngine;
use kcoder_state::AppStateLifecycleIdentity;
use kcoder_thread_metadata::goal_batch::{self, Input, StateSnapshot};
use kcoder_types::{
    session_address::SessionAddressV1,
    task_board::{
        TASK_BOARD_MAX_ROWS_PER_WORKSPACE, TaskBoardGoalObservation, TaskBoardItem,
        TaskBoardRequest, TaskBoardWorkspace,
    },
};
use std::{
    collections::{HashMap, HashSet},
    path::PathBuf,
    sync::Mutex,
    time::{Duration, Instant},
};
use tokio_util::sync::CancellationToken;

pub(super) mod local;
mod projection;

const MAX_RESIDENTS: usize = 1024;
const OBSERVATION_BUDGET: Duration = Duration::from_secs(3);

struct Resident {
    engine: QueryEngine,
    owner: AppStateLifecycleIdentity,
    lease: DeferredSessionLeaseWitness,
    facts: Option<ThreadRunFacts>,
    goal: Option<Input>,
}

impl Resident {
    fn current(&self, workspace: &QueryEngine) -> bool {
        self.owner.try_matches(&self.engine.state) == Some(true)
            && self.engine.is_independent_discovery_session()
            && self.engine.state.cwd() == workspace.state.cwd()
            && self.engine.client_storage_root() == workspace.client_storage_root()
            && self
                .lease
                .verify_target(&self.engine.session_lease_target())
                .is_ok()
    }

    fn directory_row(&self, id: &str, workspace: &QueryEngine) -> Option<AgentMessageTarget> {
        if !self.current(workspace) {
            return None;
        }
        let thread =
            thread_metadata::thread_snapshot_with_metadata_policy(&self.engine, false, true)
                .ok()
                .and_then(|entry| serde_json::from_value::<Thread>(entry).ok());
        if thread.as_ref().is_some_and(|thread| thread.id != id) {
            return None;
        }
        let facts = self.facts.as_ref();
        Some(AgentMessageTarget {
            thread_id: id.to_owned(),
            address: None,
            title: thread.as_ref().and_then(|thread| thread.title.clone()),
            status: facts.map_or(ThreadStatus::Unknown, ThreadRunFacts::state),
            active_turn_id: None,
            presence: AgentMessageTargetPresence::Resident,
            run_summary: facts.map(|facts| AgentMessageTargetRunSummary::from(&facts.summary())),
            last_turn: None,
            archived_at: thread
                .as_ref()
                .and_then(|thread| thread.archived_at.clone()),
            last_history_update_at_ms: thread
                .as_ref()
                .and_then(|thread| chrono::DateTime::parse_from_rfc3339(&thread.updated_at).ok())
                .and_then(|time| u64::try_from(time.timestamp_millis()).ok()),
            allowed_modes: Vec::new(),
        })
    }
}

pub(in crate::app_server) struct Capture {
    engine: QueryEngine,
    history_directory: Option<PathBuf>,
    residents: HashMap<String, Resident>,
    excluded: HashSet<String>,
    goal_workspace: Option<StateSnapshot>,
}

pub(in crate::app_server) struct Observation {
    pub items: Vec<TaskBoardItem>,
    pub partial: bool,
    pub observed_at_ms: u64,
}

pub(in crate::app_server) struct ReadScope<'a> {
    pub request: &'a TaskBoardRequest,
    pub workspace: Option<&'a TaskBoardWorkspace>,
    /// Exclude the caller only when the full private route identifies this workspace.
    pub excluded_source: Option<&'a str>,
    pub only_thread_id: Option<&'a str>,
    pub account_principal: Option<&'a str>,
    pub binding: &'a str,
    pub directory: &'a Mutex<SessionDirectory>,
    pub verify: &'a (dyn Fn() -> Result<()> + Send + Sync),
    pub cancel: &'a CancellationToken,
}

impl Capture {
    /// Capture live owners on the original manager loop. I/O happens on the
    /// connection's blocking read workers.
    pub(in crate::app_server) fn new(
        engine: &QueryEngine,
        history_directory: Option<PathBuf>,
        manager: &ThreadManager,
    ) -> Result<Self> {
        let engines = manager.resident_engines();
        ensure!(engines.len() <= MAX_RESIDENTS, "task_board_resident_limit");
        let workspace = engine.state.cwd();
        let storage = engine.client_storage_root();
        let mut residents = HashMap::new();
        let mut excluded = HashSet::new();
        for owned in engines {
            let id = owned.session_id();
            let eligible = !manager.is_ephemeral(&id)
                && owned.is_independent_discovery_session()
                && owned.state.cwd() == workspace
                && owned.client_storage_root() == storage;
            let hold = eligible
                .then(|| {
                    Some((
                        owned.state.try_inspection_lifecycle_identity()?,
                        manager
                            .lease(&id)?
                            .deferred_witness(&owned.session_lease_target())?,
                    ))
                })
                .flatten();
            if let Some((owner, lease)) = hold {
                residents.insert(
                    id.clone(),
                    Resident {
                        engine: owned,
                        owner,
                        lease,
                        facts: manager.thread_run_facts(&id),
                        goal: history_directory.as_deref().and_then(|history| {
                            thread_goal_status_batch_requests::capture_input(&id, history, manager)
                        }),
                    },
                );
            } else {
                excluded.insert(id);
            }
        }
        Ok(Self {
            engine: engine.clone(),
            history_directory,
            residents,
            excluded,
            goal_workspace: StateSnapshot::capture(&engine.state),
        })
    }

    pub(in crate::app_server) fn observe(&self, scope: ReadScope<'_>) -> Result<Observation> {
        let deadline = Instant::now() + OBSERVATION_BUDGET;
        let check = || {
            ensure!(!scope.cancel.is_cancelled(), "task_board_cancelled");
            (scope.verify)()
        };
        check()?;
        let storage = self.engine.client_storage_root();
        let view = DirectorySourceView::from_host(
            &self.engine.state.cwd(),
            &storage,
            self.history_directory.as_deref(),
            scope.binding,
            &check,
        )?;
        let mut excluded = self.excluded.clone();
        if let Some(source) = scope.excluded_source {
            excluded.insert(source.to_owned());
        }
        let ids = self.residents.keys().cloned().collect::<Vec<_>>();
        let query = SessionDiscoveryQuery {
            limit: Some(TASK_BOARD_MAX_ROWS_PER_WORKSPACE),
            query: scope.only_thread_id.map(str::to_owned),
            ..Default::default()
        };
        let page = scope
            .directory
            .try_lock()
            .map_err(|_| anyhow::anyhow!("task_board_directory_busy"))?
            .page_view_query(&view, None, &ids, &excluded, &query, |entry, _history| {
                check()?;
                if Instant::now() >= deadline {
                    return Ok(None);
                }
                Ok(match entry {
                    DirectoryEntry::Historical(row)
                        if scope.only_thread_id.is_none_or(|id| id == row.thread_id) =>
                    {
                        Some(row.as_ref().clone())
                    }
                    DirectoryEntry::Resident(id)
                        if scope.only_thread_id.is_none_or(|only| only == id) =>
                    {
                        self.residents
                            .get(id)
                            .and_then(|resident| resident.directory_row(id, &self.engine))
                    }
                    _ => None,
                })
            })?;
        let mut partial = page.next_cursor.is_some()
            || page.completeness != AgentMessageDiscoveryCompleteness::Complete
            || page.coverage != AgentMessageDiscoveryCoverage::WorkspaceHistory;
        let visible = page
            .targets
            .iter()
            .map(|row| row.thread_id.clone())
            .collect();
        let (works, work_partial) = if Instant::now() < deadline {
            continuous_work_read::observe_board_work(
                &self.engine,
                scope.account_principal,
                &visible,
                &|| {
                    check()?;
                    ensure!(Instant::now() < deadline, "task_board_observation_budget");
                    Ok(())
                },
            )
            .unwrap_or_else(|_| (Vec::new(), true))
        } else {
            (Vec::new(), true)
        };
        partial |= work_partial;
        let mut work_by_thread: HashMap<_, Vec<_>> = HashMap::new();
        for work in &works {
            work_by_thread
                .entry(work.thread_id.as_str())
                .or_default()
                .push(work);
        }
        let mut items = Vec::new();
        for mut row in page.targets {
            check()?;
            if Instant::now() >= deadline {
                partial = true;
                break;
            }
            if row.presence == AgentMessageTargetPresence::Resident
                && !self
                    .residents
                    .get(&row.thread_id)
                    .is_some_and(|resident| resident.current(&self.engine))
            {
                partial = true;
                continue;
            }
            row.address = scope.workspace.map(|workspace| SessionAddressV1 {
                target_id: workspace.target_id.clone(),
                workspace_id: workspace.workspace_id.clone(),
                thread_id: row.thread_id.clone(),
            });
            let goal = self.goal(&row, scope.cancel, deadline);
            let row_items = if let Some(works) = work_by_thread.get(row.thread_id.as_str()) {
                works
                    .iter()
                    .map(|work| projection::item(&row, goal.clone(), Some(work), work_partial))
                    .collect::<Vec<_>>()
            } else {
                vec![projection::item(&row, goal, None, work_partial)]
            };
            for item in row_items {
                if item.validate().is_err() {
                    partial = true;
                } else if scope.request.matches(&item) {
                    items.push(item);
                } else if item.updated_at_ms.is_none()
                    && (scope.request.updated_from_ms.is_some()
                        || scope.request.updated_before_ms.is_some())
                {
                    partial = true;
                }
            }
        }
        page.scope.verify_view(&view)?;
        check()?;
        sort_items(&mut items);
        partial |= items.len() > TASK_BOARD_MAX_ROWS_PER_WORKSPACE;
        items.truncate(TASK_BOARD_MAX_ROWS_PER_WORKSPACE);
        Ok(Observation {
            items,
            partial,
            observed_at_ms: chrono::Utc::now().timestamp_millis().max(0) as u64,
        })
    }

    /// Revalidate identities on the page without repeating discovery, Goal or Work reads.
    pub(in crate::app_server) fn verify_rows(
        &self,
        scope: ReadScope<'_>,
        ids: &[String],
    ) -> Result<()> {
        let view = DirectorySourceView::from_host(
            &self.engine.state.cwd(),
            &self.engine.client_storage_root(),
            self.history_directory.as_deref(),
            scope.binding,
            scope.verify,
        )?;
        let directory = scope
            .directory
            .try_lock()
            .map_err(|_| anyhow::anyhow!("task_board_directory_busy"))?;
        for id in ids {
            (scope.verify)()?;
            ensure!(
                scope.excluded_source != Some(id.as_str())
                    && scope.only_thread_id.is_none_or(|only| only == id)
                    && !self.excluded.contains(id),
                "task_board_scope_changed"
            );
            let valid = match self.residents.get(id) {
                Some(resident) => resident.current(&self.engine),
                None => directory
                    .lookup_bound_metadata_view(&view, id, false)?
                    .is_some(),
            };
            ensure!(valid, "task_board_scope_changed");
        }
        view.verify()
    }

    fn goal(
        &self,
        row: &AgentMessageTarget,
        cancel: &CancellationToken,
        deadline: Instant,
    ) -> TaskBoardGoalObservation {
        let Some(workspace) = &self.goal_workspace else {
            return TaskBoardGoalObservation::Unavailable {};
        };
        let observed = if let Some(resident) = self.residents.get(&row.thread_id) {
            resident
                .goal
                .as_ref()
                .and_then(|input| goal_batch::observe_one(workspace, input, cancel, deadline))
        } else {
            self.history_directory.as_deref().and_then(|history| {
                let history_path = candidate_thread_history_path(history, &row.thread_id).ok()?;
                goal_batch::observe_one(
                    workspace,
                    &Input {
                        thread_id: row.thread_id.clone(),
                        history_path,
                        resident: None,
                    },
                    cancel,
                    deadline,
                )
            })
        };
        observed.map_or(TaskBoardGoalObservation::Unavailable {}, |status| {
            TaskBoardGoalObservation::Available { status }
        })
    }
}

pub(super) fn sort_items(items: &mut [TaskBoardItem]) {
    items.sort_by(|left, right| {
        right
            .updated_at_ms
            .cmp(&left.updated_at_ms)
            .then_with(|| left.address.cmp(&right.address))
            .then_with(|| left.thread_id.cmp(&right.thread_id))
            .then_with(|| {
                left.work
                    .as_ref()
                    .map(|work| &work.work_id)
                    .cmp(&right.work.as_ref().map(|work| &work.work_id))
            })
    });
}
