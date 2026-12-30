//! Profile-local team coordination. No process is launched inside a store lock.
//! Only host-verified original bindings may enter this ledger.
mod artifact;
mod capacity;
mod completion;
mod feedback;
mod integration;
pub use integration::TeamIntegrationAction;
mod knowledge;
mod notebook;
mod preparation;
mod project_run;
pub use project_run::{
    ProjectProgress, WorkspaceCheck, WorkspaceCommand, WorkspaceImport, WorkspaceMember,
    WorkspaceRun,
};
mod recovery;
mod scheduling;
mod site;
mod suggestion;
pub use scheduling::{MAX_NODE_ATTEMPTS, TEAM_ATTEMPT_SECONDS, TeamBatch, TeamCandidate};
pub use site::{TeamSiteObservation, TeamSiteRecord};
mod validation;
use super::*;
use kcoder_types::team_work::{
    MAX_ATTEMPTS, TeamAttempt, TeamAttemptState as A, TeamGraph, TeamGraphState as G, TeamNode,
    TeamOperation, TeamReportFailure, TeamUncertainty, valid_id, valid_title, validate_graph,
};
use preparation::{NodePreparation, new_node};
pub(super) use preparation::{SOURCE as PREPARED_SOURCE, attach as attach_prepared};
use uuid::Uuid;

const MAX_GRAPHS_PER_ROOT: usize = 10;
const MAX_GRAPHS: usize = 512;

/// Captured by the host from authenticated residents. Only opaque digests
/// enter the ledger. No credential, endpoint or client-supplied grant does.
#[derive(Default)]
pub struct TeamHostPolicy {
    pub feedback_assignment: Option<kcoder_types::team_work::feedback::TeamFeedbackAssignment>,
    pub feedback_decision: Option<kcoder_types::team_work::feedback::TeamFeedbackDecision>,
    pub limits: Option<kcoder_types::team_work::capacity::TeamLimits>,
    pub independent_review: bool,
    pub report_recovery: bool,
    pub report_strict: Option<bool>,
    /// A pause may cross progress revisions of the same accepted user operation only.
    pub report_basis: Option<String>,
    /// Only the original live report driver may resume its own in-flight readers.
    pub resume_live_reports: bool,
    pub executor_token: Option<String>,
    pub node_executors: BTreeMap<String, String>,
}

// Keep one stop, one site handback and one revoke per possible publication available even when
// the ordinary operation ledger reaches its admission watermark.
pub(super) const fn regular_operation_limit() -> usize {
    MAX_OPERATIONS - MAX_GRAPHS * (2 + kcoder_types::team_work::MAX_NODES)
}
pub(super) fn operation_allowed(count: usize, protective: bool) -> bool {
    count
        < if protective {
            MAX_OPERATIONS
        } else {
            regular_operation_limit()
        }
}

#[derive(Debug, Serialize)]
pub enum TeamCommand {
    Save {
        title: String,
        nodes: Vec<TeamNode>,
        graph_id: Option<String>,
        revision: Option<u64>,
    },
    Start {
        graph_id: String,
        revision: u64,
    },
    Control {
        graph_id: String,
        revision: u64,
        action: String,
    },
    Retry {
        graph_id: String,
        revision: u64,
        node_id: String,
        attempt_id: String,
    },
    Integration {
        graph_id: String,
        revision: u64,
        action: TeamIntegrationAction,
        #[serde(skip)]
        observation: Option<Box<kcoder_types::team_work::integration::TeamIntegrationCandidate>>,
    },
    Site {
        graph_id: String,
        revision: u64,
        node_id: String,
        attempt_id: String,
        worktree_id: String,
        take: bool,
        expected_token: String,
        #[serde(skip)]
        observation: Option<TeamSiteObservation>,
    },
    Knowledge {
        graph_id: String,
        revision: u64,
        result_id: String,
        node_id: String,
        action: String,
    },
    Share {
        graph_id: String,
        revision: u64,
        result_id: String,
        node_id: String,
        attempt_id: String,
        spec: kcoder_types::team_work::library::TeamShareSpec,
    },
    Review {
        graph_id: String,
        revision: u64,
        result_id: String,
        action: String,
    },
}
impl TeamCommand {
    fn safe_without_reviewer(&self) -> bool {
        match self {
            Self::Save { .. } | Self::Site { take: false, .. } => true,
            Self::Control { action, .. } => matches!(action.as_str(), "pause" | "stop"),
            Self::Review { action, .. } => action == "reject",
            Self::Knowledge { action, .. } => action == "revoke",
            _ => false,
        }
    }

