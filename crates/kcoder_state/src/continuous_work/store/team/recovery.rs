//! Restart reconciliation is explicit host maintenance. Queries must not
//! acquire a writer lease, release a claim or wake an executor.
use super::*;

// Unlike a native turn or an external executor, a reserved report has no
// child process or tool authority which could outlive its owning scheduler.
fn interrupted_reader(entry: &Entry, a: &TeamAttempt) -> bool {
    entry.root.work_id.starts_with("team-project-")
        && a.state == A::Uncertain
        && a.uncertainty == Some(TeamUncertainty::HostInterrupted)
        && !entry.locally_ended.contains(&a.attempt_id)
        && entry
            .graph
            .nodes
            .iter()
            .any(|n| n.node_id == a.node_id && n.is_reserved_member())
        && entry
            .preparations
            .get(&a.node_id)
            .is_some_and(|p| p.active() && p.attempt.as_ref() == Some(&a.attempt_id))
}

fn interrupted(entry: &Entry) -> bool {
    integration::pending(entry) || entry.graph.state == G::Running
        // Older owners could pause at the generation limit or leave a
        // cancelled sibling behind an independently failed attempt.
        || (matches!(entry.graph.state, G::Paused | G::Failed)
            && entry.graph.attempts.iter().any(|a| match a.state {
                A::Superseded => a.generation >= MAX_NODE_ATTEMPTS as u32,
                A::Cancelled => entry.graph.state == G::Paused || a.generation < MAX_NODE_ATTEMPTS as u32,
                _ => false,
            }))
        || entry
            .graph
            .attempts
            .iter()
            .any(|a| matches!(a.state, A::Starting | A::Running | A::Reserved)
                || interrupted_reader(entry, a))
}

impl ContinuousWorkStore {
    pub fn team_lock(&self, id: &str) -> Result<Option<kcoder_config::PrivateFileLock>> {
        self.namespace.team_lock(id)
    }

    /// A free advisory lock proves only that this scheduler is gone. An
    /// already dispatched model/tool may still be working elsewhere.
    pub fn team_recover(&self, scope: &WorkScope) -> Result<usize> {
        scope.validate_shape().map_err(anyhow::Error::msg)?;
        let pending = self.read(|data| {
            Ok(data
                .team
                .iter()
                .flat_map(|l| l.graphs.values())
                .filter(|e| e.root.scope == *scope && interrupted(e))
                .map(|e| {
                    (
                        e.root.clone(),
                        e.graph.graph_id.clone(),
                        e.graph.graph_revision,
                    )
                })
                .collect::<Vec<_>>())
        })?;
        let mut changed = 0;
        for (root, id, revision) in pending {
            let Some(_lease) = self.team_lock(&id)? else {
                continue;
            };
            changed += self.update(|d| {
                let mut ledger = d.team.take().context("team_graph_missing")?;
                ledger.get(&root, &id)?;
                let e = ledger.graphs.get_mut(&id).context("team_graph_missing")?;
                if e.graph.graph_revision != revision || !interrupted(e) {
                    return Ok((0, false));
                }
                if integration::pending(e) {
                    integration::recover(e)?;
                    d.team = Some(ledger);
                    return Ok((1, true));
                }
                for a in &mut e.graph.attempts {
                    match a.state {
                        A::Reserved => {
                            let n = e
                                .graph
                                .nodes
                                .iter()
                                .find(|n| n.node_id == a.node_id)
                                .context("team_node_missing")?;
                            if let Some(owner) = e.owners.remove(&a.attempt_id) {
                                Self::release_claim_in(
                                    d,
                                    scope,
                                    &n.work_id,
                                    &a.attempt_id,
                                    owner.owner_epoch,
                                    ClaimSettlement::Abandoned,
                                )?;
                            } else {
                                let prep = e
                                    .preparations
                                    .get_mut(&a.node_id)
                                    .context("team_missing_preparation")?;
                                ensure!(
                                    prep.attempt.as_ref() == Some(&a.attempt_id)
                                        && prep.binding.is_none(),
                                    "team_owner_invalid"
                                );
                                prep.attempt = None;
                            }
                            a.state = A::Cancelled;
                        }
                        A::Starting | A::Running => {
                            a.state = A::Uncertain;
                            a.uncertainty = Some(TeamUncertainty::HostInterrupted);
                        }
                        _ => {}
                    }
                }
                for a in &e.graph.attempts {
                    if interrupted_reader(e, a) {
                        e.locally_ended.insert(a.attempt_id.clone());
                    }
                }
                e.graph.state = if e.graph.attempts.iter().any(|a| a.state == A::Uncertain) {
                    G::NeedsReconciliation
                } else if e.graph.state == G::NeedsReconciliation {
                    G::Stopped
                } else {
                    // Only an explicit resume or retry may re-enter a graph
                    // after host loss. Never strand an unlaunched sibling.
                    for a in &mut e.graph.attempts {
                        if matches!(a.state, A::Cancelled | A::Superseded) {
                            a.state = if a.generation < MAX_NODE_ATTEMPTS as u32 {
                                A::Superseded
                            } else {
                                A::Cancelled
                            };
                        }
                    }
                    if e.graph
                        .attempts
                        .iter()
                        .any(|a| matches!(a.state, A::Failed | A::Cancelled))
                    {
                        G::Failed
                    } else {
                        G::Paused
                    }
                };
                bump(&mut e.graph, &mut e.progress_at_ms)?;
                d.team = Some(ledger);
                Ok((1, true))
            })?;
        }
        Ok(changed)
    }
}
