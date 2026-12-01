use super::*;

pub(super) fn voting_room() -> Script {
    voting_room_with(vec![
        draft("d1", 1, &["a", "b"]),
        draft("d2", 1, &["x", "y", "z"]),
    ])
}

fn voting_room_with(drafts: Vec<DecisionDraft>) -> Script {
    let mut script = Script::new();
    script.phase(GroupPhase::Proposing);
    script.phase(GroupPhase::Reviewing);
    script.phase(GroupPhase::Discussing);
    script.phase(GroupPhase::ListingDecisions);
    script.call(
        "list",
        "m1",
        Purpose::ListDecisions {},
        decision_list(drafts.clone()),
    );
    script.ok(Event::DecisionsConfirmed(DecisionsConfirmed {
        decisions: drafts
            .iter()
            .map(|draft| revision_ref(draft.decision_id.as_str(), 1))
            .collect(),
    }));
    script.phase(GroupPhase::Voting);
    let pins = drafts
        .iter()
        .map(|draft| (draft.decision_id.as_str(), 1))
        .collect::<Vec<_>>();
    script.ok(script.voting_open(1, &["m1", "m2", "m3"], &pins));
    script
}

const REASON: &str = "private reasoning canary";

#[test]
fn an_oversized_reveal_cannot_consume_private_or_public_ballot_slots() {
    let temp = tempfile::tempdir().unwrap();
    let decisions = (0..18)
        .map(|index| draft(&format!("d{index}"), 1, &["a", "b"]))
        .collect();
    let mut script = voting_room_with(decisions);
    ballot_call(&mut script, "m1", "m1");
    let mut coordinator = seed(temp.path(), &script);
    let mut store = GroupBallotCoordinator::create(temp.path(), room_id()).unwrap();
    let records = (0..18)
        .map(|index| {
            PrivateBallotRecord::new(
                SealedBallotRef::new(format!("ref-{index}")),
                call("m1"),
                Ballot {
                    decision_id: decision_id(&format!("d{index}")),
                    member_id: member("m1"),
                    option_revision: 1,
                    ballot_revision: 1,
                    choice: BallotChoice::Ranked {
                        ranking: vec![option_id("a"), option_id("b")],
                    },
                    // Each private JSON row fits, but the escaped reveal exceeds 1 MiB.
                    reason: "\"".repeat(30_000),
                },
            )
        })
        .collect::<Vec<_>>();
    assert!(matches!(
        coordinator.seal_ballots(
            &mut store,
            script.last(),
            41,
            GroupBallotSubmission {
                call_id: &call("m1"),
                records: &records,
                usage: measured(100),
                duration_ms: None,
            }
        ),
        Err(GroupCommandError::Log(GroupLogError::EventTooLarge { .. }))
    ));
    assert_eq!(store.io_counters().record_writes, 0);
    assert_eq!(
        coordinator.refresh().unwrap().log.last_sequence,
        script.last()
    );
    assert!(
        coordinator
            .projection()
            .open_voting()
            .unwrap()
            .receipts
            .is_empty()
    );
}

fn votes(who: &str) -> Vec<PrivateBallotRecord> {
    let choice = |options: &[&str]| BallotChoice::Ranked {
        ranking: options.iter().copied().map(option_id).collect(),
    };
    let first = if who == "m1" {
        choice(&["a", "b"])
    } else {
        BallotChoice::Abstain {}
    };
    [("d1", first), ("d2", choice(&["y", "x", "z"]))]
        .into_iter()
        .map(|(decision, choice)| {
            PrivateBallotRecord::new(
                SealedBallotRef::new(format!("seal-{who}-{decision}")),
                call(who),
                Ballot {
                    decision_id: decision_id(decision),
                    member_id: member(who),
                    option_revision: 1,
                    ballot_revision: 1,
                    choice,
                    reason: REASON.into(),
                },
            )
        })
        .collect()
}

