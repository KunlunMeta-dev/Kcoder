use super::*;

fn appended(step: GroupRecoveryStep) -> u64 {
    let GroupRecoveryStep::Append(outcome) = step else {
        panic!("expected a recovery row");
    };
    committed(outcome).identity.sequence()
}

#[test]
fn restart_reconciles_a_durable_vote_edit_and_then_a_durable_void() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let mut script = super::ballots::voting_room();
    script.start(
        "unsettled-old-vote",
        "m1",
        Purpose::Ballot { ballot_revision: 1 },
    );
    script.ok(Event::DecisionEdited(DecisionEdited {
        draft: draft("d1", 2, &["a", "b"]),
    }));
    let coordinator = seed(root, &script);
    let ballots = GroupBallotCoordinator::create(root, room_id()).unwrap();
    let mut recovery = GroupRecovery::after_host_exit(coordinator);
    let paused = appended(recovery.step(40).unwrap());
    let settled = appended(recovery.step(41).unwrap());
    assert_eq!(settled, paused + 1);
    assert!(matches!(
        recovery.step(42).unwrap(),
        GroupRecoveryStep::Ready
    ));

    let mut driver = GroupRoomDriver::new(recovery.finish().unwrap(), ballots).unwrap();
    assert_eq!(
        driver.step(43, |_| None).unwrap(),
        GroupDriverStep::Progress
    );
    let projection = driver.projection();
    assert_eq!(projection.room().unwrap().phase, GroupPhase::Voting);
    assert!(matches!(
        projection.voting_round(1).unwrap().end,
        Some(GroupVotingEnd::Voided {
            reason: VotingVoidReason::DecisionEdited,
            ..
        })
    ));
    let void_sequence = projection.applied_through();
    drop(driver);

    let mut driver = GroupRoomDriver::new(
        reopen(root),
        GroupBallotCoordinator::open_existing(root, room_id()).unwrap(),
    )
    .unwrap();
    assert_eq!(
        driver.step(44, |_| None).unwrap(),
        GroupDriverStep::Progress
    );
    let projection = driver.projection();
    assert_eq!(projection.applied_through(), void_sequence + 1);
    assert_eq!(
        projection.room().unwrap().phase,
        GroupPhase::ListingDecisions
    );
    assert_eq!(
        projection.room().unwrap().paused,
        Some(PauseReason::HostRestarted)
    );
    assert_eq!(projection.voting_rounds().count(), 1);
    let resumed = committed(
        driver
            .command(void_sequence + 1, 45, GroupRoomCommand::Resume)
            .unwrap(),
    );
    let before_confirmation = resumed.identity.sequence();
    assert!(matches!(
        evaluate_progression(driver.projection(), Trigger::Automatic)
            .unwrap()
            .decision,
        GroupProgressionDecision::NeedDecisionConfirmation { .. }
    ));
    committed(
        driver
            .command(
                before_confirmation,
                46,
                GroupRoomCommand::ConfirmDecisions(vec![
                    revision_ref("d1", 2),
                    revision_ref("d2", 1),
                ]),
            )
            .unwrap(),
    );
    assert_eq!(
        driver.step(47, |_| None).unwrap(),
        GroupDriverStep::Progress
    );
    assert_eq!(
        driver.step(48, |_| None).unwrap(),
        GroupDriverStep::Progress
    );
    let opened = &driver.projection().open_voting().unwrap().opened;
    assert_eq!(opened.ballot_revision, 2);
    assert!(opened.snapshot.input_event_watermark > before_confirmation);
    assert_eq!(opened.decisions[0].option_revision, 2);
}

