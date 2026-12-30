//! Read-side admission snapshots and the fair, bounded project queue.
//! Only the host may decide that a resident and its execution policy permit
//! a turn. The store validates the same inputs again when reserving a batch.
use super::*;
use kcoder_types::continuous_work::WorkRevision;
use std::cmp::Reverse;

pub const MAX_TEAM_SLOTS: usize = 4;
pub const TEAM_ATTEMPT_SECONDS: u64 = 300;
pub const MAX_NODE_ATTEMPTS: usize = 3;

/// A user-confirmed run is bounded even while all slots are occupied. An
/// explicit resume grants a new window, never additional attempt generations.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Schedule {
    started_ms: u64,
    last_grant: u64,
    /// Logical revisions, so a wall clock jump cannot reorder peers.
    since: BTreeMap<String, u64>,
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    acknowledged_failures: BTreeSet<String>,
}

impl Schedule {
    pub(super) fn begin(graph: &TeamGraph) -> Self {
        Self {
            started_ms: crate::now_millis(),
            last_grant: 0,
            acknowledged_failures: BTreeSet::new(),
            since: graph
                .nodes
                .iter()
                .filter(|n| n.depends_on.is_empty())
                .map(|n| (n.node_id.clone(), graph.graph_revision))
                .collect(),
        }
    }

    pub(super) fn restart_window(&mut self) {
        self.started_ms = crate::now_millis();
    }

    pub(super) fn acknowledge(&mut self, graph: &TeamGraph) {
        self.acknowledged_failures.extend(
            graph
                .attempts
                .iter()
                .filter(|a| a.state == A::Failed)
                .map(|a| a.attempt_id.clone()),
        );
    }

    pub(super) fn record_ready(&mut self, graph: &TeamGraph) {
        for node in graph.nodes.iter().filter(|node| eligible(graph, node)) {
            self.since
                .entry(node.node_id.clone())
                .or_insert(graph.graph_revision);
        }
    }

    pub(super) fn grant(&mut self, ordinal: u64, created: &[TeamAttempt]) {
        self.last_grant = ordinal;
        for attempt in created {
            self.since.remove(&attempt.node_id);
        }
    }

    pub(super) fn within_window(&self, graph: &TeamGraph, now: u64) -> bool {
        let turns = graph
            .nodes
            .len()
            .saturating_mul(MAX_NODE_ATTEMPTS)
            .min(MAX_ATTEMPTS);
        now.checked_sub(self.started_ms)
            .is_some_and(|elapsed| elapsed < turns as u64 * TEAM_ATTEMPT_SECONDS * 1_000)
    }

    pub(super) fn validate(&self, graph: &TeamGraph) -> Result<()> {
        ensure!(
            graph.state != G::Draft
                && self.acknowledged_failures.iter().all(|id| {
                    graph.strict == Some(true)
                        && graph.attempts.iter().any(|a| {
                            a.attempt_id == *id && matches!(a.state, A::Failed | A::Superseded)
                        })
                })
                && self.started_ms > 0
                && self.last_grant <= (MAX_GRAPHS * MAX_ATTEMPTS) as u64
                && self.since.iter().all(|(id, &v)| v > 0
                    && v <= graph.graph_revision
                    && graph.nodes.iter().any(|n| &n.node_id == id)),
            "team_schedule_invalid"
        );
        Ok(())
    }
}

pub(super) fn eligible(graph: &TeamGraph, node: &TeamNode) -> bool {
    let latest = |key: &str| graph.attempts.iter().rev().find(|a| a.node_id == key);
    latest(&node.node_id)
        .is_none_or(|a| a.state == A::Superseded && a.generation < MAX_NODE_ATTEMPTS as u32)
        && node
            .depends_on
            .iter()
            .all(|dep| latest(dep).is_some_and(|a| a.state == A::Verified))
}

/// A failed predecessor blocks its descendants. Stop scheduling only once
/// independent branches have drained and no eligible work remains.
pub(super) fn settle_failed_branches(graph: &mut TeamGraph, schedule: Option<&Schedule>) {
    if matches!(graph.state, G::Running | G::Paused)
        && graph
            .attempts
            .iter()
            .any(|a| matches!(a.state, A::Failed | A::Cancelled))
        && !graph
            .attempts
            .iter()
            .any(|a| matches!(a.state, A::Reserved | A::Starting | A::Running))
        && !graph.nodes.iter().any(|n| eligible(graph, n))
    {
        graph.state = G::Failed;
    } else if graph.state == G::Running
        && graph.strict == Some(true)
        && graph.attempts.iter().any(|a| {
            a.state == A::Failed
                && schedule.is_none_or(|s| !s.acknowledged_failures.contains(&a.attempt_id))
        })
    {
        graph.state = G::Paused;
    }
}

