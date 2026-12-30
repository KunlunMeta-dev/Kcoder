use super::*;

const PROJECT: &str = "team-project-reports";

fn slot(id: &str, deps: &[&str]) -> TeamNode {
    TeamNode {
        node_id: id.into(),
        work_id: format!("slot-{id}"),
        source_thread_id: format!("slot-{id}"),
        scope_ref: Some("prepare".into()),
        title: Some(id.into()),
        depends_on: deps.iter().map(|s| (*s).to_owned()).collect(),
        priority: None,
        expert: None,
    }
}

fn start(store: &ContinuousWorkStore, root: &WorkIdentity, nodes: Vec<TeamNode>) -> Result<String> {
    let (g, _) = store.team_command(
        root,
        PROJECT,
        "save",
        TeamCommand::Save {
            title: "Report".into(),
            nodes,
            graph_id: None,
            revision: None,
        },
    )?;
    store.team_command(
        root,
        PROJECT,
        "start",
        TeamCommand::Start {
            graph_id: g.graph_id.clone(),
            revision: g.graph_revision,
        },
    )?;
    Ok(g.graph_id)
}

fn stop(store: &ContinuousWorkStore, root: &WorkIdentity, g: &TeamGraph) -> Result<TeamGraph> {
    let (stopped, _) = store.team_command(
        root,
        PROJECT,
        "stop",
        TeamCommand::Control {
            graph_id: g.graph_id.clone(),
            revision: g.graph_revision,
            action: "stop".into(),
        },
    )?;
    Ok(stopped)
}

#[test]
fn team_report_stop_keeps_unknown_evidence_without_spending_local_slots() -> Result<()> {
    for crash in [false, true] {
        let (tmp, store, root, _) = named_fixture(PROJECT, vec![])?;
        let store = store.with_studio_projects();
        let id = start(&store, &root, vec![slot("A", &[]), slot("B", &["A"])])?;
        let attempt = store.team_reserve(&root, &id, 4)?.remove(0);
        store.team_launch(&root, &id, &attempt.attempt_id)?;
        assert_eq!(store.team_occupied_slots()?, 1);
        if crash {
            assert_eq!(store.team_recover(&scope())?, 1);
        } else {
            store.team_interrupted(
                &root,
                &id,
                &attempt.attempt_id,
                TeamUncertainty::StreamInterrupted,
            )?;
        }
        let current = store.team_read(&root, PROJECT, &id)?.0;
        assert_eq!(current.state, TeamGraphState::NeedsReconciliation);
        assert_eq!(store.team_occupied_slots()?, 0);
        let stopped = stop(&store, &root, &current)?;
        assert_eq!(stopped.state, TeamGraphState::NeedsReconciliation);
        assert!(stopped.graph_revision > current.graph_revision);
        assert_eq!(stopped.attempts, current.attempts);
        assert_eq!(stopped.attempts[0].state, TeamAttemptState::Uncertain);
        assert_eq!(
            stopped.attempts[0].uncertainty,
            Some(if crash {
                TeamUncertainty::HostInterrupted
            } else {
                TeamUncertainty::StreamInterrupted
            })
        );
        let reopened = ContinuousWorkStore::open_studio_for_recovery(tmp.path())?.unwrap();
        assert_eq!(reopened.team_recover(&scope())?, 0);
        assert_eq!(reopened.team_read(&root, PROJECT, &id)?.0, stopped);
        assert_eq!(
            reopened
                .team_read_projected(&root, PROJECT, &id, true)?
                .0
                .stop_requested,
            Some(true)
        );
        assert!(reopened.team_reserve(&root, &id, 4).is_err());
        assert!(
            reopened
                .team_finish(&root, &id, &attempt.attempt_id, Some("late"))
                .is_err()
        );
        assert!(
            reopened
                .team_command(
                    &root,
                    PROJECT,
                    "retry",
                    TeamCommand::Retry {
                        graph_id: id,
                        revision: stopped.graph_revision,
                        node_id: attempt.node_id,
                        attempt_id: attempt.attempt_id,
                    },
                )
                .is_err()
        );
    }
    Ok(())
}