    fn target(&self) -> (&'static str, Option<&str>, Option<u64>) {
        let (method, id, rev) = match self {
            Self::Save {
                graph_id, revision, ..
            } => return ("team/plan/save", graph_id.as_deref(), *revision),
            Self::Integration {
                graph_id,
                revision,
                action,
                ..
            } => (action.method(), graph_id, revision),
            Self::Site {
                graph_id,
                revision,
                take,
                ..
            } => (
                if *take {
                    "team/site/take"
                } else {
                    "team/site/return"
                },
                graph_id,
                revision,
            ),
            Self::Start { graph_id, revision } => ("team/start", graph_id, revision),
            Self::Control {
                graph_id, revision, ..
            } => ("team/control", graph_id, revision),
            Self::Retry {
                graph_id, revision, ..
            } => ("team/retry", graph_id, revision),
            Self::Knowledge {
                graph_id, revision, ..
            } => ("team/knowledge/set", graph_id, revision),
            Self::Share {
                graph_id, revision, ..
            } => ("team/library/save", graph_id, revision),
            Self::Review {
                graph_id, revision, ..
            } => ("team/review/record", graph_id, revision),
        };
        (method, Some(id), Some(*rev))
    }
}
#[derive(Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct TeamLedger {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    limits: Option<kcoder_types::team_work::capacity::TeamLimits>,
    // Retain every legacy request digest and the marker for the scoped
    // planning journal. The strict v2/v3 graph schema remains unchanged.
    #[serde(default, skip_serializing_if = "std::collections::BTreeSet::is_empty")]
    suggestions: std::collections::BTreeSet<String>,
    graphs: BTreeMap<String, Entry>,
    operations: BTreeMap<String, Receipt>,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Receipt {
    digest: String,
    operation: TeamOperation,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Entry {
    // An ephemeral dirty flag, never a new field in a legacy v2/v3 entry.
    #[serde(default, skip_serializing)]
    progress_at_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    feedback: Option<kcoder_types::team_work::feedback::TeamFeedbackRecord>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    preparations: BTreeMap<String, NodePreparation>,
    root: WorkIdentity,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    independent_review: bool,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    node_executors: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    sites: Vec<TeamSiteRecord>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    integrations: Vec<kcoder_types::team_work::integration::TeamIntegrationCandidate>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    retention: Option<kcoder_types::team_work::integration::TeamIntegrationRetention>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    meters: BTreeMap<String, kcoder_types::team_work::capacity::TeamRouteMeter>,
    graph: TeamGraph,
    last: TeamOperation,
    // Scope and demand revisions at confirmation, never client assertions.
    basis: BTreeMap<String, String>,
    // Older approvals were limited to the project; never infer a Work
    // completion basis from the state observed after issuing a result.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    root_basis: Option<kcoder_types::continuous_work::ResultBasis>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    schedule: Option<scheduling::Schedule>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    stop_requested: bool,
    owners: BTreeMap<String, ClaimReceipt>,
    // Stopping a local text future cannot reconcile the upstream bill. Keep
    // its original claim fenced without spending a live execution slot forever.
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    locally_ended: BTreeSet<String>,
    proofs: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    knowledge: BTreeMap<String, knowledge::Publication>,
}
impl Entry {
    fn slots(&self) -> usize {
        (self.owners.len() + self.preparing()).saturating_sub(self.locally_ended.len())
    }
    fn preparing(&self) -> usize {
        self.preparations.values().filter(|p| p.active()).count()
    }
}

fn original(data: &StoreData, id: &WorkIdentity, thread: &str) -> Result<WorkRecord> {
    let stored = data
        .works
        .get(&work_key(id)?)
        .context("team_binding_missing")?;
    let work = mutable_record(stored, &id.scope)?;
    ensure!(
        work.identity == *id
            && work.origin.initial_attempt.thread_id == thread
            && stored.bindings.get(thread) == Some(&work.origin.initial_attempt),
        "team_binding_invalid"
    );
    Ok(work)
}
fn source(root: &WorkIdentity, n: &TeamNode) -> Result<WorkIdentity> {
    ensure!(
        n.scope_ref
            .as_ref()
            .is_none_or(|v| v == &root.scope.workspace_id || new_node(n)),
        "team_scope_unavailable"
    );
    ensure!(n.work_id != root.work_id, "team_self_binding");
    Ok(WorkIdentity {
        scope: root.scope.clone(),
        work_id: n.work_id.clone(),
    })
}
fn demands(
    data: &StoreData,
    root: &WorkIdentity,
    thread: &str,
    nodes: &[TeamNode],
) -> Result<BTreeMap<String, String>> {
    validate_graph(nodes).map_err(anyhow::Error::msg)?;
    let mut map = BTreeMap::new();
    let mut threads = std::collections::BTreeSet::new();
    for (id, t) in std::iter::once((root.clone(), thread)).chain(nodes.iter().map(|n| {
        (
            WorkIdentity {
                scope: root.scope.clone(),
                work_id: n.work_id.clone(),
            },
            n.source_thread_id.as_str(),
        )
    })) {
        ensure!(threads.insert(t), "team_duplicate_thread");
        if let Some(node) = nodes
            .iter()
            .find(|n| n.source_thread_id == t && new_node(n))
            && !data.works.contains_key(&work_key(&id)?)
        {
            ensure!(
                map.insert(id.work_id, preparation::demand(root, node)?)
                    .is_none(),
                "team_duplicate_work"
            );
            continue;
        }
        let work = original(data, &id, t)?;
        let rev = &work.revision;
        let value = hash(&(
            &work.origin,
            rev.requirements_revision,
            rev.accepted_input_sequence,
            rev.control_epoch,
        ))?;
        ensure!(
            map.insert(id.work_id, value).is_none(),
            "team_duplicate_work"
        );
    }
    for n in nodes {
        source(root, n)?;
    }
    Ok(map)
}

impl TeamLedger {
    fn requires_independent_review(&self, root: &WorkIdentity) -> bool {
        self.graphs
            .values()
            .any(|e| e.independent_review && e.root == *root)
    }

    fn check_dispatch(&self, root: &WorkIdentity) -> Result<()> {
        ensure!(
            !self.requires_independent_review(root),
            "team_independent_review_required"
        );
        Ok(())
    }

    pub(super) fn validate(&self, data: &StoreData) -> Result<()> {
        ensure!(
            self.limits.as_ref().is_none_or(|q| q.valid()),
            "team_capacity_invalid"
        );
        ensure!(
            self.graphs.len() <= MAX_GRAPHS
                && self.operations.len() <= MAX_OPERATIONS
                && self.suggestions.len() <= 256
                && self.suggestions.iter().all(|v| validation::digest(v)),
            "team_capacity"
        );
        let mut active_work = BTreeSet::new();
        for (key, e) in &self.graphs {
            feedback::validate(e, self)?;
            knowledge::validate(e, self)?;
            site::validate(e, self)?;
            integration::validate(e, self)?;
            ensure!(
                e.meters.iter().all(|(id, meter)| meter.valid()
                    && id == &meter.attempt_id
                    && e.graph.attempts.iter().any(|a| &a.attempt_id == id
                        && a.state == A::Verified
                        && a.execution.is_none())),
                "team_meter_invalid"
            );
            if let Some(schedule) = &e.schedule {
                schedule.validate(&e.graph)?;
            }
            if e.stop_requested {
                ensure!(
                    matches!(e.graph.state, G::Stopped | G::NeedsReconciliation),
                    "team_stop_invalid"
                );
            }
            e.root.validate_shape().map_err(anyhow::Error::msg)?;
            let g = &e.graph;
            ensure!(
                key == &g.graph_id
                    && valid_id(key)
                    && g.work_id == e.root.work_id
                    && valid_title(&g.title)
                    && g.graph_revision > 0
                    && g.attempts.len() <= MAX_ATTEMPTS
                    && e.last.graph_id == *key,
                "team_invalid"
            );
            validate_graph(&g.nodes).map_err(anyhow::Error::msg)?;
            for (key, prep) in &e.preparations {
                let n = g
                    .nodes
                    .iter()
                    .find(|n| n.node_id == *key)
                    .context("team_node_missing")?;
                prep.check(&e.root, g, n)?;
            }
            validation::check_entry(data, e, &mut active_work)?;
            ensure!(
                e.locally_ended.iter().all(|id| g
                    .attempts
                    .iter()
                    .any(|a| a.attempt_id == *id && a.state == A::Uncertain)),
                "team_invalid_local_receipt"
            );
            ensure!(
                self.operations
                    .get(&hash(&(&e.root, &e.last.method, &e.last.request_id))?)
                    .is_some_and(|r| r.operation == e.last),
                "team_operation_invalid"
            );
            let mut seen = std::collections::BTreeSet::new();
            for a in &g.attempts {
                ensure!(
                    seen.insert(&a.attempt_id)
                        && valid_id(&a.attempt_id)
                        && a.generation > 0
                        && g.nodes.iter().any(|n| n.node_id == a.node_id),
                    "team_attempt_invalid"
                );
            }
            ensure!(
                e.owners
                    .keys()
                    .chain(e.proofs.keys())
                    .all(|k| seen.contains(k)),
                "team_orphan"
            );
        }
        for (key, r) in &self.operations {
            let op = &r.operation;
            let entry = self
                .graphs
                .get(&op.graph_id)
                .context("team_graph_missing")?;
            feedback::validate_receipt(entry, op)?;
            ensure!(
                *key == hash(&(&entry.root, &op.method, &op.request_id))?
                    && validation::digest(&r.digest)
                    && atom(&op.request_id)
                    && op.state == "accepted"
                    && matches!(
                        op.method.as_str(),
                        "team/plan/save"
                            | "team/feedback/assign"
                            | "team/feedback/review"
                            | "team/start"
                            | "team/control"
                            | "team/retry"
                            | "team/review/record"
                            | "team/knowledge/set"
                            | "team/library/save"
                            | "team/site/take"
                            | "team/site/return"
                            | "team/integration/check"
                            | "team/integration/feedback"
                            | "team/integration/accept"
                            | "team/integration/retain"
                    ),
                "team_operation_invalid"
            );
        }
        Ok(())
    }
    fn get(&self, root: &WorkIdentity, id: &str) -> Result<&Entry> {
        self.graphs
            .get(id)
            .filter(|e| &e.root == root)
            .context("team_graph_missing")
    }
}
fn bump(g: &mut TeamGraph, progress: &mut Option<u64>) -> Result<()> {
    *progress = Some(crate::now_millis());
    g.graph_revision = next(g.graph_revision)?;
    Ok(())
}

impl ContinuousWorkStore {
    pub fn team_list(&self, root: &WorkIdentity, thread: &str) -> Result<Vec<TeamGraph>> {
        self.team_list_projected(root, thread, false)
    }
    pub fn team_list_projected(
        &self,
        root: &WorkIdentity,
        thread: &str,
        recovery: bool,
    ) -> Result<Vec<TeamGraph>> {
        self.read(|d| {
            original(d, root, thread)?;
            d.team
                .iter()
                .flat_map(|l| l.graphs.values())
                .filter(|e| e.root == *root && e.graph.thread_id == thread)
                .map(|e| self.report_projection(e, recovery))
                .collect()
        })
    }
    pub fn team_read(
        &self,
        root: &WorkIdentity,
        thread: &str,
        id: &str,
    ) -> Result<(TeamGraph, TeamOperation)> {
        self.team_read_projected(root, thread, id, false)
    }
    pub fn team_read_projected(
        &self,
        root: &WorkIdentity,
        thread: &str,
        id: &str,
        recovery: bool,
    ) -> Result<(TeamGraph, TeamOperation)> {
        self.read(|d| {
            original(d, root, thread)?;
            let e = d
                .team
                .as_ref()
                .context("team_graph_missing")?
                .get(root, id)?;
            Ok((self.report_projection(e, recovery)?, e.last.clone()))
        })
    }
    pub fn team_operation(
        &self,
        root: &WorkIdentity,
        thread: &str,
        method: &str,
        request: &str,
    ) -> Result<Option<TeamOperation>> {
        self.read(|d| {
            original(d, root, thread)?;
            let key = hash(&(root, method, request))?;
            Ok(d.team
                .as_ref()
                .and_then(|l| l.operations.get(&key))
                .map(|r| r.operation.clone()))
        })
    }
    /// The pilot host must authenticate all original threads before this call.
    /// The first successful save opts its dedicated profile into the v2 envelope.
    #[cfg(test)]
    pub fn team_command(
        &self,
        root: &WorkIdentity,
        thread: &str,
        request: &str,
        cmd: TeamCommand,
    ) -> Result<(TeamGraph, TeamOperation)> {
        self.team_apply(root, thread, request, cmd)
            .map(|(g, o, _)| (g, o))
    }

    #[cfg(test)]
    pub fn team_apply(
        &self,
        root: &WorkIdentity,
        thread: &str,
        request: &str,
        cmd: TeamCommand,
    ) -> Result<(TeamGraph, TeamOperation, bool)> {
        let mut policy = TeamHostPolicy::default();
        if let (_, Some(id), _) = cmd.target() {
            let g = self.team_read(root, thread, id)?.0;
            policy.node_executors = g
                .nodes
                .iter()
                .map(|n| (n.node_id.clone(), "0".repeat(64)))
                .collect();
        }
        self.team_apply_with_policy(root, thread, request, cmd, policy)
    }

    /// The boolean is true exactly for the first commit of this request.
    /// The authenticated host supplies the policy, never the RPC caller.
    pub fn team_apply_with_policy(
        &self,
        root: &WorkIdentity,
        thread: &str,
        request: &str,
        cmd: TeamCommand,
        policy: TeamHostPolicy,
    ) -> Result<(TeamGraph, TeamOperation, bool)> {
        ensure!(atom(request), "invalid_request");
        let (method, graph_id, revision) = cmd.target();
        ensure!(graph_id.is_some() == revision.is_some(), "stale_revision");
        let digest = if let Some(token) = &policy.executor_token {
            ensure!(validation::digest(token), "team_executor_changed");
            hash(&(root, thread, &cmd, token))?
        } else {
            hash(&(root, thread, &cmd))?
        };
        // Keep legacy request digests stable. Opting into new failure
        // semantics under an already committed request ID is a conflict.
        let digest = if policy.report_recovery {
            hash(&("team-report-recovery-v1", digest))?
        } else {
            digest
        };
        let digest = if let Some(strict) = policy.report_strict {
            ensure!(
                self.studio_projects
                    && root.work_id.starts_with("team-project-")
                    && (!strict || policy.report_recovery),
                "team_control_invalid"
            );
            hash(&("team-report-policy-v1", digest, strict))?
        } else {
            digest
        };
        let digest = if let Some(basis) = &policy.report_basis {
            ensure!(
                self.studio_projects
                    && root.work_id.starts_with("team-project-")
                    && matches!(&cmd, TeamCommand::Control {action,..} if action == "pause")
                    && validation::digest(basis),
                "team_control_invalid"
            );
            hash(&("report-pause-v1", digest, basis))?
        } else {
            digest
        };
        let (method, digest) = feedback::identify(&policy, &cmd, method, digest)?;
        let key = hash(&(root, method, request))?;
        self.update(|data| {
            original(data, root, thread)?;
            let mut ledger = data.team.take().unwrap_or_default();
            if let Some(r) = ledger.operations.get(&key) {
                ensure!(r.digest == digest, "request_conflict");
                let graph = ledger.get(root, &r.operation.graph_id)?.graph.clone();
                return Ok(((graph, r.operation.clone(), false), false));
            }
            self.check_project_control(root, &cmd, &ledger)?;
            // This pilot authenticates one account only. Reopening, editing
            // or duplicating its draft must not erase a dual-review policy.
            let independent_review =
                policy.independent_review || ledger.requires_independent_review(root);
            ensure!(
                !independent_review || cmd.safe_without_reviewer(),
                "team_independent_review_required"
            );
            // Large v1 profiles are not candidates for automatic pilot adoption.
            // Recovery, shutdown and existing receipts must remain available.
            if !self.studio_projects
                && data.version != 3
                && matches!(&cmd, TeamCommand::Save { .. } | TeamCommand::Start { .. })
            {
                ensure!(data.works.len() <= 512, "pilot_profile_too_large");
            }
            let protective = matches!(&cmd, TeamCommand::Site { take: false, .. })
                || matches!(&cmd, TeamCommand::Control{action,..} if action=="stop")
                || matches!(&cmd,TeamCommand::Knowledge{action,..} if action=="revoke");
            ensure!(
                operation_allowed(ledger.operations.len(), protective),
                "team_capacity"
            );
            let id = graph_id
                .map(str::to_owned)
                .unwrap_or_else(|| Uuid::new_v4().simple().to_string());
            let op = TeamOperation {
                request_id: request.into(),
                method: method.into(),
                graph_id: id.clone(),
                state: "accepted".into(),
            };
            if let Some(rev) = revision {
                let old = ledger.get(root, &id)?;
                if let Some(basis) = &policy.report_basis {
                    let last = &old.last;
                    ensure!(
                        rev > 0
                            && rev <= old.graph.graph_revision
                            && old.graph.state == G::Running
                            && last.state == "accepted"
                            && matches!(
                                last.method.as_str(),
                                "team/start" | "team/control" | "team/retry"
                            )
                            && *basis == hash(&(&id, &last.method, &last.request_id))?,
                        "stale_revision"
                    );
                } else {
                    ensure!(rev == old.graph.graph_revision, "stale_revision");
                }
            }
            if let TeamCommand::Save { title, nodes, .. } = &cmd {
                let feedback = feedback::new_record(
                    &ledger,
                    root,
                    request,
                    policy.feedback_assignment.as_ref(),
                    title,
                    nodes,
                )?;
                super::check_team_write_domains(data)?;
                ensure!(valid_title(title), "invalid_title");
                let snapshot = demands(data, root, thread, nodes)?;
                for n in nodes.iter().filter(|n| new_node(n)) {
                    preparation::check_empty(data, root, n)?;
                }
                if graph_id.is_some() {
                    ensure!(
                        ledger.get(root, &id)?.graph.state == G::Draft
                            && ledger.get(root, &id)?.feedback.is_none(),
                        "graph_frozen"
                    );
                } else {
                    ensure!(
                        ledger.graphs.values().filter(|e| e.root == *root).count()
                            < MAX_GRAPHS_PER_ROOT,
                        "team_capacity"
                    );
                }
                let graph = TeamGraph {
                    graph_id: id.clone(),
                    graph_revision: revision
                        .unwrap_or(0)
                        .checked_add(1)
                        .context("stale_revision")?,
                    thread_id: thread.into(),
                    work_id: root.work_id.clone(),
                    title: title.clone(),
                    nodes: nodes.clone(),
                    state: G::Draft,
                    attempts: vec![],
                    result_id: None,
                    strict: None,
                    stop_requested: None,
                };
                // Bind the preparation to the saved version. A request replay
                // must never recreate it from a newer view of the source.
                let preparations = nodes
                    .iter()
                    .filter(|node| new_node(node))
                    .map(|node| {
                        Ok((
                            node.node_id.clone(),
                            NodePreparation::new(root, &graph, node)?,
                        ))
                    })
                    .collect::<Result<BTreeMap<_, _>>>()?;
                ledger.graphs.insert(
                    id.clone(),
                    Entry {
                        progress_at_ms: Some(crate::now_millis()),
                        feedback,
                        preparations,
                        sites: Vec::new(),
                        integrations: Vec::new(),
                        retention: None,
                        meters: BTreeMap::new(),
                        root: root.clone(),
                        independent_review,
                        node_executors: BTreeMap::new(),
                        graph,
                        last: op.clone(),
                        basis: snapshot,
                        root_basis: None,
                        schedule: None,
                        stop_requested: false,
                        owners: BTreeMap::new(),
                        locally_ended: BTreeSet::new(),
                        proofs: BTreeMap::new(),
                        knowledge: BTreeMap::new(),
                    },
                );
            }
            if matches!(&cmd, TeamCommand::Start { .. } | TeamCommand::Retry { .. })
                || matches!(&cmd,TeamCommand::Control{action,..} if action=="resume")
            {
                capacity::bind(&mut ledger, root, &id, policy.limits.as_ref())?;
            }
            let mut entry = ledger.graphs.remove(&id).context("team_graph_missing")?;
            ensure!(
                entry.feedback.is_none() || !matches!(&cmd, TeamCommand::Integration { .. }),
                "feedback_wrong_workflow"
            );
            let inactive = entry.owners.is_empty() && entry.preparing() == 0;
            let g = &mut entry.graph;
            let live_resume = policy.resume_live_reports
                && matches!(&cmd, TeamCommand::Control { action, .. } if action == "resume")
                && g.state == G::Paused
                && !entry.stop_requested
                && g.attempts.iter().all(|a| a.state != A::Uncertain);
            if matches!(&cmd, TeamCommand::Retry { .. })
                || matches!(&cmd,TeamCommand::Control{action,..} if action=="resume")
            {
                ensure!(
                    g.strict.unwrap_or(false) == policy.report_strict.unwrap_or(false),
                    "team_control_invalid"
                );
                // Restoring an old receipt never gets here. Unpinned older
                // runs remain inspectable but cannot authorize a new call.
                ensure!(
                    !entry.node_executors.is_empty()
                        && entry.node_executors == policy.node_executors,
                    "team_executor_changed"
                );
            }
            let protective = matches!(&cmd, TeamCommand::Site { take: false, .. })
                || matches!(&cmd,TeamCommand::Control{action,..} if action=="stop")
                || matches!(&cmd,TeamCommand::Knowledge{action,..} if action=="revoke");
            ensure!(!site::held(&entry.sites) || protective, "team_site_held");
            if !entry.integrations.is_empty() {
                ensure!(
                    matches!(
                        &cmd,
                        TeamCommand::Integration { .. }
                            | TeamCommand::Knowledge { .. }
                            | TeamCommand::Share { .. }
                    ) || matches!(&cmd,TeamCommand::Review{action,..} if action=="reject")
                        || protective,
                    "team_integration_blocked"
                );
            }
            let basis = if protective || matches!(&cmd, TeamCommand::Save { .. }) {
                BTreeMap::new()
            } else {
                demands(data, root, thread, &g.nodes)?
            };
            if matches!(
                &cmd,
                TeamCommand::Start { .. }
                    | TeamCommand::Retry { .. }
                    | TeamCommand::Review { .. }
                    | TeamCommand::Integration { .. }
                    | TeamCommand::Share { .. }
            ) || matches!(&cmd,TeamCommand::Control{action,..} if action=="resume")
                || matches!(&cmd,TeamCommand::Knowledge{action,..} if action=="publish")
            {
                validation::ready_with_claims(
                    data,
                    root,
                    g,
                    matches!(
                        &cmd,
                        TeamCommand::Review { .. }
                            | TeamCommand::Knowledge { .. }
                            | TeamCommand::Integration { .. }
                            | TeamCommand::Share { .. }
                    ),
                    live_resume.then_some(&entry.owners),
                )?;
            }
            match &cmd {
                TeamCommand::Save { .. } => {}
                TeamCommand::Integration {
                    action,
                    observation,
                    ..
                } => {
                    ensure!(inactive && entry.basis == basis, "stale_review");
                    integration::apply(
                        g,
                        &mut entry.integrations,
                        &mut entry.retention,
                        request,
                        action,
                        observation.as_deref(),
                    )?;
                }
                TeamCommand::Site { take, .. } => {
                    ensure!(
                        inactive && (!*take || entry.basis == basis),
                        "team_site_unavailable"
                    );
                    site::transition(g, &mut entry.sites, request, &cmd)?;
                }
                TeamCommand::Start { .. } => {
                    ensure!(g.state == G::Draft, "graph_frozen");
                    g.strict = policy.report_strict.filter(|value| *value);
                    ensure!(
                        validation::pinned(g, &policy.node_executors),
                        "team_executor_changed"
                    );
                    entry.node_executors = policy.node_executors;
                    // Legacy drafts without a snapshot remain editable. They
                    // require an explicit save to authorize the current inputs.
                    ensure!(entry.basis == basis, "stale_draft");
                    entry.root_basis = Some(super::results::current_basis(&original(
                        data, root, thread,
                    )?));
                    ensure!(
                        !ledger.graphs.values().any(|e| e.root.scope == root.scope
                            && (site::held(&e.sites)
                                || !matches!(e.graph.state, G::Draft | G::Stopped | G::Completed))
                            && (e.root == *root
                                || e.graph.nodes.iter().any(|n| basis.contains_key(&n.work_id))
                                || basis.contains_key(&e.root.work_id))),
                        "team_work_busy"
                    );
                    for n in g.nodes.iter().filter(|n| new_node(n)) {
                        preparation::check_empty(data, root, n)?;
                        ensure!(
                            !ledger.graphs.values().any(|e| e.root.scope == root.scope
                                && !matches!(e.graph.state, G::Draft | G::Completed | G::Stopped)
                                && e.graph
                                    .nodes
                                    .iter()
                                    .any(|other| other.source_thread_id == n.source_thread_id)),
                            "team_work_busy"
                        );
                        let prep = entry
                            .preparations
                            .get(&n.node_id)
                            .context("team_missing_preparation")?;
                        prep.check(root, g, n)?;
                        ensure!(prep.revision_matches(g.graph_revision), "stale_draft");
                    }
                    g.state = G::Running;
                }
                TeamCommand::Control { action, .. } => {
                    if action == "stop" {
                        ensure!(!entry.stop_requested, "invalid_transition");
                        entry.stop_requested = true;
                    }
                    g.state = match (action.as_str(), g.state) {
                        ("pause", G::Running) => G::Paused,
                        ("resume", G::Paused)
                            if entry.basis == basis && (inactive || live_resume) =>
                        {
                            if g.strict == Some(true) {
                                entry
                                    .schedule
                                    .as_mut()
                                    .context("team_deadline")?
                                    .acknowledge(g);
                            }
                            if g.result_id.is_some() {
                                G::WaitingReview
                            } else {
                                G::Running
                            }
                        }
                        (
                            "stop",
                            G::Running
                            | G::Paused
                            | G::Failed
                            | G::WaitingReview
                            | G::NeedsReconciliation,
                        ) if inactive => G::Stopped,
                        // Stop dispatch durably without inventing a terminal
                        // receipt for the original request or its billing.
                        ("stop", G::Running | G::Paused | G::Failed | G::NeedsReconciliation) => {
                            G::NeedsReconciliation
                        }
                        _ => bail!("invalid_transition"),
                    };
                }
                TeamCommand::Retry {
                    node_id,
                    attempt_id,
                    ..
                } => {
                    ensure!(
                        g.state == G::Failed
                            && entry.basis == basis
                            && inactive
                            && g.attempts.len() < MAX_ATTEMPTS,
                        "invalid_transition"
                    );
                    let a = g
                        .attempts
                        .iter_mut()
                        .rev()
                        .find(|a| a.node_id == *node_id)
                        .context("stale_assignment")?;
                    ensure!(
                        a.attempt_id == *attempt_id
                            && a.state == A::Failed
                            && a.generation < MAX_NODE_ATTEMPTS as u32,
                        "stale_assignment"
                    );
                    a.state = A::Superseded;
                    g.state = G::Running;
                }
                TeamCommand::Share { .. } => {
                    ensure!(entry.basis == basis && inactive, "stale_review");
                    knowledge::share(&mut entry.knowledge, root, g, &cmd, request)?;
                }
                TeamCommand::Knowledge {
                    result_id,
                    node_id,
                    action,
                    ..
                } => {
                    ensure!(action == "revoke" || entry.basis == basis, "stale_review");
                    knowledge::apply(&mut entry.knowledge, root, g, node_id, result_id, action)?;
                }
                TeamCommand::Review {
                    result_id, action, ..
                } => {
                    ensure!(
                        g.state == G::WaitingReview
                            && g.result_id.as_ref() == Some(result_id)
                            && entry.basis == basis
                            && inactive,
                        "stale_review"
                    );
                    feedback::review(
                        root,
                        g,
                        entry.feedback.as_mut(),
                        policy.feedback_decision.as_ref(),
                        request,
                        action,
                    )?;
                    g.state = match action.as_str() {
                        "approve" => G::Completed,
                        "approve_and_complete" => {
                            completion::complete_root(
                                data,
                                root,
                                g,
                                entry.root_basis.as_ref(),
                                result_id,
                            )
                            .context("team_completion_blocked")?;
                            G::Completed
                        }
                        "reject" => G::Stopped,
                        _ => bail!("invalid_action"),
                    };
                }
            }
            if !matches!(&cmd, TeamCommand::Save { .. }) {
                bump(g, &mut entry.progress_at_ms)?;
            }
            if g.state == G::Running {
                let schedule = entry
                    .schedule
                    .get_or_insert_with(|| scheduling::Schedule::begin(g));
                schedule.restart_window();
                schedule.record_ready(g);
            }
            let result = g.clone();
            entry.last = op.clone();
            ledger.graphs.insert(id, entry);
            ledger.operations.insert(
                key,
                Receipt {
                    digest,
                    operation: op.clone(),
                },
            );
            data.team = Some(ledger);
            if data.version == 1 {
                data.version = 2;
            }
            Ok(((result, op, true), true))
        })
    }
}

impl ContinuousWorkStore {
    #[cfg(test)]
    pub(super) fn team_reserve(
        &self,
        root: &WorkIdentity,
        id: &str,
        slots: usize,
    ) -> Result<Vec<TeamAttempt>> {
        let batch = self.team_prepare_batch(root, id, slots)?;
        self.team_reserve_prepared(batch)
    }

    /// Commit exactly the candidates the host checked. Capacity is recomputed
    /// under the same write lock; a lost slot never authorizes a different node.
    pub fn team_reserve_prepared(&self, batch: TeamBatch) -> Result<Vec<TeamAttempt>> {
        if batch.candidates.is_empty() {
            return Ok(vec![]);
        }
        self.update(|data| {
            let mut ledger = data.team.take().context("team_graph_missing")?;
            let root = &batch.root;
            let id = &batch.graph_id;
            let checked = ledger.get(root, id)?;
            ensure!(
                checked.graph.graph_revision == batch.graph_revision
                    && original(data, root, &checked.graph.thread_id)?
                        .revision
                        .revision
                        == batch.root_revision,
                "stale_revision"
            );
            let next =
                scheduling::select_ready(&ledger, root, id, batch.slots, crate::now_millis())?;
            if !next
                .iter()
                .copied()
                .eq(batch.candidates.iter().map(|item| &item.node))
            {
                return Ok((vec![], false));
            }
            let ordinal = ledger
                .graphs
                .values()
                .map(|e| e.graph.attempts.len() as u64)
                .sum::<u64>()
                + 1;
            let entry = ledger.graphs.get_mut(id).context("team_graph_missing")?;
            let g = &mut entry.graph;
            ensure!(
                entry.basis == demands(data, root, &g.thread_id, &g.nodes)?,
                "stale_revision"
            );
            let mut created = vec![];
            for candidate in batch.candidates {
                let n = candidate.node;
                let attempt_id = candidate.attempt_id;
                if new_node(&n) {
                    preparation::check_empty(data, root, &n)?;
                    let prep = entry
                        .preparations
                        .get_mut(&n.node_id)
                        .context("team_missing_preparation")?;
                    ensure!(
                        prep.attempt.is_none() && prep.binding.is_none(),
                        "stale_assignment"
                    );
                    prep.attempt = Some(attempt_id.clone());
                } else {
                    let work = original(data, &source(root, &n)?, &n.source_thread_id)?;
                    let r = work.revision;
                    ensure!(candidate.revision.as_ref() == Some(&r), "stale_assignment");
                    let (ClaimOutcome::Acquired(claim), true) = Self::claim_in(
                        data,
                        &root.scope,
                        &n.work_id,
                        r.revision,
                        r.control_epoch,
                        &attempt_id,
                        &n.source_thread_id,
                        ClaimTrigger::Automatic,
                    )?
                    else {
                        bail!("team_claim_conflict")
                    };
                    entry.owners.insert(attempt_id.clone(), claim);
                }
                let generation = g.attempts.iter().filter(|a| a.node_id == n.node_id).count() + 1;
                ensure!(
                    generation <= MAX_NODE_ATTEMPTS && g.attempts.len() < MAX_ATTEMPTS,
                    "team_capacity"
                );
                let attempt = TeamAttempt {
                    node_id: n.node_id,
                    attempt_id: attempt_id.clone(),
                    generation: generation as u32,
                    state: A::Reserved,
                    execution: None,
                    uncertainty: None,
                    report_failure: None,
                };
                g.attempts.push(attempt.clone());

                created.push(attempt);
            }
            entry
                .schedule
                .as_mut()
                .context("team_deadline")?
                .grant(ordinal, &created);
            bump(g, &mut entry.progress_at_ms)?;
            data.team = Some(ledger);
            Ok((created, true))
        })
    }

    #[cfg(test)]
    pub fn team_launch(&self, root: &WorkIdentity, id: &str, attempt: &str) -> Result<TeamNode> {
        self.team_launch_bound(root, id, attempt, &"0".repeat(64))
    }

    /// A second caller cannot reuse a reserved attempt's launch permission.
    pub fn team_launch_bound(
        &self,
        root: &WorkIdentity,
        id: &str,
        attempt: &str,
        executor: &str,
    ) -> Result<TeamNode> {
        self.update(|data| {
            let mut ledger = data.team.take().context("team_graph_missing")?;
            ledger.get(root, id)?;
            ledger.check_dispatch(root)?;
            let entry = ledger.graphs.get_mut(id).context("team_graph_missing")?;
            let g = &mut entry.graph;
            ensure!(
                entry
                    .schedule
                    .as_ref()
                    .is_some_and(|s| s.within_window(g, crate::now_millis())),
                "team_deadline"
            );
            ensure!(
                g.state == G::Running
                    && entry.basis == demands(data, root, &g.thread_id, &g.nodes)?,
                "stale_revision"
            );
            let a = g
                .attempts
                .iter_mut()
                .find(|a| a.attempt_id == attempt)
                .context("stale_assignment")?;
            ensure!(a.state == A::Reserved, "stale_assignment");
            ensure!(
                entry
                    .node_executors
                    .get(&a.node_id)
                    .is_some_and(|bound| bound == executor),
                "team_executor_changed"
            );
            let n = g
                .nodes
                .iter()
                .find(|n| n.node_id == a.node_id)
                .context("team_node_missing")?
                .clone();
            if new_node(&n) {
                preparation::check_empty(data, root, &n)?;
                let prep = entry
                    .preparations
                    .get(&n.node_id)
                    .context("team_missing_preparation")?;
                ensure!(
                    prep.active() && prep.attempt.as_deref() == Some(attempt),
                    "stale_assignment"
                );
                a.state = A::Starting;
                bump(g, &mut entry.progress_at_ms)?;
                data.team = Some(ledger);
                return Ok((n, true));
            }
            let stored = data
                .works
                .get(&work_key(&source(root, &n)?)?)
                .context("team_binding_missing")?;
            ensure!(
                stored.active_claim.as_deref() == Some(attempt)
                    && stored.claims.get(attempt) == entry.owners.get(attempt),
                "stale_assignment"
            );
            a.state = A::Running;
            bump(g, &mut entry.progress_at_ms)?;
            data.team = Some(ledger);
            Ok((n, true))
        })
    }

    /// Called by the host after verification and resource shutdown, never an
    /// identity or proof supplied by the client. None means execution failed.
    pub fn team_finish(
        &self,
        root: &WorkIdentity,
        id: &str,
        attempt: &str,
        verified: Option<&str>,
    ) -> Result<TeamGraph> {
        self.team_finish_observed(root, id, attempt, verified, None)
    }

    pub fn team_finish_observed(
        &self,
        root: &WorkIdentity,
        id: &str,
        attempt: &str,
        verified: Option<&str>,
        execution: Option<kcoder_types::team_work::TeamExecution>,
    ) -> Result<TeamGraph> {
        self.team_finish_metered(root, id, attempt, verified, execution, None)
    }

    pub fn team_finish_metered(
        &self,
        root: &WorkIdentity,
        id: &str,
        attempt: &str,
        verified: Option<&str>,
        execution: Option<kcoder_types::team_work::TeamExecution>,
        meter: Option<kcoder_types::team_work::capacity::TeamRouteMeter>,
    ) -> Result<TeamGraph> {
        ensure!(
            meter.as_ref().is_none_or(|m| m.valid()
                && m.attempt_id == attempt
                && execution.is_none()
                && verified.is_some()),
            "team_meter_invalid"
        );
        ensure!(
            execution
                .as_ref()
                .is_none_or(|e| verified.is_some() && e.is_valid()),
            "invalid_execution"
        );
        ensure!(
            verified.is_none_or(|s| !s.trim().is_empty()
                && s.len() <= kcoder_types::team_work::MAX_REPORT_BYTES
                && !s.contains('\0')),
            "invalid_proof"
        );
        self.update(|data| {
            let mut ledger = data.team.take().context("team_graph_missing")?;
            ledger.get(root, id)?;
            let e = ledger.graphs.get_mut(id).context("team_graph_missing")?;
            let g = &mut e.graph;
            let current = demands(data, root, &g.thread_id, &g.nodes)? == e.basis;
            let a = g
                .attempts
                .iter_mut()
                .find(|a| a.attempt_id == attempt)
                .context("stale_assignment")?;
            // A control can arrive between reservation and the launch gate.
            // Only an unstarted reservation is safe to cancel this way.
            if a.state == A::Reserved
                && verified.is_none()
                && (e.stop_requested || matches!(g.state, G::Paused | G::NeedsReconciliation))
            {
                let n = g
                    .nodes
                    .iter()
                    .find(|n| n.node_id == a.node_id)
                    .context("team_node_missing")?;
                if let Some(owner) = e.owners.remove(attempt) {
                    Self::release_claim_in(
                        data,
                        &root.scope,
                        &n.work_id,
                        attempt,
                        owner.owner_epoch,
                        ClaimSettlement::Abandoned,
                    )?;
                } else {
                    let prep = e
                        .preparations
                        .get_mut(&n.node_id)
                        .context("team_missing_preparation")?;
                    ensure!(
                        prep.active() && prep.attempt.as_deref() == Some(attempt),
                        "stale_assignment"
                    );
                    prep.attempt = None;
                }
                let exhausted = a.generation >= MAX_NODE_ATTEMPTS as u32;
                a.state = if g.state != G::Paused || exhausted {
                    A::Cancelled
                } else {
                    A::Superseded
                };
                if exhausted && g.state == G::Paused {
                    g.state = G::Failed;
                }
                if e.stop_requested
                    && e.owners.is_empty()
                    && !e.preparations.values().any(NodePreparation::active)
                {
                    g.state = G::Stopped;
                }
                bump(g, &mut e.progress_at_ms)?;
                let graph = g.clone();
                data.team = Some(ledger);
                return Ok((graph, true));
            }
            // A reserved Studio node can yield only a text report. It has
            // no member Work, native turn or user-input claim to complete.
            let slot_report = self.studio_projects
                && root.work_id.starts_with("team-project-")
                && a.state == A::Starting
                && verified.is_some()
                && execution.is_none()
                && g.nodes
                    .iter()
                    .any(|n| n.node_id == a.node_id && n.is_reserved_member());
            if slot_report {
                let p = e
                    .preparations
                    .get_mut(&a.node_id)
                    .context("team_missing_preparation")?;
                ensure!(
                    p.active()
                        && p.attempt.as_deref() == Some(attempt)
                        && !e.owners.contains_key(attempt),
                    "stale_assignment"
                );
                p.attempt = None;
            } else if let Some(p) = e.preparations.get_mut(&a.node_id)
                && p.active()
                && p.attempt.as_deref() == Some(attempt)
            {
                ensure!(verified.is_none(), "team_missing_binding");
                if a.state == A::Reserved {
                    p.attempt = None;
                    a.state = A::Failed;
                    g.state = G::Failed;
                } else {
                    // Once the native attempt may have started, a failed
                    // response cannot authorize replay or another owner.
                    a.state = A::Uncertain;
                    a.uncertainty = Some(TeamUncertainty::Unknown);
                    g.state = G::NeedsReconciliation;
                }
                bump(g, &mut e.progress_at_ms)?;
                let result = g.clone();
                data.team = Some(ledger);
                return Ok((result, true));
            }
            if !slot_report && !e.owners.contains_key(attempt) {
                ensure!(
                    (a.state == A::Verified
                        && a.execution == execution
                        && e.meters.get(attempt) == meter.as_ref()
                        && e.proofs.get(attempt).map(String::as_str) == verified)
                        || (verified.is_none() && a.state == A::Failed),
                    "stale_assignment"
                );
                return Ok((g.clone(), false));
            }
            ensure!(
                slot_report
                    || a.state == A::Running
                    || (a.state == A::Reserved && verified.is_none()),
                "stale_assignment"
            );
            let n = g
                .nodes
                .iter()
                .find(|n| n.node_id == a.node_id)
                .context("team_node_missing")?;
            if new_node(n) && !slot_report {
                let prepared = e
                    .preparations
                    .get(&n.node_id)
                    .context("team_missing_preparation")?;
                let binding = prepared.binding.as_ref().context("team_missing_binding")?;
                ensure!(
                    prepared.attempt.as_deref() == Some(attempt),
                    "stale_assignment"
                );
                if verified.is_none() {
                    // Transport failure or shutdown after native acceptance can
                    // leave a real request in flight. Do not free the reservation
                    // or issue another turn based on an absent report.
                    a.state = A::Uncertain;
                    a.uncertainty = Some(TeamUncertainty::Unknown);
                    g.state = G::NeedsReconciliation;
                    bump(g, &mut e.progress_at_ms)?;
                    let result = g.clone();
                    data.team = Some(ledger);
                    return Ok((result, true));
                }
                let work = original(data, &source(root, n)?, &n.source_thread_id)?;
                preparation::require_application(data, &work, id, attempt, binding)?;
            }
            // A sibling's lost receipt freezes admission, but cannot erase
            // the observed terminal text of a different, still-owned reader.
            let discard = !current || (g.state == G::NeedsReconciliation && !slot_report);
            let proof = verified.filter(|_| !discard);
            if !slot_report {
                let owner = e.owners.remove(attempt).context("stale_assignment")?;
                Self::release_claim_in(
                    data,
                    &root.scope,
                    &n.work_id,
                    attempt,
                    owner.owner_epoch,
                    if proof.is_some() {
                        ClaimSettlement::Completed
                    } else {
                        ClaimSettlement::Failed
                    },
                )?;
            }
            if discard {
                a.state = A::Cancelled;
                g.state = G::NeedsReconciliation;
            } else if let Some(proof) = proof {
                self.record_team_proof(root, id, a, proof)?;
                e.proofs.insert(attempt.into(), proof.into());
                a.state = A::Verified;
                a.execution = execution;
                if let Some(observation) = meter {
                    e.meters.insert(attempt.into(), observation);
                }
                if g.nodes.iter().all(|n| {
                    g.attempts
                        .iter()
                        .any(|a| a.node_id == n.node_id && a.state == A::Verified)
                }) {
                    self.verify_reports(root, g, &e.proofs, None)?;
                    g.result_id = Some(completion::result_id(
                        g,
                        &e.basis,
                        &e.proofs,
                        e.root_basis.as_ref(),
                        &e.node_executors,
                    )?);
                    if g.state == G::Running {
                        g.state = G::WaitingReview;
                    }
                } else {
                    scheduling::settle_failed_branches(g, e.schedule.as_ref());
                }
            } else {
                a.state = A::Failed;
                g.state = G::Failed;
            }
            if e.stop_requested
                && e.owners.is_empty()
                && !e.preparations.values().any(NodePreparation::active)
            {
                g.state = G::Stopped;
            }
            bump(g, &mut e.progress_at_ms)?;
            if let Some(schedule) = e.schedule.as_mut() {
                schedule.record_ready(g);
            }
            let result = g.clone();
            data.team = Some(ledger);
            Ok((result, true))
        })
    }
}

impl ContinuousWorkStore {
    pub fn team_dependencies(
        &self,
        root: &WorkIdentity,
        id: &str,
        node_id: &str,
    ) -> Result<Vec<(String, String)>> {
        self.read(|d| {
            let ledger = d.team.as_ref().context("team_graph_missing")?;
            let e = ledger.get(root, id)?;
            ledger.check_dispatch(root)?;
            ensure!(
                e.basis == demands(d, root, &e.graph.thread_id, &e.graph.nodes)?,
                "stale_revision"
            );
            let n = e
                .graph
                .nodes
                .iter()
                .find(|n| n.node_id == node_id)
                .context("team_node_missing")?;
            self.verify_reports(root, &e.graph, &e.proofs, Some(&n.depends_on))?;
            n.depends_on
                .iter()
                .map(|dep| {
                    let a = e
                        .graph
                        .attempts
                        .iter()
                        .rev()
                        .find(|a| a.node_id == *dep && a.state == A::Verified)
                        .context("dependency_blocked")?;
                    Ok((
                        dep.clone(),
                        e.proofs
                            .get(&a.attempt_id)
                            .context("team_proof_missing")?
                            .clone(),
                    ))
                })
                .collect()
        })
    }
    pub fn team_outputs(
        &self,
        root: &WorkIdentity,
        graph: &TeamGraph,
    ) -> Result<Vec<(String, String, String)>> {
        self.read(|d| {
            let e = d
                .team
                .as_ref()
                .context("team_graph_missing")?
                .get(root, &graph.graph_id)?;
            ensure!(
                &e.graph == graph
                    && matches!(graph.state, G::WaitingReview | G::Completed)
                    && e.basis == demands(d, root, &graph.thread_id, &graph.nodes)?,
                "stale_review"
            );
            self.verify_reports(root, graph, &e.proofs, None)?;
            graph
                .attempts
                .iter()
                .filter(|a| a.state == A::Verified)
                .map(|a| {
                    Ok((
                        a.node_id.clone(),
                        a.attempt_id.clone(),
                        e.proofs
                            .get(&a.attempt_id)
                            .context("team_proof_missing")?
                            .clone(),
                    ))
                })
                .collect()
        })
    }
}

impl ContinuousWorkStore {
    /// Batch validated native identities in one namespace read. The host
    /// must still prove current history access for every returned record.
    pub fn team_sources(
        &self,
        scope: &WorkScope,
        nodes: &[TeamNode],
    ) -> Result<Vec<Option<WorkRecord>>> {
        ensure!(
            nodes.len() <= MAX_GRAPHS_PER_ROOT * kcoder_types::team_work::MAX_NODES,
            "team_capacity"
        );
        self.read(|d| {
            nodes
                .iter()
                .map(|n| {
                    let id = WorkIdentity {
                        scope: scope.clone(),
                        work_id: n.work_id.clone(),
                    };
                    if new_node(n) && !d.works.contains_key(&work_key(&id)?) {
                        return Ok(None);
                    }
                    original(d, &id, &n.source_thread_id).map(Some)
                })
                .collect()
        })
    }

    /// An interrupted attempt is not a failure receipt. Pin the original
    /// owner and leave the operation unavailable for automatic replay.
    pub fn team_unconfirmed(&self, root: &WorkIdentity, id: &str, attempt: &str) -> Result<()> {
        self.unconfirmed(
            root,
            id,
            attempt,
            false,
            TeamUncertainty::CleanupUnconfirmed,
        )
    }
    #[cfg(test)]
    pub fn team_unconfirmed_locally_ended(
        &self,
        root: &WorkIdentity,
        id: &str,
        attempt: &str,
    ) -> Result<()> {
        self.unconfirmed(root, id, attempt, true, TeamUncertainty::Unknown)
    }
    #[cfg(test)]
    pub(super) fn team_occupied_slots(&self) -> Result<usize> {
        self.read(|d| {
            Ok(d.team
                .iter()
                .flat_map(|l| l.graphs.values())
                .map(Entry::slots)
                .sum())
        })
    }
    pub fn team_interrupted(
        &self,
        root: &WorkIdentity,
        id: &str,
        attempt: &str,
        reason: TeamUncertainty,
    ) -> Result<()> {
        self.unconfirmed(
            root,
            id,
            attempt,
            reason != TeamUncertainty::CleanupUnconfirmed,
            reason,
        )
    }
    fn unconfirmed(
        &self,
        root: &WorkIdentity,
        id: &str,
        attempt: &str,
        ended: bool,
        reason: TeamUncertainty,
    ) -> Result<()> {
        self.update(|d| {
            let ledger = d.team.as_mut().context("team_graph_missing")?;
            ledger.get(root, id)?;
            let e = ledger.graphs.get_mut(id).context("team_graph_missing")?;
            let a = e
                .graph
                .attempts
                .iter_mut()
                .find(|a| a.attempt_id == attempt)
                .context("stale_assignment")?;
            let release = ended && e.locally_ended.insert(attempt.into());
            if a.state == A::Uncertain {
                return Ok(((), release));
            }
            ensure!(
                matches!(a.state, A::Running | A::Reserved | A::Starting),
                "stale_assignment"
            );
            a.state = A::Uncertain;
            a.uncertainty = Some(reason);
            e.graph.state = G::NeedsReconciliation;
            bump(&mut e.graph, &mut e.progress_at_ms)?;
            Ok(((), true))
        })
    }
}
