//! Reuse the native coordinator for every existing source. A host-side
//! snapshot alone cannot create an owner. The State transaction consumes
//! the exact immutable batch only after the resident gates are held.
use super::*;
use kcoder_engine::continuous_work::{
    AutomaticLimits, AutomaticUsage, Condition, Trigger, TurnObservation, Verification,
    coordinator::{HostObservations, PreparedContinuation, prepare_claim},
};
use kcoder_state::continuous_work::TeamCandidate;
use kcoder_types::team_work::MAX_ATTEMPTS;

pub(super) struct Admission {
    pub(super) executor: Executor,
    _gates: Arc<Gates>,
}

pub(super) struct Gates {
    activity: Arc<tokio::sync::OwnedMutexGuard<()>>,
    _idle: kcoder_engine::background::BackgroundIdleReservation,
}

pub(super) type Batch = Vec<(wire::TeamAttempt, Admission)>;

/// This marker is used only before the transaction. It cannot classify a
/// failed write or a lost reply as permission to dispatch a second request.
#[derive(Debug)]
struct Busy;

impl std::fmt::Display for Busy {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("team_gate_contended")
    }
}

impl std::error::Error for Busy {}

pub(super) fn recheck_delay(error: &anyhow::Error, n: u8) -> Option<Duration> {
    (error.is::<Busy>() && n < 5).then(|| Duration::from_millis(50_u64 << n))
}

fn source_gate(
    host: &Host,
    graph_id: &str,
    owner: &continuous_work_mutation::ResidentTarget,
    candidate: &TeamCandidate,
) -> Result<Admission> {
    let node = candidate.node();
    let thread = &node.source_thread_id;
    let activity = owner.activity_gate.clone().try_lock_owned().context(Busy)?;
    verify_owner(owner, thread)?;
    ensure!(
        pilot(&owner.engine)
            && owner.engine.state.cwd() == host.engine.state.cwd()
            && owner.engine.settings_persistence_path() == host.engine.settings_persistence_path(),
        "scope_mismatch"
    );
    let idle = owner.engine.try_reserve_managed_work_idle().context(Busy)?;
    host.scope.verify()?;
    host.store
        .team_dependencies(&host.root, graph_id, &node.node_id)?;
    if let Some(reference) = &node.expert {
        integrations::agent_tasks::team_text_role(&owner.engine, reference)
            .context("team_expert_unavailable")?;
    }
    if let Some(revision) = candidate.revision() {
        host.check(thread, &node.work_id)?;
        ensure!(
            host.store
                .active_claim(&host.root.scope, &node.work_id)?
                .is_none(),
            "team_work_busy"
        );
        let (failures, stalls) = {
            let settings = owner
                .engine
                .settings
                .read()
                .map_err(|_| anyhow::anyhow!("team_policy_unavailable"))?;
            (
                settings.orchestrate.continuation.max_consecutive_failures as u64,
                settings.orchestrate.continuation.max_stalled_rounds as u64,
            )
        };
        // A confirmed graph has its own bounded turns. This authorization
        // neither enables general automatic Goal continuation nor borrows a
        // user's answer to a pending interaction.
        let observed = HostObservations {
            binding: Verification::Verified,
            authority: Verification::Verified,
            dispatch_enabled: pilot(&owner.engine),
            turn: TurnObservation::Idle,
            reconciliation: Condition::Clear,
            question: if (owner.interactions_clear)() {
                Condition::Clear
            } else {
                Condition::Blocked
            },
            question_answer_matches: false,
            dependency: Condition::Clear,
            independent_dependency: false,
            trigger: Trigger::AutomaticContinuation,
            automatic_limits: Some(AutomaticLimits {
                max_turns: MAX_ATTEMPTS as u64,
                max_consecutive_failures: failures,
                max_stalled_rounds: stalls,
            }),
            automatic_usage: Some(AutomaticUsage::from(revision)),
        };
        let PreparedContinuation::Claim(prepared) = prepare_claim(
            &host.store,
            &host.root.scope,
            &node.work_id,
            thread,
            candidate.attempt_id(),
            observed,
        )?
        else {
            bail!("team_claim_blocked");
        };
        ensure!(
            prepared.matches_team_candidate(&host.root.scope, candidate),
            "stale_assignment"
        );
    } else {
        activation::fresh(host, owner, node)?;
    }
    let executor = Executor::for_node(&owner.engine, node)?;
    ensure!(
        executor.binding() == candidate.executor(),
        "team_executor_changed"
    );
    Ok(Admission {
        executor,
        _gates: Arc::new(Gates {
            activity: Arc::new(activity),
            _idle: idle,
        }),
    })
}

