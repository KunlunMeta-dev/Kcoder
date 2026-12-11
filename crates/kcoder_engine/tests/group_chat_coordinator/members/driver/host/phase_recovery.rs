//! Kill only the process holding each exact room lease, then reopen its confirmed prefix.

use super::*;
use kcoder_engine::group_chat::coordinator::GroupHostError;
use std::os::unix::process::ExitStatusExt;

const CHILD_PHASE: &str = "KCODER_GROUP_HOST_TEST_PHASE";
const SEALED_CANARY: &str = "phase recovery keeps this ballot private";
const PHASES: [Phase; 12] = [
    Phase::Configuring,
    Phase::Proposing,
    Phase::Reviewing,
    Phase::Discussing,
    Phase::ListingDecisions,
    Phase::Voting,
    Phase::UserResolving,
    Phase::Drafting,
    Phase::Auditing,
    Phase::AwaitingFinal,
    Phase::Finalized,
    Phase::Closed,
];

fn takes_provider_work(phase: Phase) -> bool {
    matches!(
        phase,
        Phase::Proposing
            | Phase::Reviewing
            | Phase::Discussing
            | Phase::ListingDecisions
            | Phase::Voting
            | Phase::Drafting
            | Phase::Auditing
    )
}

fn reopens_paused(phase: Phase) -> bool {
    !matches!(phase, Phase::Configuring | Phase::Finalized | Phase::Closed)
}

fn prefix(phase: Phase) -> Script {
    let mut script = Script::new();
    if phase == Phase::Configuring {
        return script;
    }
    script.phase(Phase::Proposing);
    if phase == Phase::Proposing {
        return script;
    }
    script.call("ready-proposal-1", "m1", Purpose::Proposal {}, proposal());
    script.call("ready-proposal-2", "m2", Purpose::Proposal {}, proposal());
    script.phase(Phase::Reviewing);
    if phase == Phase::Reviewing {
        return script;
    }
    script.call(
        "ready-review-1",
        "m1",
        Purpose::Review {},
        review(&["ready-proposal-2"]),
    );
    script.call(
        "ready-review-2",
        "m2",
        Purpose::Review {},
        review(&["ready-proposal-1"]),
    );
    script.phase(Phase::Discussing);
    if phase == Phase::Discussing {
        return script;
    }
    script.phase(Phase::ListingDecisions);
    if phase == Phase::ListingDecisions {
        return script;
    }
    script.call(
        "ready-list",
        "m1",
        Purpose::ListDecisions {},
        decision_list(vec![draft("d1", 1, &["a", "b"])]),
    );
    script.ok(Event::DecisionsConfirmed(DecisionsConfirmed {
        decisions: vec![revision_ref("d1", 1)],
    }));
    script.phase(Phase::Voting);
    let roster = ["m1", "m2", "m3"];
    script.ok(script.voting_open(1, &roster, &[("d1", 1)]));
    if phase == Phase::Voting {
        return script;
    }
    script.ok(reveal(
        1,
        &roster,
        vec![decision_reveal(
            "d1",
            1,
            &["a", "b"],
            Vec::new(),
            roster.len(),
        )],
    ));
    script.phase(Phase::UserResolving);
    if phase == Phase::UserResolving {
        return script;
    }
    script.ok(Event::DecisionResolved(UserResolution {
        source: Default::default(),
        decision_id: decision_id("d1"),
        option_revision: 1,
        chosen: option_id("a"),
        overrode_tally: false,
        adopted_without_user: false,
        adjudicator: None,
        rationale: None,
    }));
    script.phase(Phase::Drafting);
    if phase == Phase::Drafting {
        return script;
    }
    script.call(
        "ready-draft",
        "m1",
        Purpose::Draft { plan_version: 1 },
        plan_submission(1, 'a'),
    );
    script.phase(Phase::Auditing);
    if phase == Phase::Auditing {
        return script;
    }
    script.call(
        "ready-audit-1",
        "m2",
        Purpose::Audit { plan_version: 1 },
        audit_report(1, 'a'),
    );
    script.call(
        "ready-audit-2",
        "m3",
        Purpose::Audit { plan_version: 1 },
        audit_report(1, 'a'),
    );
    script.phase(Phase::AwaitingFinal);
    if phase == Phase::AwaitingFinal {
        return script;
    }
    script.ok(plan_final(1, 'a', false));
    if phase == Phase::Closed {
        script.ok(Event::RoomClosed(RoomClosed {
            closed_from: Phase::Finalized,
        }));
    }
    script
}

