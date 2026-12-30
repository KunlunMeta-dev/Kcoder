//! Inspection borrows the original history reader. It never starts a resident
//! thread, attaches an owner, or issues a project review receipt.
use super::*;

pub(super) fn read(host: &Host, params: Value) -> Result<Value> {
    let q: wire::TeamArtifactRead = serde_json::from_value(params)?;
    ensure!(
        valid_id(&q.graph_id)
            && valid_id(&q.node_id)
            && valid_id(&q.attempt_id)
            && q.generation > 0
            && q.graph_revision > 0,
        "invalid_artifact"
    );
    let (graph, _) = host.read(&q.graph_id)?;
    ensure!(graph.graph_revision == q.graph_revision, "stale_revision");
    let artifact = host.store.team_artifact(
        &host.root,
        &graph,
        &q.node_id,
        &q.attempt_id,
        q.generation,
        q.expected_sha256.as_deref(),
    )?;
    host.scope.verify()?;
    Ok(json!({"graph": graph, "artifact": artifact}))
}

#[cfg(test)]
#[test]
fn artifact_read_is_independent_of_review_and_mutation_authority() {
    let reader = Negotiation {
        read: true,
        artifact_read: true,
        ..Negotiation::default()
    };
    assert!(reader.allowed("team/artifact/read"));
    for method in [
        "team/result/read",
        "team/review/record",
        "team/knowledge/set",
        "team/retry",
        "team/start",
    ] {
        assert!(!reader.allowed(method));
    }
    let legacy = Negotiation {
        read: true,
        review: true,
        ..Negotiation::default()
    };
    assert!(!legacy.allowed("team/artifact/read"));
    assert!(legacy.allowed("team/result/read"));
}