fn seal(
    coordinator: &mut GroupCoordinator,
    store: &mut GroupBallotCoordinator,
    seq: u64,
    who: &str,
) -> u64 {
    let GroupSealOutcome::Append(outcome) = coordinator
        .seal_ballots(
            store,
            seq,
            seq + 1,
            GroupBallotSubmission {
                call_id: &call(who),
                records: &votes(who),
                usage: measured(100),
                duration_ms: Some(5),
            },
        )
        .unwrap()
    else {
        panic!("expected a public append after sealing");
    };
    committed(outcome).identity.sequence()
}

#[test]
fn complete_ballots_stay_private_until_one_durable_reveal() {
    let temp = tempfile::tempdir().unwrap();
    let mut script = voting_room();
    for id in ["m1", "m2", "m3"] {
        ballot_call(&mut script, id, id);
    }
    let mut coordinator = seed(temp.path(), &script);
    let mut store = GroupBallotCoordinator::create(temp.path(), room_id()).unwrap();
    let first = seal(&mut coordinator, &mut store, script.last(), "m1");
    let second = seal(&mut coordinator, &mut store, first, "m2");
    assert!(matches!(
        coordinator.reveal_ballots(&mut store, second, 30, 1, Trigger::UserAdvance),
        Err(GroupCommandError::InvalidState(_))
    ));
    assert!(matches!(
        coordinator.reveal_ballots(&mut store, second, 30, 1, Trigger::Automatic),
        Err(GroupCommandError::InvalidState(_))
    ));
    // Removal does not end a live call. Even the explicit advance must drain it.
    let mut membership_writer = GroupEventLog::open_existing(temp.path()).unwrap();
    let removed = committed(
        membership_writer
            .append(
                &GroupAppendRequest::for_event(
                    second,
                    31,
                    Event::MemberRemoved(MemberRemoved {
                        member_id: member("m3"),
                    }),
                )
                .unwrap(),
            )
            .unwrap(),
    )
    .identity
    .sequence();
    let waiting = coordinator
        .advance(removed, 32, Trigger::Automatic)
        .unwrap();
    assert!(
        matches!(waiting.proposal.decision, GroupProgressionDecision::Waiting { ref outstanding, .. }
        if outstanding.iter().any(|slot| slot.member_id == member("m3")
            && matches!(&slot.status, GroupWorkStatus::Running { call_id } if call_id == &call("m3"))))
    );
    assert!(waiting.append.is_none());
    let drain = coordinator
        .advance(removed, 32, Trigger::UserAdvance)
        .unwrap();
    assert!(
        matches!(drain.proposal.decision, GroupProgressionDecision::Drain(ref work)
        if work.calls == vec![call("m3")])
    );
    assert!(drain.append.is_none());
    let mut cancelled = script.ended("m3", GroupCallOutcome::Cancelled);
    cancelled.cancel_reason = Some(GroupCallCancelReason::MemberRemoved);
    let last = committed(coordinator.settle(removed, 33, cancelled).unwrap())
        .identity
        .sequence();
    // An older executor might have started another attempt after the slot
    // was already submitted. Accepted work still counts, but cannot hide it.
    let mut stray = script.started("stray", "m1", Purpose::Ballot { ballot_revision: 1 });
    stray.retry_of = Some(call("m1"));
    let started = committed(
        membership_writer
            .append(&GroupAppendRequest::for_event(last, 34, Event::CallStarted(stray)).unwrap())
            .unwrap(),
    )
    .identity
    .sequence();
    let drain = coordinator
        .advance(started, 35, Trigger::Automatic)
        .unwrap();
    assert!(
        matches!(drain.proposal.decision, GroupProgressionDecision::Drain(ref work)
        if work.calls == vec![call("stray")])
    );
    assert!(drain.append.is_none());
    let last = committed(
        coordinator
            .settle(
                started,
                36,
                CallSettled {
                    call_id: call("stray"),
                    cancel_reason: Some(GroupCallCancelReason::StepAdvanced),
                    ..script.ended("m1", GroupCallOutcome::Cancelled)
                },
            )
            .unwrap(),
    )
    .identity
    .sequence();
    let rows = GroupEventLogReader::open(temp.path())
        .unwrap()
        .read_after(script.last(), 8)
        .unwrap()
        .rows;
    assert_eq!(rows.len(), 6);
    for row in &rows {
        let public = std::str::from_utf8(row.bytes()).unwrap();
        assert!(!public.contains(REASON));
        assert!(!public.contains("ranking"));
        assert!(!public.contains("abstain"));
    }
    let GroupRevealOutcome::Append(outcome) = coordinator
        .reveal_ballots(&mut store, last, 37, 1, Trigger::Automatic)
        .unwrap()
    else {
        panic!("expected a first reveal");
    };
    let receipt = committed(outcome);
    let round = coordinator.projection().voting_round(1).unwrap();
    let Some(GroupVotingEnd::Revealed { reveal, .. }) = &round.end else {
        panic!("expected a committed reveal");
    };
    assert_eq!(reveal.eligible_members.len(), 3);
    let first = &reveal.decisions[0].tally;
    assert_eq!(
        (first.valid_ballots, first.abstained, first.no_response),
        (1, 1, 1)
    );
    assert!(first.suggested.is_none());
    let second = &reveal.decisions[1].tally;
    assert_eq!(
        (
            second.valid_ballots,
            second.distinct_models,
            second.no_response
        ),
        (2, 2, 1)
    );
    assert_eq!(second.suggested, Some(option_id("y")));
    assert_eq!(reveal.decisions[1].ballots[0].ballot.reason, REASON);

    drop(coordinator);
    drop(store);
    let mut store = GroupBallotCoordinator::open_existing(temp.path(), room_id()).unwrap();
    let mut coordinator = reopen(temp.path());
    let GroupRevealOutcome::Original(original) = coordinator
        .reveal_ballots(&mut store, last, 999, 1, Trigger::Automatic)
        .unwrap()
    else {
        panic!("expected the original reveal receipt");
    };
    assert_eq!(original, receipt);
    assert_eq!(
        coordinator.refresh().unwrap().log.last_sequence,
        receipt.identity.sequence()
    );
    committed(
        coordinator
            .advance(receipt.identity.sequence(), 33, Trigger::Automatic)
            .unwrap()
            .append
            .unwrap(),
    );
    assert_eq!(
        coordinator.projection().room().unwrap().phase,
        GroupPhase::UserResolving
    );
}