#[tokio::test]
async fn room_host_phase_crash_child() {
    let Some(root) = std::env::var_os(CHILD_ROOT).map(std::path::PathBuf::from) else {
        return;
    };
    let phase: Phase = serde_json::from_str(&std::env::var(CHILD_PHASE).unwrap()).unwrap();
    let room = GroupRoomId::new(std::env::var(CHILD_ROOM).unwrap());
    let history_root = root.join("history");
    let history = history_root.join(format!("{}.jsonl", room.as_str()));
    let session = kcoder_state::session_dir_path(&history_root, room.as_str());
    let observed = Arc::new(Mutex::new(Vec::new()));
    let (engines, _) = room_engines_with_dispatch_witness(
        &session,
        &root.join("workspace"),
        room.clone(),
        true,
        phase == Phase::Discussing,
        false,
        Some(observed.clone()),
    );
    let mut host = GroupRoomHost::reopen(&history, room, 100).unwrap();
    assert_eq!(host.projection().unwrap().room().unwrap().phase, phase);
    if reopens_paused(phase) {
        let sequence = host.projection().unwrap().applied_through();
        committed(
            host.command(sequence, 101, GroupRoomCommand::Resume)
                .unwrap(),
        );
    }
    if takes_provider_work(phase) {
        let mut running = false;
        for at_ms in 102..614 {
            let _ = host.step(at_ms, |member| engines.get(member)).unwrap();
            let state = host.projection().unwrap();
            assert_eq!(state.room().unwrap().phase, phase);
            // The dispatch record is read in its own scope so its lock never spans the yield.
            running = {
                let dispatched = observed.lock().unwrap();
                state.unresolved_calls().any(|call| {
                    dispatched.contains(&call.start.call_id)
                        && (phase != Phase::Discussing
                            || matches!(call.start.purpose, Purpose::Speak { .. }))
                })
            };
            if running {
                break;
            }
            tokio::task::yield_now().await;
        }
        assert!(
            running,
            "phase did not start a real held provider request: {phase:?}"
        );
    }
    let projection = host.projection().unwrap();
    let live: Vec<_> = projection
        .unresolved_calls()
        .map(|call| call.start.call_id.clone())
        .collect();
    let witness = serde_json::to_vec(&(phase, projection.applied_through(), live)).unwrap();
    PrivateDirectory::open_existing(&root)
        .unwrap()
        .atomic_replace(OsStr::new("live-owner"), &witness)
        .unwrap();
    std::future::pending::<()>().await;
}