#[test]
fn team_report_failure_does_not_freeze_an_independent_branch_or_replay_a_predecessor() -> Result<()>
{
    for invalid_first in [true, false] {
        let (_tmp, store, root, _) = named_fixture(PROJECT, vec![])?;
        let store = store.with_studio_projects();
        let id = start(
            &store,
            &root,
            vec![
                slot("A", &[]),
                slot("B", &[]),
                slot("C", &["B"]),
                slot("D", &["A", "B"]),
            ],
        )?;
        let items = store.team_reserve(&root, &id, 4)?;
        let [a, b] = items.as_slice() else {
            panic!("expected A and B")
        };
        assert_eq!(a.node_id, "A");
        assert_eq!(b.node_id, "B");
        let fail = || {
            store.team_invalid_report(
                &root,
                &id,
                &a.attempt_id,
                TeamReportFailure::Truncated,
                None,
            )
        };
        assert!(fail().is_err(), "a reserved attempt has no provider result");
        store.team_launch(&root, &id, &a.attempt_id)?;
        store.team_launch(&root, &id, &b.attempt_id)?;
        let finish = || store.team_finish(&root, &id, &b.attempt_id, Some("B proof"));
        if invalid_first {
            assert_eq!(fail()?.state, TeamGraphState::Running);
            finish()?;
        } else {
            finish()?;
            assert_eq!(fail()?.state, TeamGraphState::Running);
        }
        assert!(store.team_dependencies(&root, &id, "D").is_err());
        let ready = store.team_reserve(&root, &id, 4)?;
        assert_eq!(ready.len(), 1);
        let c = &ready[0];
        assert_eq!(c.node_id, "C");
        assert_eq!(
            store.team_dependencies(&root, &id, "C")?,
            vec![("B".into(), "B proof".into())]
        );
        store.team_launch(&root, &id, &c.attempt_id)?;
        let failed = store.team_finish(&root, &id, &c.attempt_id, Some("C proof"))?;
        assert_eq!(failed.state, TeamGraphState::Failed);
        assert_eq!(store.team_occupied_slots()?, 0);
        let retry = || TeamCommand::Retry {
            graph_id: id.clone(),
            revision: failed.graph_revision,
            node_id: a.node_id.clone(),
            attempt_id: a.attempt_id.clone(),
        };
        store.team_command(&root, PROJECT, "retry", retry())?;
        let retry_items = store.team_reserve(&root, &id, 4)?;
        assert_eq!(retry_items.len(), 1);
        let next = &retry_items[0];
        assert_eq!(next.node_id, "A");
        assert_eq!(next.generation, 2);
        assert_ne!(next.attempt_id, a.attempt_id);
        assert!(!store.team_apply(&root, PROJECT, "retry", retry())?.2);
        assert!(fail().is_err());
        store.team_launch(&root, &id, &next.attempt_id)?;
        store.team_finish(&root, &id, &next.attempt_id, Some("A proof"))?;
        let last = store.team_reserve(&root, &id, 4)?;
        assert_eq!(last.len(), 1);
        assert_eq!(last[0].node_id, "D");
        assert_eq!(
            store.team_dependencies(&root, &id, "D")?,
            vec![
                ("A".into(), "A proof".into()),
                ("B".into(), "B proof".into())
            ],
        );
        store.team_launch(&root, &id, &last[0].attempt_id)?;
        let done = store.team_finish(&root, &id, &last[0].attempt_id, Some("D proof"))?;
        assert_eq!(done.state, TeamGraphState::WaitingReview);
        assert_eq!(store.team_outputs(&root, &done)?.len(), 4);
    }
    Ok(())
}

