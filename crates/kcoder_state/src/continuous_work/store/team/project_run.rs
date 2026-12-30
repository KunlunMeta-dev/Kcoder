//! Workspace dispatch lives outside the legacy graph schema. All decisions use
//! the same namespace transaction as graph changes, never a renderer lease.
use super::*;
mod directories;
mod overview;
use kcoder_types::team_work::layout::TeamWorkspaceLayout;
use kcoder_types::team_work::verification::{TeamCheckStatus as Check, TeamWorkspaceRule};
pub use overview::ProjectProgress;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WorkspaceCheck {
    pub rule: TeamWorkspaceRule,
    pub status: Check,
    pub digest: Option<String>,
    pub evidence_id: Option<String>,
    pub ordinal: Option<u64>,
    pub exit_code: Option<i32>,
}

impl WorkspaceCheck {
    fn verify_record(&self, prior: Option<&Self>) -> Result<()> {
        ensure!(
            self.rule.valid()
                && self.digest.as_deref().is_none_or(validation::digest)
                && self.evidence_id.as_deref().is_none_or(valid_id),
            "team_check_invalid"
        );
        if let Some(old) = prior {
            ensure!(
                old.rule == self.rule
                    && (old.digest.is_none() || old.digest == self.digest)
                    && (old.evidence_id.is_none()
                        || (old.evidence_id == self.evidence_id
                            && old.ordinal == self.ordinal
                            && old.exit_code == self.exit_code))
                    && (!old.status.rejected() || old == self),
                "team_check_changed"
            );
        }
        if self.status == Check::Verified {
            ensure!(
                (self.rule.file.is_none() || self.digest.is_some())
                    && (self.rule.command.is_none()
                        || (self.evidence_id.is_some()
                            && self.ordinal.is_some()
                            && self.exit_code == Some(0))),
                "team_check_unproven"
            );
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WorkspaceMember {
    pub thread_id: String,
    pub turn_id: Option<String>,
    pub state: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WorkspaceRun {
    // A new control decision invalidates an older confirmation even if the
    // run later returns to the same paused state. Old records remain readable.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    control_id: Option<String>,
    pub run_id: String,
    pub graph_revision: u64,
    // A report control or revocation can advance the graph without
    // changing a single member instruction. Pin the execution definition.
    #[serde(default)]
    definition: String,
    pub english: bool,
    pub strict: bool,
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    acknowledged_failures: BTreeSet<String>,
    pub state: String,
    pub members: BTreeMap<String, WorkspaceMember>,
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    pub preparing: BTreeSet<String>,
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    pub waiting_directories: BTreeSet<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub verification: BTreeMap<String, WorkspaceCheck>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub layout: Option<TeamWorkspaceLayout>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub directories: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub verified_checkouts: BTreeMap<String, String>,
}

fn definition(graph: &TeamGraph) -> Result<String> {
    hash(&(
        &graph.thread_id,
        &graph.work_id,
        &graph.graph_id,
        &graph.title,
        &graph.nodes,
    ))
}
impl WorkspaceRun {
    pub fn guarded(&self) -> bool {
        self.control_id.is_some()
    }

    pub fn control_revision(&self) -> Result<String> {
        // Pause/stop are protective actions. A member finishing while the
        // run is active must not make a pause race ordinary progress. While
        // paused, bind confirmation to the precise set of observed results.
        let paused = matches!(self.state.as_str(), "paused" | "unknown");
        hash(&(
            "workspace-control-v1",
            &self.run_id,
            &self.control_id,
            &self.state,
            paused.then_some((&self.members, &self.verification, &self.preparing)),
        ))
    }

    fn compatible(&self, graph: &TeamGraph) -> Result<bool> {
        Ok(self.graph_revision == graph.graph_revision
            || (self.graph_revision < graph.graph_revision
                && self.definition == definition(graph)?))
    }
    pub fn accepted(&self, id: &str) -> bool {
        self.members
            .get(id)
            .is_some_and(|m| m.state == "completed" && m.turn_id.is_some())
            && self
                .verification
                .get(id)
                .is_none_or(|v| v.status == Check::Verified)
    }
    fn needs_ack(&self, id: &str) -> bool {
        self.members
            .get(id)
            .is_some_and(|m| matches!(m.state.as_str(), "failed" | "interrupted"))
            || self
                .verification
                .get(id)
                .is_some_and(|v| v.status.rejected() && !v.status.recheckable())
    }
    pub fn confirmation_required(&self) -> bool {
        self.strict
            && self
                .members
                .keys()
                .any(|key| self.needs_ack(key) && !self.acknowledged_failures.contains(key))
    }

    pub fn settled(&self) -> bool {
        matches!(self.state.as_str(), "completed" | "stopped" | "blocked")
            && self.members.values().all(|m| {
                matches!(
                    m.state.as_str(),
                    "completed"
                        | "failed"
                        | "interrupted"
                        | "ready"
                        | "expert"
                        | "unavailable"
                        | "busy"
                )
            })
    }
}

#[derive(Debug, Serialize)]
pub enum WorkspaceCommand {
    Start {
        #[serde(skip_serializing_if = "std::ops::Not::not")]
        guarded: bool,
        english: bool,
        strict: bool,
        #[serde(skip_serializing_if = "Vec::is_empty")]
        verification: Vec<TeamWorkspaceRule>,
        #[serde(skip_serializing_if = "Option::is_none")]
        layout: Option<TeamWorkspaceLayout>,
    },
    Control {
        #[serde(skip_serializing_if = "Option::is_none")]
        layout: Option<TeamWorkspaceLayout>,
        #[serde(skip_serializing_if = "Option::is_none")]
        expected_revision: Option<String>,
        run_id: String,
        action: String,
    },
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Control {
    // Scope index only. Its entries are hints, never proof of an active writer.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    protected_projects: Option<BTreeSet<String>>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    progress_at_ms: BTreeMap<String, u64>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    imports: BTreeMap<String, WorkspaceImport>,
    owner: String,
    archived: BTreeSet<String>,
    runs: BTreeMap<String, WorkspaceRun>,
    receipts: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    previous_plans: BTreeMap<String, TeamGraph>,
}

/// A pending publication is never permission to repeat the filesystem change.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WorkspaceImport {
    pub request_id: String,
    pub digest: String,
    pub run_id: String,
    pub node_id: String,
    pub revision: u64,
    pub applied: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub closed: Option<String>,
    #[serde(default)]
    pub effect: String,
}
impl Control {
    fn replayed(
        &mut self,
        root: &WorkIdentity,
        request: &str,
        operation: &impl Serialize,
        protective: bool,
    ) -> Result<bool> {
        ensure!(valid_id(request), "invalid_request");
        let key = hash(&(root, request))?;
        let digest = hash(operation)?;
        if let Some(old) = self.receipts.get(&key) {
            ensure!(old == &digest, "request_conflict");
            return Ok(true);
        }
        // Keep room for a stop per graph and a restore per archive.
        let limit = if protective { 8192 } else { 8192 - MAX_GRAPHS };
        ensure!(self.receipts.len() < limit, "team_capacity");
        self.receipts.insert(key, digest);
        Ok(false)
    }
}

fn unchanged_started(prior: &TeamGraph, nodes: &[TeamNode], run: &WorkspaceRun) -> Result<()> {
    for key in run
        .members
        .keys()
        .chain(&run.preparing)
        .chain(run.verification.keys())
    {
        let i = prior
            .nodes
            .iter()
            .position(|n| &n.node_id == key)
            .context("team_workspace_bound")?;
        ensure!(
            nodes.get(i) == Some(&prior.nodes[i]),
            "team_workspace_bound"
        );
    }
    Ok(())
}

fn check_members(graph: &TeamGraph, run: &WorkspaceRun) -> Result<()> {
    ensure!(
        run.verified_checkouts
            .iter()
            .all(|(node, rev)| validation::digest(rev) && run.verification.contains_key(node)),
        "team_checkout_changed"
    );
    ensure!(
        run.layout.as_ref().is_none_or(|p| p.valid(&graph.nodes))
            && run.directories.iter().all(|(k, v)| validation::digest(v)
                && run.layout.as_ref().is_some_and(|p| p.member(k).is_some())),
        "team_layout_invalid"
    );
    if let Some(layout) = &run.layout {
        let active: Vec<_> = run
            .members
            .iter()
            .filter(|(_, m)| matches!(m.state.as_str(), "running" | "submitting"))
            .map(|(id, _)| id)
            .collect();
        for (i, key) in active.iter().enumerate() {
            ensure!(
                run.directories.contains_key(*key)
                    && !active[..i].iter().any(|other| layout.conflicts(key, other)),
                "team_layout_conflict"
            );
        }
    }
    for (id, v) in &run.verification {
        ensure!(
            id == &v.rule.node_id
                && graph.nodes.iter().any(|n| &n.node_id == id)
                && (v.status == Check::Pending
                    || run
                        .members
                        .get(id)
                        .is_some_and(|m| m.state == "completed" && m.turn_id.is_some())),
            "team_check_invalid"
        );
        v.verify_record(None)?;
    }
    ensure!(
        run.state != "completed" || graph.nodes.iter().all(|n| run.accepted(&n.node_id)),
        "team_check_unproven"
    );
    ensure!(
        run.acknowledged_failures
            .iter()
            .all(|key| run.strict && run.needs_ack(key)),
        "team_control_invalid"
    );
    ensure!(
        run.preparing
            .iter()
            .all(|key| graph.nodes.iter().any(|n| &n.node_id == key)),
        "team_binding_invalid"
    );
    let mut threads = BTreeSet::new();
    for (key, m) in &run.members {
        let node = graph
            .nodes
            .iter()
            .find(|n| &n.node_id == key)
            .context("team_binding_invalid")?;
        ensure!(
            valid_id(&m.thread_id)
                && m.thread_id != graph.thread_id
                && threads.insert(&m.thread_id)
                && if node.is_reserved_member() {
                    m.thread_id != node.source_thread_id
                } else {
                    m.thread_id == node.source_thread_id
                }
                && m.turn_id.as_deref().is_none_or(valid_id)
                && match m.state.as_str() {
                    "running" | "completed" | "interrupted" => m.turn_id.is_some(),
                    "ready" | "expert" | "unavailable" | "busy" | "submitting" =>
                        m.turn_id.is_none(),
                    "failed" | "unknown" => true,
                    _ => false,
                },
            "team_binding_invalid"
        );
    }
    ensure!(
        run.members
            .values()
            .filter(|m| matches!(m.state.as_str(), "running" | "submitting"))
            .count()
            <= 4,
        "team_capacity"
    );
    Ok(())
}
impl ContinuousWorkStore {
    fn project_record(&self, owner: String) -> Result<Control> {
        let Some(raw) = self.namespace.project_control_bytes(&owner)? else {
            return Ok(Control {
                protected_projects: None,
                progress_at_ms: BTreeMap::new(),
                imports: BTreeMap::new(),
                owner,
                archived: BTreeSet::new(),
                runs: BTreeMap::new(),
                receipts: BTreeMap::new(),
                previous_plans: BTreeMap::new(),
            });
        };
        let record: Control = serde_json::from_slice(&raw)?;
        ensure!(
            record.owner == owner
                && record.archived.iter().all(|id| valid_id(id))
                && record.runs.len() <= MAX_GRAPHS_PER_ROOT
                && record.runs.iter().all(|(id, r)| valid_id(id)
                    && valid_id(&r.run_id)
                    && matches!(
                        r.state.as_str(),
                        "running"
                            | "stopping"
                            | "paused"
                            | "completed"
                            | "blocked"
                            | "stopped"
                            | "unknown"
                    )
                    && r.members.iter().all(|(n, m)| valid_id(n)
                        && valid_id(&m.thread_id)
                        && m.turn_id.as_deref().is_none_or(valid_id)
                        && matches!(
                            m.state.as_str(),
                            "ready"
                                | "expert"
                                | "busy"
                                | "unavailable"
                                | "submitting"
                                | "running"
                                | "unknown"
                                | "completed"
                                | "failed"
                                | "interrupted"
                        ))),
            "team_control_invalid"
        );
        Ok(record)
    }
    pub(super) fn ensure_project_mutable(&self, root: &WorkIdentity) -> Result<()> {
        ensure!(
            !self.archive_index(root)?.archived.contains(&root.work_id),
            "team_archived"
        );
        Ok(())
    }
    fn archive_index(&self, root: &WorkIdentity) -> Result<Control> {
        self.project_record(hash(&("team-archive-v1", &root.scope))?)
    }
    fn runs(&self, root: &WorkIdentity) -> Result<Control> {
        self.project_record(hash(&("team-runs-v2", root))?)
    }
    fn save_project_record(&self, record: &Control) -> Result<()> {
        self.namespace
            .save_project_control(&record.owner, &serde_json::to_vec(record)?)
    }

    pub(super) fn check_project_control(
        &self,
        root: &WorkIdentity,
        cmd: &TeamCommand,
        ledger: &TeamLedger,
    ) -> Result<()> {
        if matches!(cmd,TeamCommand::Control{action,..} if matches!(action.as_str(),"stop"|"pause"))
            || matches!(cmd,TeamCommand::Knowledge{action,..} if action=="revoke")
            || matches!(cmd, TeamCommand::Site { take: false, .. })
        {
            return Ok(());
        }
        ensure!(
            !self.archive_index(root)?.archived.contains(&root.work_id),
            "team_archived"
        );
        if let Some(id) = cmd.target().1 {
            let mut record = self.runs(root)?;
            if matches!(cmd, TeamCommand::Start { .. } | TeamCommand::Retry { .. })
                || matches!(cmd,TeamCommand::Control{action,..} if action=="resume")
            {
                ensure!(
                    record.runs.values().all(WorkspaceRun::settled),
                    "team_project_active"
                );
            }
            if let Some(run) = record.runs.get(id) {
                if let TeamCommand::Save {
                    title,
                    nodes,
                    revision,
                    ..
                } = cmd
                {
                    let prior = &ledger.get(root, id)?.graph;
                    ensure!(*revision == Some(prior.graph_revision), "stale_revision");
                    ensure!(
                        run.state == "paused"
                            && prior.state == G::Draft
                            && prior.title == *title
                            && prior
                                .nodes
                                .iter()
                                .chain(nodes)
                                .all(TeamNode::is_reserved_member)
                            && run.members.values().all(|m| matches!(
                                m.state.as_str(),
                                "completed"
                                    | "failed"
                                    | "interrupted"
                                    | "ready"
                                    | "busy"
                                    | "expert"
                                    | "unavailable"
                            )),
                        "team_workspace_bound"
                    );
                    validate_graph(nodes).map_err(anyhow::Error::msg)?;
                    unchanged_started(prior, nodes, run)?;
                    run.layout_for(nodes)?;
                    ensure!(
                        run.verification
                            .keys()
                            .all(|key| nodes.iter().any(|n| &n.node_id == key)),
                        "team_workspace_bound"
                    );
                    // Preserve the immutable source before the graph publication. A
                    // failed publication can leave a redundant snapshot, never a
                    // changed dispatch decision. A saved plan still needs resume.
                    let key = format!("{}-{}", id, prior.graph_revision);
                    if !record.previous_plans.contains_key(&key) {
                        ensure!(record.previous_plans.len() < 128, "team_capacity");
                        record.previous_plans.insert(key, prior.clone());
                        ensure!(
                            serde_json::to_vec(&record.previous_plans)?.len() <= 512 * 1024,
                            "team_capacity"
                        );
                        self.save_project_record(&record)?;
                    }
                } else {
                    ensure!(run.settled(), "team_workspace_bound");
                }
            }
        }
        Ok(())
    }

    pub fn team_restricted_projects(
        &self,
        root: &WorkIdentity,
        thread: &str,
    ) -> Result<Vec<String>> {
        self.read(|data| {
            original(data, root, thread)?;
            Ok(data
                .team
                .iter()
                .flat_map(|l| l.graphs.values())
                .filter(|e| {
                    e.root.scope == root.scope
                        && e.independent_review
                        && e.root.work_id.starts_with("team-project-")
                })
                .map(|e| e.root.work_id.clone())
                .collect::<BTreeSet<_>>()
                .into_iter()
                .collect())
        })
    }
    pub fn team_archived(&self, root: &WorkIdentity, thread: &str) -> Result<Vec<String>> {
        self.read(|data| {
            original(data, root, thread)?;
            let index = self.archive_index(root)?;
            Ok(index
                .archived
                .into_iter()
                .filter(|id| {
                    let key = WorkIdentity {
                        scope: root.scope.clone(),
                        work_id: id.clone(),
                    };
                    work_key(&key).is_ok_and(|k| data.works.contains_key(&k))
                })
                .collect())
        })
    }

    pub fn team_archive(
        &self,
        root: &WorkIdentity,
        thread: &str,
        request: &str,
        archived: bool,
    ) -> Result<bool> {
        self.update(|data| {
            original(data, root, thread)?;
            let mut index = self.archive_index(root)?;
            if index.replayed(root, request, &("archive", thread, archived), !archived)? {
                return Ok((archived, false));
            }
            if archived {
                let mut found = false;
                for e in data
                    .team
                    .iter()
                    .flat_map(|l| l.graphs.values())
                    .filter(|e| e.root == *root)
                {
                    found = true;
                    ensure!(
                        e.graph.thread_id == thread
                            && !matches!(
                                e.graph.state,
                                G::Running | G::Paused | G::NeedsReconciliation
                            )
                            && e.preparing() == 0
                            && e.owners.is_empty(),
                        "team_project_active"
                    );
                }
                ensure!(
                    found && self.runs(root)?.runs.values().all(WorkspaceRun::settled),
                    "team_project_active"
                );
                ensure!(
                    self.runs(root)?
                        .imports
                        .values()
                        .all(|r| r.applied || r.closed.is_some()),
                    "team_project_active"
                );
                index.archived.insert(root.work_id.clone());
            } else {
                index.archived.remove(&root.work_id);
            }
            self.save_project_record(&index)?;
            Ok((archived, false))
        })
    }

    /// The legacy reservation client has only a deterministic slot digest,
    /// not the graph id. Only reserved ids enter this lookup.
    pub fn team_check_legacy_slot(&self, scope: &WorkScope, key: &str) -> Result<()> {
        self.read(|data| {
            for e in data
                .team
                .iter()
                .flat_map(|l| l.graphs.values())
                .filter(|e| {
                    e.root.matches_scope(scope) && e.root.work_id.starts_with("team-project-")
                })
            {
                for node in e.graph.nodes.iter().filter(|n| n.is_reserved_member()) {
                    let candidate = hash(&(&e.root.work_id, &e.graph.graph_id, &node.node_id))?;
                    if &candidate[..40] == key {
                        original(data, &e.root, &e.graph.thread_id)?;
                        ensure!(
                            !self.runs(&e.root)?.runs.contains_key(&e.graph.graph_id)
                                && !self
                                    .archive_index(&e.root)?
                                    .archived
                                    .contains(&e.root.work_id),
                            "team_workspace_bound"
                        );
                        return Ok(());
                    }
                }
            }
            Ok(())
        })
    }

    pub fn team_check_legacy_root(
        &self,
        scope: &WorkScope,
        graph: &str,
        thread: &str,
    ) -> Result<()> {
        self.read(|data| {
            let e = data
                .team
                .as_ref()
                .and_then(|l| l.graphs.get(graph))
                .context("team_graph_missing")?;
            ensure!(
                e.root.matches_scope(scope) && e.graph.thread_id == thread,
                "team_binding_invalid"
            );
            original(data, &e.root, thread)?;
            ensure!(
                !self.runs(&e.root)?.runs.contains_key(graph)
                    && !self
                        .archive_index(&e.root)?
                        .archived
                        .contains(&e.root.work_id),
                "team_workspace_bound"
            );
            Ok(())
        })
    }

    pub fn team_workspace_read(
        &self,
        root: &WorkIdentity,
        thread: &str,
        id: &str,
    ) -> Result<Option<WorkspaceRun>> {
        self.read(|data| {
            original(data, root, thread)?;
            let entry = data
                .team
                .as_ref()
                .context("team_graph_missing")?
                .get(root, id)?;
            let mut record = self.runs(root)?;
            let Some(mut run) = record.runs.remove(id) else {
                return Ok(None);
            };
            ensure!(
                run.graph_revision > 0
                    && run.graph_revision <= entry.graph.graph_revision
                    && run.members.len() <= entry.graph.nodes.len(),
                "team_control_invalid"
            );
            if !run.compatible(&entry.graph)? && !run.settled() {
                let prior = record
                    .previous_plans
                    .get(&format!("{}-{}", id, run.graph_revision))
                    .context("stale_revision")?;
                ensure!(
                    prior.graph_id == id
                        && prior.graph_revision == run.graph_revision
                        && prior.title == entry.graph.title
                        && run.state == "paused",
                    "stale_revision"
                );
                unchanged_started(prior, &entry.graph.nodes, &run)?;
                run.layout = run.layout_for(&entry.graph.nodes)?;
            }
            check_members(&entry.graph, &run)?;
            Ok(Some(run))
        })
    }

    pub fn team_import_read(
        &self,
        root: &WorkIdentity,
        thread: &str,
        id: &str,
        node: &str,
    ) -> Result<Option<WorkspaceImport>> {
        self.read(|data| {
            original(data, root, thread)?;
            let e = data
                .team
                .as_ref()
                .context("team_graph_missing")?
                .get(root, id)?;
            ensure!(
                e.graph.nodes.iter().any(|n| n.node_id == node),
                "team_binding_invalid"
            );
            Ok(self.runs(root)?.imports.remove(&hash(&(id, node))?))
        })
    }

    /// Confirm only the observed outcome, never execute a second patch.
    pub fn team_close_import(
        &self,
        root: &WorkIdentity,
        thread: &str,
        id: &str,
        request: &str,
        prior: &WorkspaceImport,
        outcome: &str,
    ) -> Result<()> {
        ensure!(
            matches!(outcome, "matched" | "unchanged" | "manual"),
            "team_merge_changed"
        );
        self.update(|data| {
            original(data, root, thread)?;
            self.ensure_project_mutable(root)?;
            let ledger = data.team.as_ref().context("team_graph_missing")?;
            ledger.check_dispatch(root)?;
            ledger.get(root, id)?;
            let mut record = self.runs(root)?;
            let key = hash(&(id, &prior.node_id))?;
            if record.replayed(
                root,
                request,
                &(
                    "team/run/reconcile",
                    id,
                    &prior.request_id,
                    &prior.digest,
                    outcome,
                ),
                true,
            )? {
                return Ok(((), false));
            }
            let row = record.imports.get_mut(&key).context("team_merge_changed")?;
            ensure!(
                *row == *prior && !row.applied && row.closed.is_none(),
                "request_conflict"
            );
            row.closed = Some(outcome.to_string());
            self.save_project_record(&record)?;
            Ok(((), false))
        })
    }

    pub fn team_publish_import(
        &self,
        root: &WorkIdentity,
        thread: &str,
        id: &str,
        receipt: &WorkspaceImport,
    ) -> Result<bool> {
        ensure!(
            valid_id(&receipt.request_id)
                && validation::digest(&receipt.digest)
                && validation::digest(&receipt.effect)
                && receipt.closed.is_none(),
            "team_layout_invalid"
        );
        self.update(|data| {
            original(data, root, thread)?;
            self.ensure_project_mutable(root)?;
            let ledger = data.team.as_ref().context("team_graph_missing")?;
            ledger.check_dispatch(root)?;
            let entry = ledger.get(root, id)?;
            let mut record = self.runs(root)?;
            let run = record.runs.get(id).context("team_run_missing")?;
            ensure!(
                entry.graph.graph_revision == receipt.revision
                    && run.run_id == receipt.run_id
                    && run.settled()
                    && run
                        .layout
                        .as_ref()
                        .is_some_and(|p| p.mode
                            == kcoder_types::team_work::layout::TeamWorkspaceMode::Worktree)
                    && run.accepted(&receipt.node_id)
                    && !matches!(
                        entry.graph.state,
                        G::Running | G::Paused | G::NeedsReconciliation
                    ),
                "team_project_active"
            );
            let key = hash(&(id, &receipt.node_id))?;
            if let Some(existing) = record.imports.get(&key) {
                ensure!(
                    existing.digest == receipt.digest
                        && existing.request_id == receipt.request_id
                        && existing.run_id == receipt.run_id
                        && existing.effect == receipt.effect
                        && existing.closed.is_none(),
                    "request_conflict"
                );
                if existing.applied || !receipt.applied {
                    return Ok((false, false));
                }
            } else {
                ensure!(
                    !receipt.applied
                        && record
                            .imports
                            .values()
                            .all(|p| (p.applied || p.closed.is_some())
                                && p.request_id != receipt.request_id),
                    "team_project_active"
                );
                ensure!(
                    !record.replayed(
                        root,
                        &receipt.request_id,
                        &("team/run/apply", id, receipt),
                        false
                    )?,
                    "request_conflict"
                );
            }
            record.imports.insert(key, receipt.clone());
            self.save_project_record(&record)?;
            Ok((true, false))
        })
    }

    pub fn team_workspace_command(
        &self,
        root: &WorkIdentity,
        thread: &str,
        id: &str,
        revision: u64,
        request: &str,
        cmd: WorkspaceCommand,
    ) -> Result<(WorkspaceRun, bool)> {
        self.update(|data| {
            original(data, root, thread)?;
            let entry = data
                .team
                .as_ref()
                .context("team_graph_missing")?
                .get(root, id)?;
            let mut record = self.runs(root)?;
            if record.replayed(root, request, &(thread, id, revision, &cmd),matches!(&cmd,WorkspaceCommand::Control{action,..} if action=="stop"))? {
                return Ok((
                    (record.runs.remove(id).context("team_run_missing")?, false),
                    false,
                ));
            }
            ensure!(
                !self.archive_index(root)?.archived.contains(&root.work_id),
                "team_archived"
            );
            ensure!(entry.graph.graph_revision == revision, "stale_revision");
            if !matches!(&cmd, WorkspaceCommand::Control{action,..} if matches!(action.as_str(), "pause"|"stop")) {
                data.team.as_ref().context("team_graph_missing")?.check_dispatch(root)?;
            }
            match cmd {
                WorkspaceCommand::Start { english, strict, verification, layout, guarded } => {
                    ensure!(layout.as_ref().is_none_or(|policy|policy.valid(&entry.graph.nodes)),"team_layout_invalid");
                    let mut checks=BTreeMap::new();
                    for rule in verification {
                        ensure!(rule.valid() && !checks.contains_key(&rule.node_id) &&
                            entry.graph.nodes.iter().any(|n| n.node_id==rule.node_id), "team_check_invalid");
                        checks.insert(rule.node_id.clone(),WorkspaceCheck{rule,status:Check::Pending,
                            digest:None,evidence_id:None,ordinal:None,exit_code:None});
                    }
                    let quiet=data.team.iter().flat_map(|l|l.graphs.values()).filter(|e|e.root==*root).all(|e|
                        e.owners.is_empty() && e.preparing()==0 && !matches!(e.graph.state,G::Running|G::Paused|G::NeedsReconciliation));
                    ensure!(quiet,"team_project_active");
                    ensure!(
                        matches!(
                            entry.graph.state,
                            G::Draft | G::WaitingReview | G::Completed | G::Stopped | G::Failed
                        ) && entry.preparing() == 0
                            && !record.runs.contains_key(id)
                            && record.runs.values().all(WorkspaceRun::settled),
                        "team_project_active"
                    );
                    record.runs.insert(
                        id.into(),
                        WorkspaceRun {
                            control_id: guarded.then(|| request.to_owned()),
                            run_id: Uuid::new_v4().simple().to_string(),
                            graph_revision: revision,
                            definition:definition(&entry.graph)?,
                            english,
                            strict,
                            state: "running".into(),
                            members: BTreeMap::new(),
                            preparing:BTreeSet::new(),
                            waiting_directories:BTreeSet::new(),
                            acknowledged_failures:BTreeSet::new(),
                            verification:checks,layout,directories:BTreeMap::new(),verified_checkouts:BTreeMap::new(),
                        },
                    );
                }
                WorkspaceCommand::Control { run_id, action, expected_revision, layout } => {
                    let run = record.runs.get_mut(id).context("team_run_missing")?;
                    ensure!(run.run_id==run_id,"stale_revision");
                    if action != "stop" {
                        if let Some(token) = &expected_revision {
                            ensure!(token == &run.control_revision()?, "stale_revision");
                        } else {
                            ensure!(action == "pause" || !run.guarded(), "stale_revision");
                        }
                    }
                    if run.guarded() || expected_revision.is_some() {
                        run.control_id = Some(request.to_owned());
                    }
                    if !run.compatible(&entry.graph)? {
                        let original=record.previous_plans.get(&format!("{}-{}",id,run.graph_revision)).context("stale_revision")?;
                        ensure!(run.state=="paused" && original.graph_id==id && original.graph_revision==run.graph_revision
                            && original.title==entry.graph.title && revision>run.graph_revision,"stale_revision");
                        unchanged_started(original,&entry.graph.nodes,run)?;
                        run.layout = run.layout_for(&entry.graph.nodes)?;
                        run.graph_revision=revision;
                        run.definition=definition(&entry.graph)?;
                    }
                    if let Some(layout) = layout {
                        ensure!(action=="resume" && expected_revision.is_some(), "team_layout_invalid");
                        if run.layout.as_ref() != Some(&layout) {
                            run.revise_layout(&entry.graph.nodes, layout)?;
                        }
                    }
                    run.waiting_directories.clear();
                    if action=="resume" {
                        for item in run.verification.values_mut().filter(|v|v.status.recheckable()) {item.status=Check::Pending}
                    }
                    // Only a new, explicit resume of a paused run acknowledges
                    // the failures the operator was able to see at this point.
                    if action=="resume" && run.state=="paused" && run.strict {
                        let failures:Vec<_>=run.members.keys().filter(|id|run.needs_ack(id)).cloned().collect();
                        run.acknowledged_failures.extend(failures);
                    }
                    run.state = match (action.as_str(), run.state.as_str()) {
                        ("pause", "running" | "paused") => "paused",
                        ("resume", "paused" | "unknown" | "running") => "running",
                        ("stop","stopped")=>"stopped",
                        ("stop", "running" | "paused" | "unknown" | "stopping") => {
                            "stopping"
                        }
                        _ => bail!("team_control_invalid"),
                    }
                    .into();
                }
            }
            if record.runs.get(id).is_some_and(|run| run.state == "running" && run.protected()) {
                self.index_protected_project(data,root)?;
            }
            record.progress_at_ms.insert(id.into(), crate::now_millis());
            self.save_project_record(&record)?;
            Ok(((record.runs.remove(id).unwrap(), true), false))
        })
    }

    /// Compare the full prior snapshot under the work lock. A late worker
    /// must not undo another window's pause, stop, or receipt reconciliation.
    pub fn team_workspace_publish(
        &self,
        root: &WorkIdentity,
        thread: &str,
        id: &str,
        prior: &WorkspaceRun,
        next: &WorkspaceRun,
    ) -> Result<bool> {
        self.update(|data| {
            original(data, root, thread)?;
            let entry = data
                .team
                .as_ref()
                .context("team_graph_missing")?
                .get(root, id)?;
            let mut record = self.runs(root)?;
            if record.runs.get(id) != Some(prior) {
                return Ok((false, false));
            }
            ensure!(
                prior.run_id == next.run_id
                    && prior.graph_revision == next.graph_revision
                    && prior.control_id == next.control_id
                    && prior.english == next.english
                    && prior.strict == next.strict
                    && prior.layout == next.layout
                    && prior
                        .verified_checkouts
                        .iter()
                        .all(|(node, rev)| next.verified_checkouts.get(node) == Some(rev))
                    && prior
                        .directories
                        .iter()
                        .all(|(k, v)| next.directories.get(k) == Some(v))
                    && prior.acknowledged_failures == next.acknowledged_failures
                    && prior.definition == next.definition
                    && next.compatible(&entry.graph)?
                    && !self.archive_index(root)?.archived.contains(&root.work_id),
                "stale_revision"
            );
            ensure!(
                !prior.settled()
                    && (prior.state != "stopping"
                        || matches!(next.state.as_str(), "stopping" | "stopped"))
                    && (prior.state != "paused" || next.state != "running"),
                "team_control_invalid"
            );
            for (key, old) in &prior.members {
                let m = next.members.get(key).context("team_receipt_missing")?;
                ensure!(
                    old.thread_id == m.thread_id
                        && (old.turn_id.is_none() || old.turn_id == m.turn_id)
                        && (!matches!(old.state.as_str(), "completed" | "failed" | "interrupted")
                            || old == m),
                    "team_receipt_changed"
                );
            }
            ensure!(
                prior.verification.len() == next.verification.len(),
                "team_check_changed"
            );
            for (key, check) in &next.verification {
                check.verify_record(Some(
                    prior.verification.get(key).context("team_check_missing")?,
                ))?;
            }
            check_members(&entry.graph, next)?;
            if next.protected()
                && next
                    .members
                    .iter()
                    .any(|(key, m)| m.state == "submitting" && prior.members.get(key) != Some(m))
            {
                // This check and the submission record share the namespace
                // transaction. A scheduler's earlier preview cannot admit a race.
                let conflicts = self.directory_conflicts(data, root, next)?;
                ensure!(
                    !next.members.iter().any(|(key, m)| m.state == "submitting"
                        && prior.members.get(key) != Some(m)
                        && conflicts.contains(key)),
                    "team_directory_busy"
                );
            }
            if prior != next {
                record.progress_at_ms.insert(id.into(), crate::now_millis());
                record.runs.insert(id.into(), next.clone());
                self.save_project_record(&record)?;
            }
            Ok((true, false))
        })
    }
}