/// The first candidate of each graph precedes its second candidate of the
/// same priority. A previously served graph yields to an unserved peer.
pub(super) fn select_ready<'a>(
    ledger: &'a TeamLedger,
    root: &WorkIdentity,
    id: &str,
    slots: usize,
    now: u64,
) -> Result<Vec<&'a TeamNode>> {
    let target = ledger.get(root, id)?;
    ledger.check_dispatch(root)?;
    ensure!(target.graph.state == G::Running, "invalid_transition");
    ensure!(
        target
            .schedule
            .as_ref()
            .is_some_and(|s| s.within_window(&target.graph, now)),
        "team_deadline"
    );
    let used = ledger.graphs.values().map(Entry::slots).sum::<usize>();
    let mut allocation = ledger
        .limits
        .as_ref()
        .map(|limits| capacity::Allocation::capture(ledger, root, limits));
    if let Some(current) = &allocation {
        let ready = target
            .graph
            .nodes
            .iter()
            .filter(|n| eligible(&target.graph, n))
            .collect::<Vec<_>>();
        ensure!(
            ready.is_empty() || ready.iter().any(|n| current.reason(id, n) != "budget"),
            "team_budget_exhausted"
        );
    }
    let free = slots.min(MAX_TEAM_SLOTS).saturating_sub(used);
    if free == 0 {
        return Ok(vec![]);
    }
    let protected = ledger
        .graphs
        .values()
        .filter(|e| e.independent_review && e.root.scope == root.scope)
        .map(|e| &e.root.work_id)
        .collect::<BTreeSet<_>>();
    let mut queue = vec![];
    for (key, entry) in &ledger.graphs {
        let g = &entry.graph;
        if g.state != G::Running
            || entry.root.scope != root.scope
            || protected.contains(&entry.root.work_id)
            || g.attempts.len() >= MAX_ATTEMPTS
        {
            continue;
        }
        let Some(schedule) = entry.schedule.as_ref().filter(|s| s.within_window(g, now)) else {
            continue;
        };
        let mut nodes = g
            .nodes
            .iter()
            .filter(|node| eligible(g, node))
            .collect::<Vec<_>>();
        nodes.sort_by_key(|n| {
            (
                Reverse(n.priority.unwrap_or_default()),
                schedule
                    .since
                    .get(&n.node_id)
                    .copied()
                    .unwrap_or(g.graph_revision),
                &n.node_id,
            )
        });
        let mut prior = None;
        let mut position = 0;
        for node in nodes {
            let priority = node.priority.unwrap_or_default();
            if prior != Some(priority) {
                position = 0;
                prior = Some(priority);
            }
            queue.push((
                (Reverse(priority), position, schedule.last_grant, key),
                node,
            ));
            position += 1;
        }
    }
    queue.sort_by_key(|(sort, _)| *sort);
    Ok(queue
        .into_iter()
        .filter(|((_, _, _, key), n)| allocation.as_mut().is_none_or(|q| q.admit(key, n)))
        .take(free)
        .filter_map(|((_, _, _, key), n)| (key == id).then_some(n))
        .collect())
}

/// A preparation is internal to the trusted runtime. There is no RPC that
/// accepts a client-provided reservation or a statement of authority.
pub struct TeamCandidate {
    pub(super) node: TeamNode,
    executor: String,
    pub(super) attempt_id: String,
    pub(super) revision: Option<WorkRevision>,
}

impl TeamCandidate {
    pub fn executor(&self) -> &str {
        &self.executor
    }
    pub fn node(&self) -> &TeamNode {
        &self.node
    }
    pub fn attempt_id(&self) -> &str {
        &self.attempt_id
    }
    pub fn revision(&self) -> Option<&WorkRevision> {
        self.revision.as_ref()
    }
}

pub struct TeamBatch {
    pub(super) root: WorkIdentity,
    pub(super) graph_id: String,
    pub(super) graph_revision: u64,
    pub(super) root_revision: u64,
    pub(super) slots: usize,
    pub(super) candidates: Vec<TeamCandidate>,
    waiting: bool,
}

impl TeamBatch {
    pub fn candidates(&self) -> &[TeamCandidate] {
        &self.candidates
    }
    pub fn graph_revision(&self) -> u64 {
        self.graph_revision
    }
    pub fn waiting(&self) -> bool {
        self.waiting
    }
}

