//! Batch the list's small, read-only projection under one namespace snapshot.
//! A single unreadable project cannot erase its neighbours. Never open model
//! sessions, history, attempt payloads or report artifacts to compute counts.
use super::*;
use kcoder_types::team_work::layout::TeamProjectOverviewRun;

#[derive(Debug, Default, PartialEq, Eq)]
pub struct ProjectProgress {
    pub thread_id: String,
    pub work_id: String,
    pub mode: &'static str,
    pub completed: u32,
    pub total: u32,
    pub running: u32,
    pub attention: u32,
    pub active: bool,
    pub updated_at_ms: Option<u64>,
    pub run: Option<TeamProjectOverviewRun>,
}

impl ProjectProgress {
    fn report(&mut self, entry: &Entry) {
        let g = &entry.graph;
        let mut pending = 0;
        for n in &g.nodes {
            let last = g.attempts.iter().rev().find(|a| a.node_id == n.node_id);
            match last.map(|a| a.state) {
                Some(A::Verified) => self.completed += 1,
                Some(A::Reserved | A::Starting | A::Running | A::Reported) => self.running += 1,
                Some(A::Failed | A::Uncertain) => pending += 1,
                _ => {}
            }
        }
        self.active |= g.state == G::Running || entry.slots() > 0;
        if matches!(
            g.state,
            G::Paused | G::WaitingReview | G::Failed | G::NeedsReconciliation
        ) {
            pending = pending.max(1);
        }
        self.attention += pending;
    }

    fn workspace(&mut self, run: &WorkspaceRun, owned: bool) {
        let mut pending = 0;
        for (key, member) in &run.members {
            if run.accepted(key) {
                self.completed += 1;
            } else if matches!(member.state.as_str(), "running" | "submitting") && owned {
                self.running += 1;
                self.active = true;
            } else if matches!(
                member.state.as_str(),
                "failed"
                    | "interrupted"
                    | "unknown"
                    | "expert"
                    | "unavailable"
                    | "running"
                    | "submitting"
            ) || run
                .verification
                .get(key)
                .is_some_and(|item| item.status.rejected())
            {
                pending += 1;
            }
        }
        let scheduling = matches!(run.state.as_str(), "running" | "stopping");
        self.active |= scheduling && owned;
        if (scheduling && !owned) || matches!(run.state.as_str(), "paused" | "blocked" | "unknown")
        {
            pending = pending.max(1);
        }
        self.attention += pending;
    }
}

// This versioned projection is independent of the v2/v3 work ledger.
// Timestamps are presentation hints. A stale or missing hint cannot block
// cancellation, make a draft unopenable, or grant execution permission.
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct ProgressTime {
    owner: String,
    revision: u64,
    request: String,
    updated_at_ms: u64,
}

fn progress_key(entry: &Entry) -> Result<String> {
    hash(&("team-progress-v1", &entry.root, &entry.graph.graph_id))
}

impl ContinuousWorkStore {
    pub(in crate::continuous_work::store) fn save_team_progress(&self, ledger: &TeamLedger) {
        for entry in ledger.graphs.values() {
            let Some(updated_at_ms) = entry.progress_at_ms else {
                continue;
            };
            if !entry.root.work_id.starts_with("team-project-") {
                continue;
            }
            let Ok(owner) = progress_key(entry) else {
                continue;
            };
            let hint = ProgressTime {
                owner,
                updated_at_ms,
                revision: entry.graph.graph_revision,
                request: entry.last.request_id.clone(),
            };
            if let Ok(encoded) = serde_json::to_vec(&hint) {
                // Published under the work lock. A failed main write leaves
                // at most an unmatched revision, ignored below.
                let _ = self.namespace.save_project_control(&hint.owner, &encoded);
            }
        }
    }