#[test]
fn foreign_store_and_receipts_without_private_sealing_are_refused() {
    let temp = tempfile::tempdir().unwrap();
    let foreign = tempfile::tempdir().unwrap();
    let mut script = voting_room();
    ballot_call(&mut script, "m1", "m1");
    let mut coordinator = seed(temp.path(), &script);
    let _foreign_coordinator = seed(foreign.path(), &script);
    let mut other = GroupBallotCoordinator::create(foreign.path(), room_id()).unwrap();
    let records = votes("m1");
    let submission = |records| GroupBallotSubmission {
        call_id: &script.projection.call(&call("m1")).unwrap().start.call_id,
        records,
        usage: measured(100),
        duration_ms: Some(5),
    };
    assert!(matches!(
        coordinator.seal_ballots(&mut other, script.last(), 30, submission(&records)),
        Err(GroupCommandError::Ballot(GroupBallotError::SourceMismatch))
    ));
    assert_eq!(other.io_counters().record_writes, 0);
    assert!(matches!(
        coordinator.reveal_ballots(&mut other, script.last(), 30, 1, Trigger::UserAdvance),
        Err(GroupCommandError::Ballot(GroupBallotError::SourceMismatch))
    ));
    let forged = script.submitted(
        "m1",
        sealed(records.iter().map(PrivateBallotRecord::receipt).collect()),
    );
    assert!(matches!(
        coordinator.settle(script.last(), 31, forged),
        Err(GroupCommandError::InvalidState(_))
    ));
    let mut own = GroupBallotCoordinator::create(temp.path(), room_id()).unwrap();
    assert!(matches!(
        coordinator.seal_ballots(&mut own, script.last(), 32, submission(&records[..1])),
        Err(GroupCommandError::InvalidState(_))
    ));
    assert_eq!(own.io_counters().record_writes, 0);
    assert_eq!(
        coordinator.refresh().unwrap().log.last_sequence,
        script.last()
    );
}