#[test]
fn team_report_terminal_invalid_usage_survives_exhaustion_and_reopen() -> Result<()> {
    use kcoder_types::team_work::capacity::{TeamLimits, TeamQuota, TeamRouteMeter};
    let (tmp, store, root, _) = named_fixture(PROJECT, vec![])?;
    let store = store.with_studio_projects();
    let id = start(&store, &root, vec![slot("A", &[])])?;
    let q = TeamQuota {
        slots: 4,
        budget: 12,
    };
    let limits = TeamLimits {
        account: q.clone(),
        project: q.clone(),
        machine: q.clone(),
        role: q,
    };
    for generation in 1..=MAX_NODE_ATTEMPTS {
        let a = store.team_reserve(&root, &id, 4)?.remove(0);
        assert_eq!(a.generation as usize, generation);
        store.team_launch(&root, &id, &a.attempt_id)?;
        let meter = TeamRouteMeter {
            attempt_id: a.attempt_id.clone(),
            provider: "fixture".into(),
            model: "text".into(),
            automatic: false,
            price: None,
            usage: Some(TeamTokenUsage {
                input_tokens: 31,
                output_tokens: 10,
            }),
            estimated_micros: None,
        };
        let failed = store.team_invalid_report(
            &root,
            &id,
            &a.attempt_id,
            TeamReportFailure::Truncated,
            Some(meter),
        )?;
        assert_eq!(failed.state, TeamGraphState::Failed);
        let reopened = ContinuousWorkStore::open_existing(tmp.path())?.unwrap();
        let projected = reopened.team_read_projected(&root, PROJECT, &id, true)?.0;
        assert!(
            projected
                .attempts
                .iter()
                .all(|a| a.report_failure == Some(TeamReportFailure::Truncated))
        );
        let cap =
            reopened.team_capacity_projected(&root, PROJECT, &id, Some(limits.clone()), true)?;
        assert_eq!(cap.meters.len(), generation);
        assert_eq!(cap.project.used as usize, generation);
        assert_eq!(cap.project.active, 0);
        assert_eq!(reopened.team_read(&root, PROJECT, &id)?.0, failed);
        let retry = store.team_command(
            &root,
            PROJECT,
            &format!("again-{generation}"),
            TeamCommand::Retry {
                graph_id: id.clone(),
                revision: failed.graph_revision,
                node_id: a.node_id,
                attempt_id: a.attempt_id,
            },
        );
        if generation < MAX_NODE_ATTEMPTS {
            retry?;
        } else {
            assert!(retry.is_err());
            assert!(store.team_reserve(&root, &id, 4).is_err());
        }
    }
    Ok(())
}

#[test]
fn team_report_unknown_sibling_blocks_new_launch_but_keeps_valid_inflight_text() -> Result<()> {
    let (_tmp, store, root, _) = named_fixture(PROJECT, vec![])?;
    let store = store.with_studio_projects();
    let id = start(
        &store,
        &root,
        vec![slot("A", &[]), slot("B", &[]), slot("C", &[])],
    )?;
    let attempts = store.team_reserve(&root, &id, 4)?;
    let [a, b, c] = attempts.as_slice() else {
        panic!("expected three reservations")
    };
    store.team_launch(&root, &id, &a.attempt_id)?;
    store.team_launch(&root, &id, &b.attempt_id)?;
    store.team_interrupted(
        &root,
        &id,
        &a.attempt_id,
        TeamUncertainty::StreamInterrupted,
    )?;
    assert!(store.team_launch(&root, &id, &c.attempt_id).is_err());
    let fenced = store.team_finish(&root, &id, &c.attempt_id, None)?;
    assert_eq!(fenced.state, TeamGraphState::NeedsReconciliation);
    assert_eq!(fenced.attempts[2].state, TeamAttemptState::Cancelled);
    stop(&store, &root, &fenced)?;
    let settled = store.team_finish(&root, &id, &b.attempt_id, Some("observed"))?;
    assert_eq!(settled.state, TeamGraphState::NeedsReconciliation);
    assert_eq!(settled.attempts[0].state, TeamAttemptState::Uncertain);
    assert_eq!(settled.attempts[1].state, TeamAttemptState::Verified);
    assert_eq!(store.team_occupied_slots()?, 0);
    assert_eq!(
        store
            .team_artifact(
                &root,
                &settled,
                &b.node_id,
                &b.attempt_id,
                b.generation,
                None
            )?
            .text,
        "observed"
    );
    assert!(store.team_outputs(&root, &settled).is_err());
    Ok(())
}