pub(super) fn reserve(
    host: &Host,
    graph: &wire::TeamGraph,
    owners: &Residents,
    root: &continuous_work_mutation::ResidentTarget,
    project_reader: &mut std::sync::Weak<Gates>,
) -> Result<(Batch, bool)> {
    let slots = team_executor::limits()?.map_or(team_executor::DEFAULT_TEAM_SLOTS, |limits| {
        limits.account.slots.min(limits.machine.slots)
    }) as usize;
    let batch = host
        .store
        .team_prepare_batch(&host.root, &graph.graph_id, slots)?;
    ensure!(
        batch.graph_revision() == graph.graph_revision,
        "stale_revision"
    );
    let waiting = batch.waiting();
    if batch.candidates().is_empty() {
        return Ok((vec![], waiting));
    }
    // A new batch may overlap this run's own tool-free project readers.
    // A weak reference lets the last attempt release both gates immediately.
    let mut reader = project_reader.upgrade();
    let root_gate = match &reader {
        Some(gates) => gates.activity.clone(),
        None => Arc::new(root.activity_gate.clone().try_lock_owned().context(Busy)?),
    };
    verify_owner(root, &host.thread)?;
    let mut gates = BTreeMap::new();
    for row in batch.candidates() {
        let owner = owners
            .get(&row.node().source_thread_id)
            .context("source_not_resident")?;
        if row.node().is_reserved_member() {
            // Only tool-free text reports may share the project reader.
            verify_owner(owner, &host.thread)?;
            ensure!(
                row.revision().is_none()
                    && pilot(&owner.engine)
                    && owner.engine.state.cwd() == host.engine.state.cwd()
                    && owner.engine.settings_persistence_path()
                        == host.engine.settings_persistence_path(),
                "scope_mismatch"
            );
            if reader.is_none() {
                let gates = Arc::new(Gates {
                    activity: root_gate.clone(),
                    _idle: root.engine.try_reserve_managed_work_idle().context(Busy)?,
                });
                *project_reader = Arc::downgrade(&gates);
                reader = Some(gates);
            }
            let executor = Executor::for_node(&owner.engine, row.node())?;
            ensure!(
                !executor.external() && executor.binding() == row.executor(),
                "team_executor_changed"
            );
            host.store
                .team_dependencies(&host.root, &graph.graph_id, &row.node().node_id)?;
            gates.insert(
                row.attempt_id().to_string(),
                Admission {
                    executor,
                    _gates: reader.as_ref().context(Busy)?.clone(),
                },
            );
            continue;
        }
        gates.insert(
            row.attempt_id().to_string(),
            source_gate(host, &graph.graph_id, owner, row)?,
        );
    }
    host.scope.verify()?;
    verify_owner(root, &host.thread)?;
    let reserved = host.store.team_reserve_prepared(batch)?;
    drop(root_gate);
    let waiting = waiting || reserved.is_empty();
    let admissions = reserved
        .into_iter()
        .map(|attempt| {
            let gate = gates
                .remove(&attempt.attempt_id)
                .context("stale_assignment")?;
            Ok((attempt, gate))
        })
        .collect::<Result<_>>()?;
    Ok((admissions, waiting))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_temporary_gate_shortage_can_schedule_another_preflight() {
        let busy = anyhow::Error::new(Busy);
        for index in 0..5 {
            assert!(recheck_delay(&busy, index).is_some());
        }
        assert!(recheck_delay(&busy, 5).is_none());
        for issue in [
            "thread_busy",
            "team_gate_contended",
            "team_unsettled_source",
            "stale_revision",
            "team_execution_revoked",
            "team_assignment_conflict",
        ] {
            assert!(recheck_delay(&anyhow::anyhow!(issue), 0).is_none());
        }
    }
}
