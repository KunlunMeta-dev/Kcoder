//! A separate, explicit approval can finish the original business Work. The
//! project alone never asserts that a delivery took place or changes a Goal.
use super::*;
use kcoder_types::continuous_work::{ResultBasis, WorkResult};

pub(super) fn result_id(
    graph: &TeamGraph,
    sources: &BTreeMap<String, String>,
    proofs: &BTreeMap<String, String>,
    basis: Option<&ResultBasis>,
    executors: &BTreeMap<String, String>,
) -> Result<String> {
    match basis {
        Some(basis) if !executors.is_empty() => hash(&(
            "team-result-v3",
            &graph.attempts,
            &graph.graph_id,
            &graph.thread_id,
            &graph.title,
            &graph.nodes,
            sources,
            proofs,
            basis,
            executors,
        )),
        Some(basis) => hash(&(
            "team-result-v2",
            &graph.graph_id,
            &graph.thread_id,
            &graph.title,
            &graph.nodes,
            sources,
            proofs,
            basis,
        )),
        None => hash(&(&graph.graph_id, sources, proofs)),
    }
}

pub(super) fn complete_root(
    data: &mut StoreData,
    root: &WorkIdentity,
    graph: &TeamGraph,
    basis: Option<&ResultBasis>,
    result_id: &str,
) -> Result<()> {
    let basis = basis.context("team_completion_snapshot_missing")?;
    let work = original(data, root, &graph.thread_id)?;
    ensure!(
        work.result.is_none()
            && work.waiting.is_none()
            && matches!(work.phase, WorkPhase::Pending | WorkPhase::Running)
            && super::super::results::current_basis(&work) == *basis,
        "team_root_changed"
    );
    let stored = data
        .works
        .get(&work_key(root)?)
        .context("team_binding_missing")?;
    let required_delivery_ids = stored
        .accepted_deliveries
        .iter()
        .map(|item| item.delivery_id.clone())
        .collect();
    let evidence_refs = graph
        .nodes
        .iter()
        .map(|node| {
            graph
                .attempts
                .iter()
                .rev()
                .find(|a| a.node_id == node.node_id)
                .filter(|a| a.state == A::Verified)
                .map(|a| a.attempt_id.clone())
                .context("team_result_unverified")
        })
        .collect::<Result<Vec<_>>>()?;
    // Reuse the exact input, proof, delivery and control checks of the
    // original Work inside the same transaction as the approval receipt.
    let result = WorkResult {
        result_id: result_id.to_owned(),
        basis: basis.clone(),
        artifact_refs: vec![],
        evidence_refs,
        required_delivery_ids,
    };
    let (recorded, _) =
        ContinuousWorkStore::record_result_in(data, root, work.revision.revision, result)?;
    ContinuousWorkStore::complete_work_in(data, root, recorded.revision.revision, basis.clone())?;
    Ok(())
}