#[test]
fn a_missing_private_record_prevents_reveal_even_on_user_advance() {
    let temp = tempfile::tempdir().unwrap();
    let mut script = voting_room();
    ballot_call(&mut script, "m1", "m1");
    // Simulate a restored public history whose accepted record was lost.
    script.submit(
        "m1",
        sealed(
            votes("m1")
                .iter()
                .map(PrivateBallotRecord::receipt)
                .collect(),
        ),
    );
    let mut coordinator = seed(temp.path(), &script);
    let mut store = GroupBallotCoordinator::create(temp.path(), room_id()).unwrap();
    assert!(matches!(
        coordinator.reveal_ballots(&mut store, script.last(), 40, 1, Trigger::UserAdvance),
        Err(GroupCommandError::Ballot(
            GroupBallotError::AcceptedRecord {
                problem: GroupBallotRecordProblem::Missing,
                ..
            }
        ))
    ));
    assert_eq!(
        coordinator.refresh().unwrap().log.last_sequence,
        script.last()
    );
    assert!(coordinator.projection().open_voting().is_some());
}

#[test]
fn abandon_voids_sealed_votes_and_recovery_settles_the_superseded_call() {
    let root = tempfile::tempdir().unwrap();
    let mut script = voting_room();
    ballot_call(&mut script, "m1", "m1");
    ballot_call(&mut script, "m2", "m2");
    let mut coordinator = seed(root.path(), &script);
    let mut store = GroupBallotCoordinator::create(root.path(), room_id()).unwrap();
    let sealed = seal(&mut coordinator, &mut store, script.last(), "m1");
    let before = coordinator.projection().room().unwrap().clone();
    assert!(matches!(
        coordinator.command(script.last(), 50, GroupRoomCommand::AbandonStep),
        Err(GroupCommandError::Rejected(_))
    ));
    let abandoned = committed(
        coordinator
            .command(sealed, 51, GroupRoomCommand::AbandonStep)
            .unwrap(),
    )
    .identity
    .sequence();
    assert_eq!(abandoned, sealed + 1);
    let after = coordinator.projection().room().unwrap();
    assert_eq!(after.phase, GroupPhase::Discussing);
    assert_eq!(after.phase_generation, before.phase_generation + 1);
    assert_eq!(after.budget, before.budget);
    assert_eq!(after.usage, before.usage);
    assert!(coordinator.projection().open_voting().is_none());
    assert!(
        matches!(coordinator.projection().voting_round(1).unwrap().end,
        Some(GroupVotingEnd::Voided { sequence, reason: VotingVoidReason::UserAbandoned }) if sequence == abandoned)
    );
    assert_eq!(
        coordinator
            .projection()
            .ballot_receipt(&SealedBallotRef::new("seal-m1-d1"))
            .unwrap()
            .voided_at,
        Some(abandoned)
    );
    assert!(
        coordinator
            .reveal_ballots(&mut store, abandoned, 52, 1, Trigger::UserAdvance)
            .is_err()
    );
    drop(store);
    drop(coordinator);

    let mut recovery = GroupRecovery::after_host_exit(reopen(root.path()));
    assert!(matches!(
        recovery.step(53).unwrap(),
        GroupRecoveryStep::Append(_)
    ));
    assert!(matches!(
        recovery.step(54).unwrap(),
        GroupRecoveryStep::Append(_)
    ));
    assert!(matches!(
        recovery.step(55).unwrap(),
        GroupRecoveryStep::Ready
    ));
    let mut recovered = recovery.finish().unwrap();
    let projection = recovered.projection();
    let room = projection.room().unwrap();
    assert_eq!(room.phase, GroupPhase::Discussing);
    assert_eq!(room.paused, Some(PauseReason::HostRestarted));
    assert_eq!(
        room.members[1].missed_responses,
        before.members[1].missed_responses
    );
    let settlement = &projection
        .call(&call("m2"))
        .unwrap()
        .settlement
        .as_ref()
        .unwrap()
        .settled;
    assert_eq!(
        settlement.cancel_reason,
        Some(GroupCallCancelReason::StepAbandoned)
    );
    assert_eq!(
        settlement.response_effect,
        Some(GroupResponseEffect::NotCounted)
    );
    assert!(settlement.submission.is_none());
    assert!(
        recovered
            .command(abandoned + 2, 56, GroupRoomCommand::AbandonStep)
            .is_err()
    );
}