#[test]
fn restart_replays_only_confirmed_progress_and_finishes_the_original_call_once() {
    let temp = tempfile::tempdir().unwrap();
    let mut script = discussing();
    script.speak("completed", "spent-floor", "m1");
    script.grant("live-floor", "m2");
    script.start(
        "live-call",
        "m2",
        Purpose::Speak {
            floor_token: token("live-floor"),
        },
    );
    let mut recovery = GroupRecovery::after_host_exit(seed(temp.path(), &script));
    let paused = appended(recovery.step(40).unwrap());
    assert_eq!(paused, script.last() + 1);
    drop(recovery);

    let mut recovery = GroupRecovery::after_host_exit(reopen(temp.path()));
    let settled = appended(recovery.step(41).unwrap());
    assert_eq!(settled, paused + 1);
    drop(recovery);
    let mut recovery = GroupRecovery::after_host_exit(reopen(temp.path()));
    let revoked = appended(recovery.step(42).unwrap());
    assert_eq!(revoked, settled + 1);
    assert!(matches!(
        recovery.step(43).unwrap(),
        GroupRecoveryStep::Ready
    ));
    let coordinator = recovery.finish().unwrap();
    let projection = coordinator.projection();
    let room = projection.room().unwrap();
    assert_eq!(room.paused, Some(PauseReason::HostRestarted));
    assert_eq!(room.usage.unknown_usage_calls, 1);
    assert_eq!(room.usage.measured_tokens, 100);
    assert!(room.floor.holder.is_none());
    assert_eq!(projection.messages().count(), 1);
    assert_eq!(projection.unresolved_calls().count(), 0);
    let call = projection.call(&call("live-call")).unwrap();
    let end = &call.settlement.as_ref().unwrap().settled;
    assert_eq!(end.outcome, GroupCallOutcome::Cancelled);
    assert_eq!(
        end.cancel_reason,
        Some(GroupCallCancelReason::HostRestarted)
    );
    assert!(end.duration_ms.is_none());
    assert!(matches!(end.usage, GroupCallUsage::Unknown {}));
    drop(coordinator);
    let mut recovery = GroupRecovery::after_host_exit(reopen(temp.path()));
    assert!(matches!(
        recovery.step(44).unwrap(),
        GroupRecoveryStep::Ready
    ));
    assert_eq!(
        recovery.finish().unwrap().projection().applied_through(),
        revoked
    );
}

#[test]
fn restart_preserves_an_existing_pause_and_discards_its_old_quiet_timer() {
    let temp = tempfile::tempdir().unwrap();
    let mut script = discussing();
    script.ok(Event::QuietStarted(QuietStarted {
        round_sequence: script.room().floor.round_sequence,
        duration_ms: 500,
    }));
    script.ok(Event::Paused(Paused {
        reason: PauseReason::User,
    }));
    let mut recovery = GroupRecovery::after_host_exit(seed(temp.path(), &script));
    let last = appended(recovery.step(40).unwrap());
    assert_eq!(last, script.last() + 1);
    assert!(matches!(
        recovery.step(41).unwrap(),
        GroupRecoveryStep::Ready
    ));
    let coordinator = recovery.finish().unwrap();
    let room = coordinator.projection().room().unwrap();
    assert_eq!(room.paused, Some(PauseReason::User));
    assert!(room.floor.quiet.is_none());
}

#[test]
fn restart_keeps_an_unstarted_room_configurable() {
    let temp = tempfile::tempdir().unwrap();
    let mut recovery = GroupRecovery::after_host_exit(seed(temp.path(), &Script::new()));
    assert!(matches!(
        recovery.step(40).unwrap(),
        GroupRecoveryStep::Ready
    ));
    let coordinator = recovery.finish().unwrap();
    let room = coordinator.projection().room().unwrap();
    assert_eq!(room.phase, GroupPhase::Configuring);
    assert_eq!(room.paused, None);
    assert_eq!(room.last_sequence, 1);
}