#[test]
fn team_report_existing_source_settles_only_the_reader_claim() -> Result<()> {
    let (_tmp, store, root, nodes) = named_fixture(PROJECT, vec![])?;
    let store = store.with_studio_projects();
    let id = start(&store, &root, nodes[..1].to_vec())?;
    let a = store.team_reserve(&root, &id, 1)?.remove(0);
    store.team_launch(&root, &id, &a.attempt_id)?;
    assert_eq!(
        store.active_claim(&scope(), "a")?.unwrap().claim_id,
        a.attempt_id
    );
    let failed =
        store.team_invalid_report(&root, &id, &a.attempt_id, TeamReportFailure::Empty, None)?;
    assert_eq!(failed.state, TeamGraphState::Failed);
    assert!(store.active_claim(&scope(), "a")?.is_none());
    store.team_command(
        &root,
        PROJECT,
        "retry",
        TeamCommand::Retry {
            graph_id: id.clone(),
            revision: failed.graph_revision,
            node_id: a.node_id,
            attempt_id: a.attempt_id.clone(),
        },
    )?;
    let b = store.team_reserve(&root, &id, 1)?.remove(0);
    assert_eq!(b.generation, 2);
    assert!(
        store
            .team_invalid_report(&root, &id, &a.attempt_id, TeamReportFailure::Empty, None)
            .is_err()
    );
    assert_eq!(
        store.active_claim(&scope(), "a")?.unwrap().claim_id,
        b.attempt_id
    );
    store.team_launch(&root, &id, &b.attempt_id)?;
    assert_eq!(
        store
            .team_finish(&root, &id, &b.attempt_id, Some("validated"))?
            .state,
        TeamGraphState::WaitingReview
    );
    Ok(())
}

#[test]
fn team_report_strict_resume_acknowledges_only_the_seen_failures() -> Result<()> {
    let (_tmp, store, root, _) = named_fixture(PROJECT, vec![])?;
    let store = store.with_studio_projects();
    let nodes = vec![
        slot("A", &[]),
        slot("B", &[]),
        slot("C", &[]),
        slot("D", &["C"]),
    ];
    let policy = |live| TeamHostPolicy {
        report_recovery: true,
        report_strict: Some(true),
        resume_live_reports: live,
        node_executors: nodes
            .iter()
            .map(|n| (n.node_id.clone(), "0".repeat(64)))
            .collect(),
        ..Default::default()
    };
    let (draft, _) = store.team_command(
        &root,
        PROJECT,
        "save",
        TeamCommand::Save {
            title: "strict".into(),
            nodes: nodes.clone(),
            graph_id: None,
            revision: None,
        },
    )?;
    let id = &draft.graph_id;
    store.team_apply_with_policy(
        &root,
        PROJECT,
        "begin",
        TeamCommand::Start {
            graph_id: id.clone(),
            revision: draft.graph_revision,
        },
        policy(false),
    )?;
    let mut readers = store.team_reserve(&root, id, 4)?;
    assert_eq!(readers.len(), 3);
    for reader in &readers {
        store.team_launch(&root, id, &reader.attempt_id)?;
    }
    let c = readers.pop().unwrap();
    let invalid = |a: &TeamAttempt| {
        store.team_invalid_report(&root, id, &a.attempt_id, TeamReportFailure::Truncated, None)
    };
    let resume = |request: &str, g: &TeamGraph, host| {
        store.team_apply_with_policy(
            &root,
            PROJECT,
            request,
            TeamCommand::Control {
                graph_id: id.clone(),
                action: "resume".into(),
                revision: g.graph_revision,
            },
            host,
        )
    };
    let first = invalid(&readers[0])?;
    assert_eq!(first.state, TeamGraphState::Paused);
    assert!(resume("unowned", &first, policy(false)).is_err());
    let mut downgrade = policy(true);
    downgrade.report_strict = None;
    assert!(resume("downgrade", &first, downgrade).is_err());
    let (active, operation, _) = resume("continue", &first, policy(true))?;
    assert_eq!(active.state, TeamGraphState::Running);
    assert_eq!(store.team_occupied_slots()?, 2);
    let second = invalid(&readers[1])?;
    assert_eq!(second.state, TeamGraphState::Paused);
    let replay = resume("continue", &first, policy(true))?;
    assert_eq!(replay, (second.clone(), operation, false));
    assert!(resume("stale", &first, policy(true)).is_err());
    let settled = store.team_finish(&root, id, &c.attempt_id, Some("C proof"))?;
    assert_eq!(settled.state, TeamGraphState::Paused);
    assert!(store.team_reserve(&root, id, 4).is_err());
    assert!(resume("old", &second, policy(false)).is_err());
    resume("again", &settled, policy(false))?;
    let last = store.team_reserve(&root, id, 4)?;
    assert_eq!(last.len(), 1);
    assert_eq!(last[0].node_id, "D");
    store.team_launch(&root, id, &last[0].attempt_id)?;
    let failed = store.team_finish(&root, id, &last[0].attempt_id, Some("D proof"))?;
    assert_eq!(failed.state, TeamGraphState::Failed);
    assert_eq!(store.team_occupied_slots()?, 0);
    Ok(())
}