impl ContinuousWorkStore {
    /// Only the native Studio reader has no tool or member-turn authority.
    /// Settle its known invalid terminal output without admitting a retry.
    pub fn team_invalid_report(
        &self,
        root: &WorkIdentity,
        id: &str,
        attempt: &str,
        reason: TeamReportFailure,
        meter: Option<kcoder_types::team_work::capacity::TeamRouteMeter>,
    ) -> Result<TeamGraph> {
        ensure!(
            self.studio_projects && root.work_id.starts_with("team-project-"),
            "scope_mismatch"
        );
        let unsent = reason == TeamReportFailure::AssignmentTooLarge;
        ensure!(
            meter
                .as_ref()
                .is_none_or(|m| !unsent && m.valid() && m.attempt_id == attempt),
            "team_meter_invalid"
        );
        self.update(|data| {
            let mut ledger = data.team.take().context("team_graph_missing")?;
            ledger.get(root, id)?;
            let entry = ledger.graphs.get_mut(id).context("team_graph_missing")?;
            let graph = &mut entry.graph;
            let current = entry.basis == demands(data, root, &graph.thread_id, &graph.nodes)?;
            let a = graph
                .attempts
                .iter_mut()
                .find(|a| a.attempt_id == attempt)
                .context("stale_assignment")?;
            let node = graph
                .nodes
                .iter()
                .find(|n| n.node_id == a.node_id)
                .context("team_node_missing")?;
            let expected = if unsent {
                A::Reserved
            } else if node.is_reserved_member() {
                A::Starting
            } else {
                A::Running
            };
            ensure!(a.state == expected, "stale_assignment");
            if node.is_reserved_member() {
                let preparation = entry
                    .preparations
                    .get_mut(&a.node_id)
                    .context("team_missing_preparation")?;
                ensure!(
                    preparation.active()
                        && preparation.attempt.as_deref() == Some(attempt)
                        && !entry.owners.contains_key(attempt),
                    "stale_assignment"
                );
                preparation.attempt = None;
            } else {
                // Older Studio projects bind an existing reader. A fresh
                // turn publication is a different operation and stays fenced.
                ensure!(!new_node(node), "team_missing_binding");
                let owner = entry.owners.remove(attempt).context("stale_assignment")?;
                Self::release_claim_in(
                    data,
                    &root.scope,
                    &node.work_id,
                    attempt,
                    owner.owner_epoch,
                    ClaimSettlement::Failed,
                )?;
            }
            a.state = A::Failed;
            self.record_team_failure(root, id, a, reason, meter.as_ref())?;
            if !current {
                graph.state = G::NeedsReconciliation;
            }
            if entry.stop_requested
                && entry.owners.is_empty()
                && !entry.preparations.values().any(NodePreparation::active)
            {
                graph.state = G::Stopped;
            }
            settle_failed_branches(graph, entry.schedule.as_ref());
            bump(graph, &mut entry.progress_at_ms)?;
            let result = graph.clone();
            data.team = Some(ledger);
            Ok((result, true))
        })
    }

    pub fn team_prepare_batch(
        &self,
        root: &WorkIdentity,
        id: &str,
        slots: usize,
    ) -> Result<TeamBatch> {
        self.read(|data| {
            let ledger = data.team.as_ref().context("team_graph_missing")?;
            let entry = ledger.get(root, id)?;
            let g = &entry.graph;
            ensure!(
                entry.basis == demands(data, root, &g.thread_id, &g.nodes)?,
                "stale_revision"
            );
            let root_revision = original(data, root, &g.thread_id)?.revision.revision;
            let nodes = select_ready(ledger, root, id, slots, crate::now_millis())?;
            let mut candidates = Vec::with_capacity(nodes.len());
            for node in nodes {
                let revision = if new_node(node) {
                    preparation::check_empty(data, root, node)?;
                    None
                } else {
                    Some(original(data, &source(root, node)?, &node.source_thread_id)?.revision)
                };
                candidates.push(TeamCandidate {
                    node: node.clone(),
                    executor: entry
                        .node_executors
                        .get(&node.node_id)
                        .context("team_executor_changed")?
                        .clone(),
                    attempt_id: format!("r1-{}", Uuid::new_v4().simple()),
                    revision,
                });
            }
            Ok(TeamBatch {
                root: root.clone(),
                graph_id: id.to_owned(),
                graph_revision: g.graph_revision,
                root_revision,
                slots,
                waiting: g.nodes.iter().filter(|n| eligible(g, n)).count() > candidates.len(),
                candidates,
            })
        })
    }

    /// Relinquish an idle run after a failed preflight or an expired window.
    /// Never pause a newer generation, an in-flight job, or a concurrent stop.
    pub fn team_pause_idle(
        &self,
        root: &WorkIdentity,
        id: &str,
        revision: u64,
    ) -> Result<TeamGraph> {
        self.update(|data| {
            let ledger = data.team.as_mut().context("team_graph_missing")?;
            ledger.get(root, id)?;
            let entry = ledger.graphs.get_mut(id).context("team_graph_missing")?;
            ensure!(
                entry.graph.state == G::Running
                    && entry.graph.graph_revision == revision
                    && entry.owners.is_empty()
                    && entry.preparing() == 0,
                "stale_revision"
            );
            entry.graph.state = G::Paused;
            bump(&mut entry.graph, &mut entry.progress_at_ms)?;
            Ok((entry.graph.clone(), true))
        })
    }
}