#[test]
fn abandoning_audit_voids_the_plan_and_credits_discussion_once_across_reopen() {
    let root = tempfile::tempdir().unwrap();
    let mut script = planned();
    script.start("unfinished-audit", "m3", Purpose::Audit { plan_version: 1 });
    script.ok(Event::Paused(Paused {
        reason: PauseReason::User,
    }));
    let original_budget = script.room().budget;
    let mut coordinator = seed(root.path(), &script);
    let sequence = committed(
        coordinator
            .command(script.last(), 100, GroupRoomCommand::AbandonStep)
            .unwrap(),
    )
    .identity
    .sequence();
    drop(coordinator);

    let mut recovery = GroupRecovery::after_host_exit(reopen(root.path()));
    assert_eq!(appended(recovery.step(101).unwrap()), sequence + 1);
    assert!(matches!(
        recovery.step(102).unwrap(),
        GroupRecoveryStep::Ready
    ));
    let mut recovered = recovery.finish().unwrap();
    let projection = recovered.projection();
    let room = projection.room().unwrap();
    assert_eq!(room.phase, GroupPhase::Discussing);
    assert_eq!(room.paused, Some(PauseReason::User));
    assert!(room.plan.is_none());
    assert_eq!(
        room.budget.discussion_messages,
        original_budget.discussion_messages.map(|limit| limit + 5)
    );
    assert_eq!(room.budget.total_tokens, original_budget.total_tokens);
    let previous = projection.plan_version(1).unwrap().voided.as_ref().unwrap();
    assert_eq!(previous.sequence, sequence);
    assert_eq!(previous.reason, PlanVoidReason::UserAbandoned);
    let settlement = &projection
        .call(&call("unfinished-audit"))
        .unwrap()
        .settlement
        .as_ref()
        .unwrap()
        .settled;
    assert_eq!(
        settlement.cancel_reason,
        Some(GroupCallCancelReason::StepAbandoned)
    );
    assert!(
        recovered
            .command(sequence, 103, GroupRoomCommand::AbandonStep)
            .is_err()
    );
    assert!(
        recovered
            .command(sequence + 1, 104, GroupRoomCommand::AbandonStep)
            .is_err()
    );
    assert_eq!(
        recovered
            .projection()
            .room()
            .unwrap()
            .budget
            .discussion_messages,
        original_budget.discussion_messages.map(|limit| limit + 5)
    );
}

#[test]
fn room_end_releases_the_floor_and_recovers_the_owned_speech_without_resuming() {
    let root = tempfile::tempdir().unwrap();
    let mut script = discussing();
    script.grant("end-floor", "m1");
    script.start(
        "end-speech",
        "m1",
        Purpose::Speak {
            floor_token: token("end-floor"),
        },
    );
    let mut coordinator = seed(root.path(), &script);
    let ended = committed(
        coordinator
            .command(script.last(), 101, GroupRoomCommand::EndRoom)
            .unwrap(),
    )
    .identity
    .sequence();
    assert_eq!(ended, script.last() + 1);
    let room = coordinator.projection().room().unwrap();
    assert_eq!(room.phase, GroupPhase::Closed);
    assert!(room.floor.holder.is_none());
    assert!(room.paused.is_none());
    assert!(
        coordinator
            .send(ended, 102, user_message("closed-message", "do not append"))
            .is_err()
    );
    drop(coordinator);

    let mut recovery = GroupRecovery::after_host_exit(reopen(root.path()));
    assert_eq!(appended(recovery.step(103).unwrap()), ended + 1);
    assert!(matches!(
        recovery.step(104).unwrap(),
        GroupRecoveryStep::Ready
    ));
    let reopened = recovery.finish().unwrap();
    let projection = reopened.projection();
    let room = projection.room().unwrap();
    assert_eq!(room.phase, GroupPhase::Closed);
    assert_eq!(projection.closed_at(), Some(ended));
    assert!(room.paused.is_none());
    assert_eq!(projection.unresolved_calls().count(), 0);
    let settlement = projection
        .call(&call("end-speech"))
        .unwrap()
        .settlement
        .as_ref()
        .unwrap();
    assert_eq!(
        settlement.settled.cancel_reason,
        Some(GroupCallCancelReason::RoomClosed)
    );
    assert_eq!(
        settlement.settled.response_effect,
        Some(GroupResponseEffect::NotCounted)
    );
    assert!(settlement.settled.submission.is_none());
}