#[test]
fn charter_update_voids_sealed_votes_and_keeps_the_historical_revision() {
    let root = tempfile::tempdir().unwrap();
    let mut script = voting_room();
    ballot_call(&mut script, "m1", "m1");
    ballot_call(&mut script, "m2", "m2");
    let mut coordinator = seed(root.path(), &script);
    let mut store = GroupBallotCoordinator::create(root.path(), room_id()).unwrap();
    let sealed = seal(&mut coordinator, &mut store, script.last(), "m1");
    let old = coordinator.projection().room().unwrap().clone();
    let mut charter = old.charter.clone();
    charter.goal = "Use the updated recovery constraints".into();
    assert!(
        coordinator
            .command(
                sealed - 1,
                50,
                GroupRoomCommand::UpdateCharter(charter.clone())
            )
            .is_err()
    );
    let revised = committed(
        coordinator
            .command(sealed, 51, GroupRoomCommand::UpdateCharter(charter.clone()))
            .unwrap(),
    )
    .identity
    .sequence();
    assert_eq!(revised, sealed + 1);
    assert!(
        coordinator
            .reveal_ballots(&mut store, revised, 52, 1, Trigger::UserAdvance)
            .is_err()
    );
    drop(coordinator);

    let mut reopened = reopen(root.path());
    reopened.refresh().unwrap();
    let projection = reopened.projection();
    let room = projection.room().unwrap();
    assert_eq!(room.charter, charter);
    assert_eq!(room.charter_revision, old.charter_revision + 1);
    assert_eq!(room.phase, GroupPhase::Discussing);
    assert_eq!(room.phase_generation, old.phase_generation + 1);
    assert_eq!(room.budget, old.budget);
    assert_eq!(
        *projection.charter(old.charter_revision).unwrap().charter,
        old.charter
    );
    assert!(projection.open_voting().is_none());
    assert!(matches!(projection.voting_round(1).unwrap().end,
        Some(GroupVotingEnd::Voided { sequence, reason: VotingVoidReason::CharterRevised }) if sequence == revised));
    assert_eq!(
        projection
            .ballot_receipt(&SealedBallotRef::new("seal-m1-d1"))
            .unwrap()
            .voided_at,
        Some(revised)
    );
    assert!(
        projection
            .unresolved_calls()
            .any(|fact| fact.start.call_id == call("m2"))
    );
}

