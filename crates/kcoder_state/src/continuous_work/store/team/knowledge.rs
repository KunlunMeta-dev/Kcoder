//! A publication retains only evidence references in its owning graph.
//! The source proof and its current access checks remain authoritative.
use super::*;
use kcoder_types::team_work::library::{
    TeamAudience, TeamCitation, TeamKnowledgeHit, TeamShareSpec,
};
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Grant {
    request_id: String,
    revision: u64,
    spec: TeamShareSpec,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(super) struct Publication {
    result_id: String,
    attempt_id: String,
    author: String,
    granted_at: u64,
    expires_at: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    grant: Option<Grant>,
}
const THIRTY_DAYS: u64 = 30 * 86_400;
fn now() -> Result<u64> {
    Ok(SystemTime::now().duration_since(UNIX_EPOCH)?.as_secs())
}
impl Publication {
    fn valid_for(&self, root: &WorkIdentity, graph: &TeamGraph, node: &str) -> bool {
        graph.state == G::Completed
            && graph.result_id.as_ref() == Some(&self.result_id)
            && self.author == root.scope.account_id
            && self.expires_at.checked_sub(self.granted_at)
                == Some(
                    self.grant
                        .as_ref()
                        .map_or(THIRTY_DAYS, |g| u64::from(g.spec.days) * 86400),
                )
            && graph
                .attempts
                .iter()
                .rev()
                .find(|a| a.node_id == node)
                .is_some_and(|a| a.state == A::Verified && a.attempt_id == self.attempt_id)
    }
}
pub(super) fn validate(entry: &Entry, ledger: &TeamLedger) -> Result<()> {
    for (node, reference) in &entry.knowledge {
        ensure!(
            reference.valid_for(&entry.root, &entry.graph, node),
            "team_publication_invalid"
        );
        if let Some(grant) = &reference.grant {
            let method = "team/library/save";
            let key = hash(&(&entry.root, method, &grant.request_id))?;
            let receipt = ledger
                .operations
                .get(&key)
                .context("team_publication_invalid")?;
            let command = TeamCommand::Share {
                graph_id: entry.graph.graph_id.clone(),
                revision: grant.revision,
                result_id: reference.result_id.clone(),
                node_id: node.clone(),
                attempt_id: reference.attempt_id.clone(),
                spec: grant.spec.clone(),
            };
            ensure!(
                grant.spec.valid()
                    && grant.revision < entry.graph.graph_revision
                    && valid_id(&grant.request_id)
                    && receipt.operation.method == method
                    && receipt.operation.graph_id == entry.graph.graph_id
                    && receipt.operation.request_id == grant.request_id
                    && receipt.digest == hash(&(&entry.root, &entry.graph.thread_id, &command))?,
                "team_publication_invalid"
            );
        }
    }
    Ok(())
}

pub(super) fn share(
    items: &mut BTreeMap<String, Publication>,
    root: &WorkIdentity,
    graph: &TeamGraph,
    command: &TeamCommand,
    request: &str,
) -> Result<()> {
    let TeamCommand::Share {
        result_id,
        node_id,
        attempt_id,
        spec,
        revision,
        ..
    } = command
    else {
        bail!("invalid_action")
    };
    ensure!(
        spec.valid()
            && valid_id(request)
            && graph.state == G::Completed
            && graph.result_id.as_ref() == Some(result_id)
            && graph
                .attempts
                .iter()
                .rev()
                .find(|a| a.node_id == *node_id)
                .is_some_and(|a| a.state == A::Verified && a.attempt_id == *attempt_id),
        "stale_review"
    );
    let time = now()?;
    items.insert(
        node_id.clone(),
        Publication {
            result_id: result_id.clone(),
            attempt_id: attempt_id.clone(),
            author: root.scope.account_id.clone(),
            granted_at: time,
            expires_at: time
                .checked_add(u64::from(spec.days) * 86400)
                .context("invalid_time")?,
            grant: Some(Grant {
                request_id: request.into(),
                spec: spec.clone(),
                revision: *revision,
            }),
        },
    );
    Ok(())
}
pub(super) fn apply(
    publications: &mut BTreeMap<String, Publication>,
    root: &WorkIdentity,
    graph: &TeamGraph,
    node: &str,
    result: &str,
    action: &str,
) -> Result<()> {
    ensure!(
        graph.state == G::Completed && graph.result_id.as_deref() == Some(result),
        "stale_review"
    );
    let attempt = graph
        .attempts
        .iter()
        .rev()
        .find(|a| a.node_id == node)
        .filter(|a| a.state == A::Verified)
        .context("stale_review")?;
    match action {
        "publish" => {
            ensure!(
                publications.get(node).is_none_or(|r| r.grant.is_none()),
                "stale_review"
            );
            let time = now()?;
            publications.insert(
                node.into(),
                Publication {
                    result_id: result.into(),
                    attempt_id: attempt.attempt_id.clone(),
                    author: root.scope.account_id.clone(),
                    granted_at: time,
                    expires_at: time.checked_add(THIRTY_DAYS).context("invalid_time")?,
                    grant: None,
                },
            );
        }
        "revoke" => {
            publications.remove(node);
        }
        _ => bail!("invalid_action"),
    }
    Ok(())
}

impl ContinuousWorkStore {
    /// The caller must also check the original thread permissions before
    /// resolving evidence. No index or cached result can supply its content.
    pub fn team_knowledge(
        &self,
        root: &WorkIdentity,
        graph: &TeamGraph,
    ) -> Result<Vec<(String, String, String)>> {
        self.read(|data| {
            let entry = data
                .team
                .as_ref()
                .context("team_graph_missing")?
                .get(root, &graph.graph_id)?;
            ensure!(
                graph.state == G::Completed
                    && graph == &entry.graph
                    && entry.basis == demands(data, root, &graph.thread_id, &graph.nodes)?,
                "stale_review"
            );
            validate(entry, data.team.as_ref().context("team_graph_missing")?)?;
            let time = now()?;
            entry
                .knowledge
                .iter()
                .filter(|(_, p)| p.grant.is_none() && p.granted_at <= time && time < p.expires_at)
                .map(|(node, p)| {
                    Ok((
                        node.clone(),
                        p.attempt_id.clone(),
                        entry
                            .proofs
                            .get(&p.attempt_id)
                            .context("team_proof_missing")?
                            .clone(),
                    ))
                })
                .collect()
        })
    }
}

impl ContinuousWorkStore {
    /// Return locators first, text only for already authorized IDs. Every
    /// resolution repeats scope, revision, validity and source demand checks
    /// from the current ledger. A reused path or republished node cannot
    /// silently inherit an old lookup key.
    pub fn team_library_snapshot(
        &self,
        root: &WorkIdentity,
        viewer: &TeamGraph,
        audience: TeamAudience,
        include: Option<&BTreeSet<String>>,
    ) -> Result<Vec<TeamKnowledgeHit>> {
        self.read(|data| {
            original(data, root, &viewer.thread_id)?;
            let ledger = data.team.as_ref().context("team_graph_missing")?;
            let reader = ledger.get(root, &viewer.graph_id)?;
            ensure!(reader.graph == *viewer, "stale_revision");
            let t = now()?;
            let mut rows = Vec::new();
            for entry in ledger.graphs.values() {
                let source = &entry.graph;
                if entry.knowledge.is_empty()
                    || entry.root.scope != root.scope
                    || (audience != TeamAudience::Team && entry.root != *root)
                    || (audience == TeamAudience::Personal && source.graph_id != viewer.graph_id)
                    || source.state != G::Completed
                    || !demands(data, &entry.root, &source.thread_id, &source.nodes)
                        .is_ok_and(|b| b == entry.basis)
                {
                    continue;
                }
                for (node, reference) in &entry.knowledge {
                    let Some(grant) = &reference.grant else {
                        continue;
                    };
                    if grant.spec.audience != audience
                        || t < reference.granted_at
                        || t >= reference.expires_at
                        || !reference.valid_for(&entry.root, source, node)
                    {
                        continue;
                    }
                    let id = hash(&(
                        "team-library-v1",
                        &entry.root,
                        &source.graph_id,
                        node,
                        reference,
                    ))?;
                    if include.is_some_and(|ids| !ids.contains(&id)) {
                        continue;
                    }
                    ensure!(rows.len() < 256, "team_library_capacity");
                    let text = if include.is_some() {
                        entry
                            .proofs
                            .get(&reference.attempt_id)
                            .context("team_proof_missing")?
                            .clone()
                    } else {
                        String::new()
                    };
                    rows.push(TeamKnowledgeHit {
                        citation: TeamCitation {
                            id,
                            graph_id: source.graph_id.clone(),
                            source_revision: source.graph_revision,
                            work_id: entry.root.work_id.clone(),
                            thread_id: source.thread_id.clone(),
                            node_id: node.clone(),
                            attempt_id: reference.attempt_id.clone(),
                            result_id: reference.result_id.clone(),
                            author: reference.author.clone(),
                            granted_at: reference.granted_at,
                            expires_at: reference.expires_at,
                            spec: grant.spec.clone(),
                        },
                        text,
                        conflicting: false,
                    });
                }
            }
            Ok(rows)
        })
    }
}
