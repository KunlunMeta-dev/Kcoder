//! Check the original owner, the viewer and every contributing session.
//! Only verified references can reach the ranker or be returned as evidence.
use super::*;
use kcoder_engine::continuous_work::team::knowledge::{Lookup, recall};

pub(super) async fn read(
    engine: &QueryEngine,
    threads: &ThreadManager,
    state: &ConnectionState,
    params: Value,
) -> Result<Value> {
    let q: wire::TeamLibraryRead = serde_json::from_value(params.clone())?;
    let owner = continuous_work_admission::resident_target(
        threads,
        &q.thread_id,
        &state.source_management_owner,
        &state.input_ended,
    )
    .context("team_source_closed")?;
    owner.verify(&q.thread_id)?;
    let engine = engine.clone();
    tokio::task::spawn_blocking(move || -> Result<Value> {
        let host = Host::open(engine, &params)?;
        let (graph, operation) = host.read(&q.graph_id)?;
        ensure!(graph.graph_revision == q.graph_revision, "stale_revision");
        let viewer = || -> Result<()> {
            owner.verify(&host.thread)?;
            host.scope.verify()?;
            ensure!(
                pilot(&host.engine) && host.read(&q.graph_id)?.0 == graph,
                "stale_revision"
            );
            Ok(())
        };
        viewer()?;
        let (hits, partial) = recall(
            &host.store,
            &host.root,
            &graph,
            Lookup {
                audience: q.audience,
                query: &q.query,
                evidence: q.evidence_id.as_deref(),
            },
            |row| readable(&host, &graph, row).is_ok(),
        )?;
        viewer()?;
        let library = wire::TeamLibraryPage {
            graph_id: graph.graph_id.clone(),
            graph_revision: graph.graph_revision,
            audience: q.audience,
            evidence_id: q.evidence_id,
            partial,
            hits,
        };
        Ok(json!({"graph":graph,"operation":operation,"library":library}))
    })
    .await?
}

pub(super) fn readable(
    host: &Host,
    graph: &wire::TeamGraph,
    citation: &wire::TeamCitation,
) -> Result<()> {
    ensure!(
        host.root.scope.account_id == citation.author,
        "scope_mismatch"
    );
    if citation.graph_id == graph.graph_id {
        return Ok(());
    }
    let origin = WorkIdentity {
        scope: host.root.scope.clone(),
        work_id: citation.work_id.clone(),
    };
    host.check(&citation.thread_id, &citation.work_id)?;
    let (source, _) = host
        .store
        .team_read(&origin, &citation.thread_id, &citation.graph_id)?;
    ensure!(
        source.graph_revision == citation.source_revision
            && source.state == G::Completed
            && source.result_id.as_ref() == Some(&citation.result_id),
        "stale_review"
    );
    let records = host.store.team_sources(&origin.scope, &source.nodes)?;
    for (node, record) in source.nodes.iter().zip(records) {
        host.verify_record(&node.source_thread_id, record.context("missing_work")?)?;
    }
    Ok(())
}
