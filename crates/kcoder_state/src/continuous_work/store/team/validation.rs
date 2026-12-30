//! Cross-check persistent ownership without turning a missing subordinate
//! permission into a prerequisite for a protective stop or revocation.
use super::*;

pub(super) fn pinned(graph: &TeamGraph, routes: &BTreeMap<String, String>) -> bool {
    graph.nodes.len() == routes.len()
        && graph
            .nodes
            .iter()
            .all(|n| routes.get(&n.node_id).is_some_and(|d| digest(d)))
}

/// Applied input is required when an operator confirms or accepts a graph.
/// A new preparation can have no Work before activation, but a bound one
/// must satisfy the same checks when it is reviewed.
pub(super) fn ready(
    data: &StoreData,
    root: &WorkIdentity,
    g: &TeamGraph,
    review: bool,
) -> Result<()> {
    ready_with_claims(data, root, g, review, None)
}

pub(super) fn ready_with_claims(
    data: &StoreData,
    root: &WorkIdentity,
    g: &TeamGraph,
    review: bool,
    active: Option<&BTreeMap<String, ClaimReceipt>>,
) -> Result<()> {
    let mut selected = BTreeSet::new();
    for id in std::iter::once(root.clone()).chain(g.nodes.iter().map(|n| WorkIdentity {
        scope: root.scope.clone(),
        work_id: n.work_id.clone(),
    })) {
        let Some(stored) = data.works.get(&work_key(&id)?) else {
            // A reserved report uses the project reader and creates no
            // member Work. Only an observed tool-free report qualifies.
            // A missing root or a lost real member must still fail closed.
            ensure!(
                id != *root
                    && g.nodes.iter().any(|node| {
                        node.work_id == id.work_id
                            && new_node(node)
                            && (!review
                                || (node.is_reserved_member()
                                    && root.work_id.starts_with("team-project-")
                                    && g.attempts.iter().any(|attempt| {
                                        attempt.node_id == node.node_id
                                            && attempt.state == A::Verified
                                            && attempt.execution.is_none()
                                    })))
                    }),
                "team_binding_missing"
            );
            continue;
        };
        let work = mutable_record(stored, &root.scope)?;
        let rev = &work.revision;
        ensure!(
            work.identity == id
                && rev.applied_input_sequence == rev.accepted_input_sequence
                && rev.required_input_sequence == rev.accepted_input_sequence
                && stored.active_claim.as_ref().is_none_or(|key| {
                    // Rejoining a running reader neither releases its claim
                    // nor accepts another project's claim as our own.
                    active
                        .and_then(|claims| claims.get(key))
                        .is_some_and(|owner| {
                            !owner.released
                                && owner.control_epoch == rev.control_epoch
                                && owner.owner_epoch == rev.owner_epoch
                                && stored.claims.get(key) == Some(owner)
                                && g.attempts.iter().any(|a| {
                                    &a.attempt_id == key
                                        && matches!(a.state, A::Reserved | A::Starting | A::Running)
                                })
                        })
                })
                && control_clears_dispatch(stored, &work)
                && (matches!(work.phase, WorkPhase::Pending | WorkPhase::Running)
                    || (review && work.phase == WorkPhase::Completed)),
            "team_unsettled_source"
        );
        selected.insert(id.work_id);
    }
    for input in data.inputs.values() {
        let r = receipt(input)?;
        if r.work.scope == root.scope && selected.contains(&r.work.work_id) {
            let owner = data
                .works
                .get(&work_key(&r.work)?)
                .context("team_binding_missing")?;
            ensure!(
                r.state == WorkInputState::Applied
                    && r.kind.is_known()
                    && input.applied.as_ref().is_some_and(|applied| owner
                        .bindings
                        .contains_key(&applied.attempt.thread_id)),
                "team_unsettled_source"
            );
        }
    }
    ensure!(
        !data
            .pending_publications
            .values()
            .any(|p| p.work_identity().scope == root.scope
                && selected.contains(&p.work_identity().work_id)),
        "team_unsettled_source"
    );
    Ok(())
}

