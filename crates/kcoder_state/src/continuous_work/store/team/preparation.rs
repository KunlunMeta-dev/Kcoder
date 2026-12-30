//! A reservation has no turn authority. The first Work and its claim become
//! visible together in the native input publication transaction.
use super::*;

pub(in crate::continuous_work::store) const SOURCE: &str = "team_prepared_v1";

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct NodePreparation {
    revision: u64,
    digest: String,
    pub(super) attempt: Option<String>,
    pub(super) binding: Option<TurnAttemptIdentity>,
}

pub(super) fn new_node(node: &TeamNode) -> bool {
    node.scope_ref.as_deref() == Some("prepare")
}

pub(super) fn demand(root: &WorkIdentity, n: &TeamNode) -> Result<String> {
    ensure!(
        new_node(n) && n.title.as_deref().is_some_and(valid_title),
        "preparation_input_required"
    );
    hash(&(SOURCE, root, n))
}

pub(super) fn check_empty(data: &StoreData, root: &WorkIdentity, n: &TeamNode) -> Result<()> {
    ensure!(
        !data.works.contains_key(&work_key(&source(root, n)?)?)
            && !data
                .works
                .values()
                .any(|item| item.bindings.contains_key(&n.source_thread_id)
                    && record(item).is_ok_and(|w| w.identity.scope == root.scope)),
        "preparation_target_occupied"
    );
    ensure!(
        !data.pending_publications.values().any(|p| p.work_identity()
            == &WorkIdentity {
                scope: root.scope.clone(),
                work_id: n.work_id.clone()
            }),
        "preparation_target_occupied"
    );
    Ok(())
}

impl NodePreparation {
    pub(super) fn new(root: &WorkIdentity, graph: &TeamGraph, n: &TeamNode) -> Result<Self> {
        Ok(Self {
            revision: graph.graph_revision,
            digest: hash(&(&graph.graph_id, graph.graph_revision, demand(root, n)?))?,
            attempt: None,
            binding: None,
        })
    }
    pub(super) fn revision_matches(&self, saved_revision: u64) -> bool {
        self.revision == saved_revision && self.attempt.is_none() && self.binding.is_none()
    }
    pub(super) fn active(&self) -> bool {
        self.attempt.is_some() && self.binding.is_none()
    }
    pub(super) fn check(&self, root: &WorkIdentity, g: &TeamGraph, n: &TeamNode) -> Result<()> {
        ensure!(
            self.revision > 0
                && self.revision <= g.graph_revision
                && self.digest == hash(&(&g.graph_id, self.revision, demand(root, n)?))?,
            "preparation_mismatch"
        );
        if let Some(attempt) = &self.attempt {
            ensure!(
                g.attempts.iter().any(|a| a.attempt_id == *attempt
                    && a.node_id == n.node_id
                    && (!self.active()
                        || matches!(a.state, A::Reserved | A::Starting | A::Uncertain))),
                "preparation_owner_invalid"
            );
        }
        if let Some(binding) = &self.binding {
            ensure!(
                self.attempt.is_some() && binding.thread_id == n.source_thread_id,
                "preparation_binding_invalid"
            );
            binding.validate().map_err(anyhow::Error::msg)?;
        }
        Ok(())
    }
}

pub(in crate::continuous_work::store) fn attach(
    data: &mut StoreData,
    source: &WorkInputSource,
    work: &WorkRecord,
) -> Result<()> {
    let mut ledger = data.team.take().context("team_graph_missing")?;
    let e = ledger
        .graphs
        .get_mut(&source.instance_id)
        .context("team_graph_missing")?;
    ensure!(
        e.root.scope == work.identity.scope && e.graph.state == G::Running,
        "stale_assignment"
    );
    let attempt = &source.conversation_id;
    let a = e
        .graph
        .attempts
        .iter()
        .find(|a| a.attempt_id == *attempt && a.state == A::Starting)
        .context("stale_assignment")?;
    let node = e
        .graph
        .nodes
        .iter()
        .find(|n| n.node_id == a.node_id)
        .context("team_node_missing")?;
    let prep = e
        .preparations
        .get_mut(&a.node_id)
        .context("team_missing_preparation")?;
    prep.check(&e.root, &e.graph, node)?;
    ensure!(
        prep.active()
            && prep.attempt.as_ref() == Some(attempt)
            && node.work_id == work.identity.work_id
            && node.source_thread_id == work.origin.initial_attempt.thread_id
            && work.origin.initial_attempt.turn_id == format!("team-{attempt}")
            && work.origin.kind == kcoder_types::continuous_work::WorkOriginKind::Foreground
            && work.native_refs.is_empty(),
        "preparation_binding_invalid"
    );
    let mut current = demands(data, &e.root, &e.graph.thread_id, &e.graph.nodes)?;
    let bound = current
        .insert(node.work_id.clone(), demand(&e.root, node)?)
        .context("team_binding_missing")?;
    ensure!(current == e.basis, "stale_revision");
    let (ClaimOutcome::Acquired(owner), true) = ContinuousWorkStore::claim_in(
        data,
        &work.identity.scope,
        &node.work_id,
        1,
        0,
        attempt,
        &node.source_thread_id,
        ClaimTrigger::Input,
    )?
    else {
        bail!("team_claim_conflict")
    };
    e.basis.insert(node.work_id.clone(), bound);
    e.owners.insert(attempt.clone(), owner);
    prep.binding = Some(work.origin.initial_attempt.clone());
    e.graph
        .attempts
        .iter_mut()
        .find(|a| a.attempt_id == *attempt)
        .context("stale_assignment")?
        .state = A::Running;
    bump(&mut e.graph, &mut e.progress_at_ms)?;
    data.team = Some(ledger);
    Ok(())
}

pub(super) fn require_application(
    data: &StoreData,
    work: &WorkRecord,
    graph: &str,
    attempt: &str,
    binding: &TurnAttemptIdentity,
) -> Result<()> {
    ensure!(
        &work.origin.initial_attempt == binding
            && work.revision.applied_input_sequence == 1
            && work.revision.accepted_input_sequence == 1,
        "team_original_not_applied"
    );
    let input = data
        .inputs
        .values()
        .find(|input| {
            input.source.kind == SOURCE
                && input.source.instance_id == graph
                && input.source.conversation_id == attempt
        })
        .context("team_initial_input_missing")?;
    let receipt = receipt(input)?;
    ensure!(
        receipt.work == work.identity
            && receipt.sequence == 1
            && receipt.state == WorkInputState::Applied
            && input
                .applied
                .as_ref()
                .is_some_and(|reference| &reference.attempt == binding
                    && reference.history_uuid == receipt.input_id),
        "team_initial_input_mismatch"
    );
    Ok(())
}