    fn report_progress(&self, entry: &Entry) -> Option<u64> {
        let key = progress_key(entry).ok()?;
        let raw = self.namespace.project_control_bytes(&key).ok()??;
        let stamp: ProgressTime = serde_json::from_slice(&raw).ok()?;
        (stamp.owner == key
            && stamp.revision == entry.graph.graph_revision
            && stamp.request == entry.last.request_id)
            .then_some(stamp.updated_at_ms)
    }

    pub fn team_project_overview(
        &self,
        scope: &WorkScope,
        projects: &[(String, String)],
    ) -> Result<Vec<ProjectProgress>> {
        scope.validate_shape().map_err(anyhow::Error::msg)?;
        let mut seen = BTreeSet::new();
        ensure!(
            (1..=32).contains(&projects.len())
                && projects.iter().all(|(thread, work)| valid_id(thread)
                    && valid_id(work)
                    && work.starts_with("team-project-")
                    && seen.insert(work)),
            "team_binding_invalid"
        );
        self.read(|data| {
            let mut items = Vec::with_capacity(projects.len());
            for (thread, work) in projects {
                let root = WorkIdentity {
                    scope: scope.clone(),
                    work_id: work.clone(),
                };
                if let Ok(item) = self.project_progress(data, &root, thread) {
                    items.push(item);
                }
            }
            Ok(items)
        })
    }

    fn project_progress(
        &self,
        data: &StoreData,
        root: &WorkIdentity,
        thread: &str,
    ) -> Result<ProjectProgress> {
        let source = original(data, root, thread)?;
        ensure!(
            source.origin.kind == kcoder_types::continuous_work::WorkOriginKind::Foreground,
            "team_binding_invalid"
        );
        let control = self.runs(root)?;
        let mut row = ProjectProgress {
            thread_id: thread.to_owned(),
            work_id: root.work_id.clone(),
            updated_at_ms: source.presentation.and_then(|v| v.updated_at_ms),
            ..Default::default()
        };
        let mut report = false;
        let mut workspace = false;
        for entry in data
            .team
            .iter()
            .flat_map(|l| l.graphs.values())
            .filter(|e| e.root == *root)
        {
            let graph = &entry.graph;
            ensure!(graph.thread_id == thread, "team_binding_invalid");
            row.total += graph.nodes.len() as u32;
            let progress = control.progress_at_ms.get(&graph.graph_id).copied();
            let report_time = self.report_progress(entry);
            row.updated_at_ms = row.updated_at_ms.max(report_time).max(progress);
            let run = control.runs.get(&graph.graph_id);
            let has_report = graph.state != G::Draft || !graph.attempts.is_empty();
            report |= has_report;
            workspace |= run.is_some();
            // Only one execution contributes counts per graph. If both
            // modes have run, show the latest one and retain any pending review.
            if let Some(run) = run
                && (!has_report
                    || !run.settled()
                    || (progress >= report_time && graph.state != G::Running))
            {
                if run.compatible(graph)? {
                    check_members(graph, run)?;
                } else {
                    let mut projected = run.clone();
                    projected.layout = run.layout_for(&graph.nodes)?;
                    check_members(graph, &projected)?;
                }
                let owned = !run.settled() && self.team_lock(&graph.graph_id)?.is_none();
                if !run.settled() {
                    ensure!(row.run.is_none(), "team_control_invalid");
                    row.run = Some(TeamProjectOverviewRun {
                        graph_id: graph.graph_id.clone(),
                        graph_revision: graph.graph_revision,
                        run_id: run.run_id.clone(),
                        state: run.state.clone(),
                        can_stop: run.state != "stopping" || !owned,
                    });
                }
                row.workspace(run, owned);
                if graph.state == G::WaitingReview {
                    row.attention += 1;
                }
            } else {
                row.report(entry);
            }
        }
        row.attention += control
            .imports
            .values()
            .filter(|i| !i.applied && i.closed.is_none())
            .count() as u32;
        row.mode = match (report, workspace) {
            (true, true) => "mixed",
            (true, false) => "report",
            (false, true) => "workspace",
            (false, false) => "draft",
        };
        Ok(row)
    }
}
