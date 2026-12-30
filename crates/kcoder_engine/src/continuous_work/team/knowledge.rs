//! Resolve only published references in the reader's own execution domain.
//! Searching does not invoke a model, create a second copy or start a turn.
use anyhow::{Result, ensure};
use kcoder_memory::team_scope::TeamIndex;
use kcoder_state::continuous_work::ContinuousWorkStore;
use kcoder_types::{
    continuous_work::WorkIdentity,
    team_work::{
        TeamGraph,
        library::{TeamAudience, TeamCitation, TeamKnowledgeHit},
    },
};
use std::{
    collections::BTreeSet,
    time::{SystemTime, UNIX_EPOCH},
};

pub struct Lookup<'a> {
    pub audience: TeamAudience,
    pub query: &'a str,
    pub evidence: Option<&'a str>,
}

pub fn recall(
    store: &ContinuousWorkStore,
    reader: &WorkIdentity,
    graph: &TeamGraph,
    request: Lookup<'_>,
    mut readable: impl FnMut(&TeamCitation) -> bool,
) -> Result<(Vec<TeamKnowledgeHit>, bool)> {
    ensure!(
        request.query.len() <= 256
            && !request.query.chars().any(char::is_control)
            && request.evidence.is_none_or(|id| request.query.is_empty()
                && id.len() == 64
                && id.bytes().all(|b| b.is_ascii_hexdigit())),
        "team_library_invalid"
    );
    let visible = store.team_library_snapshot(reader, graph, request.audience, None)?;
    let index = TeamIndex::capture(
        request.audience,
        visible
            .iter()
            .map(|row| &row.citation)
            .filter(|cite| readable(cite)),
    );
    let permitted = index.keys();
    let mut rows =
        store.team_library_snapshot(reader, graph, request.audience, Some(&permitted))?;
    // Resolve independent history permissions again at the end of the
    // request. Never serve an excerpt cached prior to a revoke or edit.
    rows.retain(|row| readable(&row.citation));
    let confirmed: BTreeSet<_> = store
        .team_library_snapshot(reader, graph, request.audience, None)?
        .into_iter()
        .map(|row| (row.citation.id, row.citation.source_revision))
        .collect();
    rows.retain(|row| confirmed.contains(&(row.citation.id.clone(), row.citation.source_revision)));
    let mut hits = index.lookup(
        rows,
        SystemTime::now().duration_since(UNIX_EPOCH)?.as_secs(),
        request.query,
        request.evidence,
    );
    let partial = hits.len() > 32;
    hits.truncate(32);
    Ok((hits, partial))
}