pub(super) fn check_entry(data: &StoreData, e: &Entry, used: &mut BTreeSet<String>) -> Result<()> {
    let g = &e.graph;
    ensure!(g.stop_requested.is_none(), "team_invalid_projection");
    let mut latest: BTreeMap<&str, &TeamAttempt> = BTreeMap::new();
    let mut node_ids = BTreeSet::from([&e.root.work_id]);
    let mut threads = BTreeSet::from([&g.thread_id]);
    for node in &g.nodes {
        source(&e.root, node)?;
        ensure!(
            node_ids.insert(&node.work_id) && threads.insert(&node.source_thread_id),
            "team_duplicate_binding"
        );
    }
    if g.state == G::Draft {
        ensure!(
            g.attempts.is_empty()
                && e.root_basis.is_none()
                && e.preparations
                    .values()
                    .all(|p| p.revision_matches(g.graph_revision)),
            "team_invalid_draft"
        );
    }
    if g.state == G::Draft && e.basis.is_empty() {
        // An older pilot only materialized the snapshot on start.
        ensure!(e.preparations.is_empty(), "team_invalid_draft");
    } else {
        ensure!(
            node_ids.len() == e.basis.len()
                && node_ids
                    .iter()
                    .all(|id| e.basis.get(*id).is_some_and(|d| digest(d))),
            "team_invalid_basis"
        );
        ensure!(
            g.nodes
                .iter()
                .all(|n| new_node(n) == e.preparations.contains_key(&n.node_id)),
            "team_missing_preparation"
        );
    }
    for a in &g.attempts {
        ensure!(a.report_failure.is_none(), "team_invalid_projection");
        ensure!(
            a.uncertainty.is_none() || a.state == A::Uncertain,
            "team_attempt_invalid"
        );
        ensure!(
            a.execution.as_ref().is_none_or(|v| a.state == A::Verified
                && e.node_executors.contains_key(&a.node_id)
                && v.is_valid()),
            "invalid_execution"
        );
        let node = g
            .nodes
            .iter()
            .find(|n| n.node_id == a.node_id)
            .context("team_node_missing")?;
        let prior = latest.insert(&a.node_id, a);
        ensure!(
            match prior {
                None => a.generation == 1,
                Some(old) =>
                    old.state == A::Superseded
                        && old.generation.checked_add(1) == Some(a.generation),
            } && a.generation <= MAX_NODE_ATTEMPTS as u32,
            "team_attempt_generation_invalid"
        );
        let preparing = e
            .preparations
            .get(&a.node_id)
            .is_some_and(|p| p.active() && p.attempt.as_ref() == Some(&a.attempt_id));
        let owner = e.owners.get(&a.attempt_id);
        let active = matches!(
            a.state,
            A::Running | A::Starting | A::Reserved | A::Uncertain
        );
        ensure!(
            usize::from(preparing) + usize::from(owner.is_some()) == usize::from(active),
            "team_owner_invalid"
        );
        if active {
            ensure!(
                !matches!(
                    g.state,
                    G::Completed | G::Stopped | G::WaitingReview | G::Draft
                ) && used.insert(hash(&source(&e.root, node)?)?),
                "team_owner_invalid"
            );
        }
        if let Some(owner) = owner {
            let identity = source(&e.root, node)?;
            let stored = data
                .works
                .get(&work_key(&identity)?)
                .context("team_binding_missing")?;
            let work = record(stored)?;
            // Revocation advances control_epoch while the old owner drains.
            // Its original claim must remain readable until exact release.
            ensure!(
                owner.claim_id == a.attempt_id
                    && !owner.released
                    && owner.thread_id == node.source_thread_id
                    && stored.active_claim.as_ref() == Some(&a.attempt_id)
                    && stored.claims.get(&a.attempt_id) == Some(owner)
                    && owner.owner_epoch == work.revision.owner_epoch
                    && owner.control_epoch <= work.revision.control_epoch
                    && work.origin.initial_attempt.thread_id == node.source_thread_id
                    && stored.bindings.get(&node.source_thread_id)
                        == Some(&work.origin.initial_attempt),
                "team_owner_invalid"
            );
        }
        let evidence = e.proofs.get(&a.attempt_id);
        ensure!(
            (a.state == A::Verified) == evidence.is_some()
                && evidence.is_none_or(|s| !s.trim().is_empty()
                    && s.len() <= kcoder_types::team_work::MAX_REPORT_BYTES
                    && !s.contains('\0')),
            "team_proof_invalid"
        );
    }
    ensure!(
        e.node_executors.is_empty() || (g.state != G::Draft && pinned(g, &e.node_executors)),
        "team_executor_changed"
    );
    let complete = g.nodes.iter().all(|node| {
        latest
            .get(node.node_id.as_str())
            .is_some_and(|a| a.state == A::Verified)
    });
    ensure!(
        !matches!(g.state, G::WaitingReview | G::Completed) || complete,
        "team_result_unverified"
    );
    if let Some(result) = &g.result_id {
        ensure!(
            complete
                && result
                    == &completion::result_id(
                        g,
                        &e.basis,
                        &e.proofs,
                        e.root_basis.as_ref(),
                        &e.node_executors
                    )?,
            "team_result_mismatch"
        );
    } else {
        ensure!(!complete, "team_result_missing");
    }
    Ok(())
}

pub(super) fn digest(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|c| c.is_ascii_hexdigit())
}