#[tokio::test]
async fn sigkill_reopens_each_phase_without_replaying_an_owned_call() {
    for phase in PHASES {
        let (fixture, host) = HostedRoom::new();
        let mut writer = GroupProjectionWriter::new(
            GroupEventLog::open_existing(&fixture.session()).unwrap(),
            fixture.room.clone(),
        );
        let script = prefix(phase);
        for row in script.rows.iter().skip(1) {
            committed(
                writer
                    .append(
                        row.sequence() - 1,
                        row.at_ms(),
                        row.known_event().unwrap().clone(),
                    )
                    .unwrap(),
            );
        }
        if phase == Phase::Voting {
            let vote = script.started(
                "sealed-before-kill",
                "m1",
                Purpose::Ballot { ballot_revision: 1 },
            );
            let sequence = committed(
                writer
                    .append(script.last(), 90, Event::CallStarted(vote.clone()))
                    .unwrap(),
            )
            .identity
            .sequence();
            let mut coordinator = GroupCoordinator::new(writer);
            let mut store =
                GroupBallotCoordinator::open_existing(&fixture.session(), fixture.room.clone())
                    .unwrap();
            let records = [PrivateBallotRecord::new(
                SealedBallotRef::new("phase-recovery-private-reference"),
                vote.call_id.clone(),
                Ballot {
                    decision_id: decision_id("d1"),
                    member_id: member("m1"),
                    option_revision: 1,
                    ballot_revision: 1,
                    choice: BallotChoice::Ranked {
                        ranking: vec![option_id("a"), option_id("b")],
                    },
                    reason: SEALED_CANARY.into(),
                },
            )];
            let GroupSealOutcome::Append(append) = coordinator
                .seal_ballots(
                    &mut store,
                    sequence,
                    91,
                    GroupBallotSubmission {
                        call_id: &vote.call_id,
                        records: &records,
                        usage: measured(100),
                        duration_ms: Some(1),
                    },
                )
                .unwrap()
            else {
                panic!("expected a real sealed ballot before the kill");
            };
            committed(append);
        } else {
            drop(writer);
        }
        drop(host);
        let mut child = OwnedChild(
            Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "members::driver::host::phase_recovery::room_host_phase_crash_child",
                    "--nocapture",
                ])
                .env(CHILD_ROOT, fixture.root.path())
                .env(CHILD_ROOM, fixture.room.as_str())
                .env(CHILD_PHASE, serde_json::to_string(&phase).unwrap())
                .stdin(Stdio::null())
                .spawn()
                .unwrap(),
        );
        let mark = fixture.root.path().join("live-owner");
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        while !mark.is_file() {
            assert!(
                child.0.try_wait().unwrap().is_none(),
                "phase owner exited early: {phase:?}"
            );
            assert!(
                std::time::Instant::now() < deadline,
                "missing phase owner witness: {phase:?}"
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        let (witness_phase, sequence, active): (Phase, u64, Vec<GroupCallId>) =
            serde_json::from_slice(&fs::read(mark).unwrap()).unwrap();
        assert_eq!(witness_phase, phase);
        assert_eq!(!active.is_empty(), takes_provider_work(phase));
        assert!(fixture.lease_is_busy());
        let Err(GroupHostError::Ownership(error)) =
            GroupRoomHost::reopen(&fixture.history, fixture.room.clone(), 700)
        else {
            panic!("the live phase owner must prevent recovery: {phase:?}");
        };
        assert_eq!(error.to_string(), "group session is already owned");
        let mut reader =
            GroupProjectionReader::open(&fixture.session(), fixture.room.clone()).unwrap();
        reader.refresh().unwrap();
        let original = reader.projection();
        assert_eq!(original.applied_through(), sequence);
        assert_eq!(original.unresolved_calls().count(), active.len());
        let call_count = original.calls().count();
        let plan = original.room().unwrap().plan.clone();
        let decisions = original.room().unwrap().decisions.clone();
        let private_receipts = original.open_voting().map(|round| round.receipts.clone());
        if phase == Phase::Voting {
            assert_eq!(private_receipts.as_ref().unwrap().len(), 1);
        }
        let discussion_floor = original.room().unwrap().floor.holder.clone();
        assert_eq!(discussion_floor.is_some(), phase == Phase::Discussing);
        child.0.kill().unwrap();
        assert_eq!(child.0.wait().unwrap().signal(), Some(libc::SIGKILL));
        // Waiting for the process does not prove every inherited lease descriptor closed.
        fixture.wait_for_lease_release().await;

        let mut host = GroupRoomHost::reopen(&fixture.history, fixture.room.clone(), 700).unwrap();
        let recovered = host.projection().unwrap();
        let room = recovered.room().unwrap();
        assert_eq!(room.phase, phase);
        assert_eq!(
            room.paused,
            reopens_paused(phase).then_some(PauseReason::HostRestarted)
        );
        assert!(room.floor.holder.is_none());
        assert_eq!(room.plan, plan);
        assert_eq!(room.decisions, decisions);
        assert_eq!(
            recovered.open_voting().map(|round| round.receipts.clone()),
            private_receipts
        );
        if phase == Phase::Voting {
            let public_events = reader.read_confirmed_events(0, 128).unwrap();
            assert!(
                !serde_json::to_string(&public_events)
                    .unwrap()
                    .contains(SEALED_CANARY)
            );
            assert!(recovered.voting_rounds().all(|round| round.end.is_none()));
        }
        assert_eq!(recovered.calls().count(), call_count);
        assert_eq!(recovered.unresolved_calls().count(), 0);
        for call_id in active {
            let settled = recovered
                .call(&call_id)
                .unwrap()
                .settlement
                .as_ref()
                .unwrap();
            assert_eq!(
                settled.settled.cancel_reason,
                Some(GroupCallCancelReason::HostRestarted)
            );
            assert_eq!(settled.settled.usage, GroupCallUsage::Unknown {});
            assert!(settled.settled.submission.is_none());
        }
        let recovered_sequence = recovered.applied_through();
        assert!(matches!(
            host.step(701, |_| panic!("recovery must not start a provider"))
                .unwrap(),
            GroupDriverStep::Idle { .. }
        ));
        drop(host);
        let reopened = GroupRoomHost::reopen(&fixture.history, fixture.room, 702).unwrap();
        assert_eq!(
            reopened.projection().unwrap().applied_through(),
            recovered_sequence
        );
    }
}