#[test]
fn charter_update_keeps_user_resolution_and_withdraws_previous_tallies() {
    let root = tempfile::tempdir().unwrap();
    let mut script = voting_room();
    for member in ["m1", "m2", "m3"] {
        ballot_call(&mut script, member, member);
    }
    let mut coordinator = seed(root.path(), &script);
    let mut store = GroupBallotCoordinator::create(root.path(), room_id()).unwrap();
    let mut sequence = script.last();
    for member in ["m1", "m2", "m3"] {
        sequence = seal(&mut coordinator, &mut store, sequence, member);
    }
    let GroupRevealOutcome::Append(revealed) = coordinator
        .reveal_ballots(&mut store, sequence, 60, 1, Trigger::Automatic)
        .unwrap()
    else {
        panic!("expected the original revealed vote");
    };
    sequence = committed(revealed).identity.sequence();
    let advancing = coordinator
        .advance(sequence, 61, Trigger::Automatic)
        .unwrap();
    sequence = committed(advancing.append.unwrap()).identity.sequence();
    let resolved = GroupRoomCommand::ResolveDecision {
        decision_id: decision_id("d1"),
        option_revision: 1,
        chosen: option_id("a"),
        rationale: None,
    };
    sequence = committed(coordinator.command(sequence, 62, resolved).unwrap())
        .identity
        .sequence();
    let previous = coordinator.projection().room().unwrap().clone();
    assert_eq!(previous.phase, GroupPhase::UserResolving);
    assert!(previous.decisions.iter().all(|item| item.tally.is_some()));
    let mut charter = previous.charter.clone();
    charter.background = "Only local recovery is in scope".into();
    committed(
        coordinator
            .command(sequence, 63, GroupRoomCommand::UpdateCharter(charter))
            .unwrap(),
    );
    let projection = coordinator.projection();
    let room = projection.room().unwrap();
    assert_eq!(room.phase, GroupPhase::Discussing);
    assert_eq!(room.decisions[0].state, DecisionState::Resolved);
    assert_eq!(
        room.decisions[0].resolution,
        previous.decisions[0].resolution
    );
    assert_eq!(room.decisions[1].state, DecisionState::Draft);
    assert!(room.decisions.iter().all(|item| item.tally.is_none()));
    assert!(matches!(
        projection.voting_round(1).unwrap().end,
        Some(GroupVotingEnd::Revealed { .. })
    ));
}

#[test]
fn joining_while_voting_is_paused_does_not_change_the_frozen_roster() {
    let root = tempfile::tempdir().unwrap();
    let script = voting_room();
    let mut coordinator = seed(root.path(), &script);
    let base = script.last();
    assert!(
        coordinator
            .command(
                base,
                60,
                GroupRoomCommand::JoinMember(Box::new(profile("m4")))
            )
            .is_err()
    );
    let paused = committed(
        coordinator
            .command(base, 61, GroupRoomCommand::Pause)
            .unwrap(),
    )
    .identity
    .sequence();
    let joined = committed(
        coordinator
            .command(
                paused,
                62,
                GroupRoomCommand::JoinMember(Box::new(profile("m4"))),
            )
            .unwrap(),
    )
    .identity
    .sequence();
    assert_eq!(joined, paused + 1);
    assert!(
        coordinator
            .projection()
            .room()
            .unwrap()
            .members
            .iter()
            .any(|item| item.profile.member_id == member("m4"))
    );
    assert_eq!(
        coordinator
            .projection()
            .open_voting()
            .unwrap()
            .opened
            .eligible_members,
        vec![member("m1"), member("m2"), member("m3")]
    );
}

#[test]
fn room_end_voids_the_sealed_round_in_the_terminal_row() {
    let root = tempfile::tempdir().unwrap();
    let mut script = voting_room();
    ballot_call(&mut script, "m1", "m1");
    ballot_call(&mut script, "m2", "m2");
    let mut coordinator = seed(root.path(), &script);
    let mut store = GroupBallotCoordinator::create(root.path(), room_id()).unwrap();
    let sealed = seal(&mut coordinator, &mut store, script.last(), "m1");
    let sequence = committed(
        coordinator
            .command(sealed, 65, GroupRoomCommand::EndRoom)
            .unwrap(),
    )
    .identity
    .sequence();
    assert_eq!(sequence, sealed + 1);
    assert_eq!(coordinator.projection().closed_at(), Some(sequence));
    assert_eq!(
        coordinator
            .projection()
            .ballot_receipt(&SealedBallotRef::new("seal-m1-d1"))
            .unwrap()
            .voided_at,
        Some(sequence)
    );
    assert!(coordinator.projection().open_voting().is_none());
    assert!(
        coordinator
            .reveal_ballots(&mut store, sequence, 66, 1, Trigger::UserAdvance)
            .is_err()
    );
    assert!(
        coordinator
            .command(sequence, 67, GroupRoomCommand::EndRoom)
            .is_err()
    );
    assert_eq!(coordinator.projection().unresolved_calls().count(), 1);
}
