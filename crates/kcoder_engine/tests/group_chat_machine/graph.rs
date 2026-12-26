//! Inputs that fail closed, the normal walk, and the trigger table on real rooms.
use super::*;

/// One room in each running phase.
fn running_phases() -> Vec<(GroupPhase, Script)> {
    vec![
        (GroupPhase::Proposing, to_proposing(&ALL, 2)),
        (GroupPhase::Reviewing, to_reviewing(&ALL, 2)),
        (GroupPhase::Discussing, to_discussing(&ALL, 2)),
        (GroupPhase::ListingDecisions, to_listing(&ALL, 2)),
        (GroupPhase::Voting, to_voting(&ALL, 2)),
        (GroupPhase::UserResolving, to_resolving(&ALL, 2)),
        (GroupPhase::Drafting, to_drafting(&ALL, 2)),
        (GroupPhase::Auditing, to_auditing(&ALL, 2)),
        (GroupPhase::AwaitingFinal, to_final(&ALL)),
    ]
}

fn finalized() -> Script {
    let mut script = to_final(&ALL);
    script.ok(plan_final(1, 'a', false));
    script
}

#[test]
fn a_projection_with_no_room_is_refused() {
    let empty = GroupProjection::new(room_id());
    assert_eq!(
        read_phase_progress(&empty).unwrap_err(),
        GroupMachineError::MissingRoom
    );
    assert_eq!(
        evaluate_progression(&empty, Trigger::Automatic).unwrap_err(),
        GroupMachineError::MissingRoom
    );
}

#[test]
fn a_frozen_projection_is_refused_in_every_phase_and_for_every_trigger() {
    let mut rooms = running_phases();
    rooms.push((GroupPhase::Configuring, room(&ALL, 2)));
    rooms.push((GroupPhase::Finalized, finalized()));
    for (phase, mut script) in rooms {
        let unknown = decoded(&unknown_row(script.next()));
        assert_eq!(
            script.projection.apply(&unknown).unwrap(),
            GroupProjectionStep::Frozen
        );
        for trigger in [Trigger::Automatic, Trigger::UserStart, Trigger::UserAdvance] {
            assert_eq!(
                evaluate(&script, trigger).unwrap_err(),
                GroupMachineError::IncompleteProjection,
                "{phase:?}"
            );
        }
        assert_eq!(
            read_phase_progress(&script.projection).unwrap_err(),
            GroupMachineError::IncompleteProjection
        );
    }
}

#[test]
fn a_future_version_row_freezes_the_same_way() {
    let mut script = to_proposing(&ALL, 2);
    let future = decoded(&future_row(script.next()));
    let _ = script.projection.apply(&future).unwrap();
    assert_eq!(auto_error(&script), GroupMachineError::IncompleteProjection);
}

#[test]
fn a_phase_row_off_the_graph_is_an_impossible_history() {
    let script = discussing();
    assert!(matches!(
        auto_error(&script),
        GroupMachineError::InconsistentProjection(_)
    ));

    let mut back = to_reviewing(&ALL, 2);
    enter(&mut back, GroupPhase::Proposing, Reason::Completed);
    assert!(matches!(
        auto_error(&back),
        GroupMachineError::InconsistentProjection(_)
    ));

    let mut wrong_reason = to_auditing(&ALL, 2);
    enter(&mut wrong_reason, GroupPhase::Drafting, Reason::Completed);
    assert!(matches!(
        auto_error(&wrong_reason),
        GroupMachineError::InconsistentProjection(_)
    ));

    let mut restart = to_proposing(&ALL, 2);
    enter(&mut restart, GroupPhase::Configuring, Reason::UserAbandoned);
    assert!(matches!(
        auto_error(&restart),
        GroupMachineError::InconsistentProjection(_)
    ));
}

#[test]
fn the_normal_walk_follows_the_proposals_edge_by_edge() {
    let mut script = room(&ALL, 2);
    assert_eq!(auto(&script), Decision::AwaitingStart);

    let start = transition(evaluate(&script, Trigger::UserStart).unwrap().decision);
    assert_eq!(
        (start.from, start.to, start.reason),
        (
            GroupPhase::Configuring,
            GroupPhase::Proposing,
            Reason::UserAdvanced
        )
    );
    assert_eq!(start.next_generation, 2);
    apply(&mut script, &start);

    for who in ALL {
        propose(&mut script, who);
    }
    let reviewing = transition(auto(&script));
    assert_eq!(reviewing.to, GroupPhase::Reviewing);
    assert_eq!(reviewing.reason, Reason::Completed);
    assert!(reviewing.missing.is_empty());
    apply(&mut script, &reviewing);

    for who in ALL {
        write_review(&mut script, who);
    }
    let discussion = transition(auto(&script));
    assert_eq!(discussion.to, GroupPhase::Discussing);
    apply(&mut script, &discussion);
    assert_eq!(auto(&script), Decision::NeedFloorPolicy);

    let listing = transition(advance(&script));
    assert_eq!(
        (listing.to, listing.reason),
        (GroupPhase::ListingDecisions, Reason::UserAdvanced)
    );
    apply(&mut script, &listing);

    list(&mut script, "list", vec![draft("d1", 1, &["a", "b"])]);
    confirm(&mut script, &[("d1", 1)]);
    let voting = transition(auto(&script));
    assert_eq!((voting.to, voting.skipped), (GroupPhase::Voting, None));
    apply(&mut script, &voting);

    let Decision::NeedVotingOpened {
        roster,
        decisions,
        ballot_revision,
    } = auto(&script)
    else {
        panic!("voting opens on its own row");
    };
    assert_eq!(roster, ids(&ALL));
    assert_eq!(decisions, refs(&[("d1", 1)]));
    assert_eq!(ballot_revision, 1);
    script.ok(script.voting_open(ballot_revision, &ALL, &[("d1", 1)]));

    for who in ALL {
        vote(&mut script, who, 1);
    }
    assert!(matches!(auto(&script), Decision::NeedBallotReveal(_)));
    reveal_d1(&mut script, 1, &ALL, &ALL, &[]);
    let resolving = transition(auto(&script));
    assert_eq!(resolving.to, GroupPhase::UserResolving);
    apply(&mut script, &resolving);

    resolve(&mut script, "d1", 1);
    let drafting = transition(auto(&script));
    assert_eq!(drafting.to, GroupPhase::Drafting);
    apply(&mut script, &drafting);

    draft_plan(&mut script, 1, 'a');
    let auditing = transition(auto(&script));
    assert_eq!(auditing.to, GroupPhase::Auditing);
    apply(&mut script, &auditing);

    audit(&mut script, "m2", 1, 'a', true);
    audit(&mut script, "m3", 1, 'a', true);
    let awaiting = transition(auto(&script));
    assert_eq!(awaiting.to, GroupPhase::AwaitingFinal);
    assert_eq!(awaiting.plan_void, None);
    apply(&mut script, &awaiting);

    let Decision::NeedFinalization { plan } = auto(&script) else {
        panic!("only the user finalizes");
    };
    assert_eq!(plan.version, 1);
    assert_eq!(plan.sha256, digest('a'));
    assert_eq!(
        script.room().phase_generation,
        10,
        "one for each of nine rows"
    );
}

#[test]
fn start_needs_two_online_members_and_counts_current_status() {
    let mut script = room(&ALL, 2);
    script.ok(offline("m2"));
    assert!(matches!(
        evaluate(&script, Trigger::UserStart).unwrap().decision,
        Decision::EnterPhase(_)
    ));
    script.ok(offline("m3"));
    assert_eq!(
        evaluate(&script, Trigger::UserStart).unwrap_err(),
        GroupMachineError::TooFewOnlineMembers {
            online: 1,
            required: 2
        }
    );
    assert_eq!(
        auto(&script),
        Decision::AwaitingStart,
        "valid, only waiting"
    );
    script.ok(restored("m3"));
    assert!(evaluate(&script, Trigger::UserStart).is_ok());
}

#[test]
fn configuring_has_no_entry_and_a_binding_without_a_snapshot() {
    let script = room(&ALL, 2);
    let progress = progress(&script);
    assert_eq!(progress.binding.snapshot, None);
    assert_eq!(
        progress.work,
        GroupPhaseWork::PreStart { online_members: 3 }
    );
}

#[test]
fn user_advance_before_the_start_is_illegal() {
    assert_eq!(
        evaluate(&room(&ALL, 2), Trigger::UserAdvance).unwrap_err(),
        GroupMachineError::IllegalTrigger {
            trigger: Trigger::UserAdvance,
            phase: GroupPhase::Configuring
        }
    );
}

#[test]
fn user_start_is_illegal_in_every_running_phase() {
    for (phase, script) in running_phases() {
        assert_eq!(script.room().phase, phase);
        assert_eq!(
            evaluate(&script, Trigger::UserStart).unwrap_err(),
            GroupMachineError::IllegalTrigger {
                trigger: Trigger::UserStart,
                phase
            }
        );
    }
}

#[test]
fn a_terminal_room_refuses_explicit_triggers_and_schedules_nothing() {
    let mut closed = finalized();
    closed.ok(Event::RoomClosed(RoomClosed {
        closed_from: GroupPhase::Finalized,
    }));
    for (phase, script) in [
        (GroupPhase::Finalized, finalized()),
        (GroupPhase::Closed, closed),
    ] {
        assert_eq!(auto(&script), Decision::Terminal(phase));
        for trigger in [Trigger::UserStart, Trigger::UserAdvance] {
            assert_eq!(
                evaluate(&script, trigger).unwrap_err(),
                GroupMachineError::Terminal(phase)
            );
        }
        let progress = progress(&script);
        assert_eq!(progress.work, GroupPhaseWork::Terminal);
        assert_eq!(
            progress.binding.snapshot.unwrap().phase,
            GroupPhase::AwaitingFinal,
            "the last phase that ran"
        );
    }
}

#[test]
fn a_room_closed_early_is_terminal_with_its_unsettled_call_left_alone() {
    let mut script = to_proposing(&ALL, 2);
    script.start("late", "m1", Purpose::Proposal {});
    script.ok(Event::RoomClosed(RoomClosed {
        closed_from: GroupPhase::Proposing,
    }));
    assert_eq!(auto(&script), Decision::Terminal(GroupPhase::Closed));
}

#[test]
fn an_older_charter_stops_every_phase_that_cannot_renew_its_snapshot() {
    for (phase, mut script) in running_phases() {
        revise_charter(&mut script);
        if phase == GroupPhase::Discussing {
            continue;
        }
        let expected = GroupMachineError::ObsoleteCharter {
            snapshot: 1,
            current: 2,
        };
        assert_eq!(auto_error(&script), expected, "{phase:?}");
        assert_eq!(
            evaluate(&script, Trigger::UserAdvance).unwrap_err(),
            expected,
            "{phase:?}"
        );
    }
}

#[test]
fn an_older_charter_outranks_a_pause() {
    let mut script = to_proposing(&ALL, 2);
    pause(&mut script, PauseReason::User);
    revise_charter(&mut script);
    assert!(matches!(
        auto_error(&script),
        GroupMachineError::ObsoleteCharter { .. }
    ));
}

#[test]
fn discussion_fences_a_new_charter_itself_and_stays_advanceable() {
    let mut script = to_discussing(&ALL, 2);
    revise_charter(&mut script);
    assert_eq!(auto(&script), Decision::NeedFloorPolicy);
    let listing = transition(advance(&script));
    assert_eq!(listing.to, GroupPhase::ListingDecisions);
    assert_eq!(listing.charter_revision, 2);
}

#[test]
fn a_charter_revised_before_the_start_is_not_obsolete() {
    let mut script = room(&ALL, 2);
    revise_charter(&mut script);
    assert_eq!(auto(&script), Decision::AwaitingStart);
    let start = transition(evaluate(&script, Trigger::UserStart).unwrap().decision);
    assert_eq!(start.charter_revision, 2);
}

#[test]
fn discussion_advance_drains_calls_and_the_floor_first() {
    let mut script = to_discussing(&ALL, 2);
    script.grant("token-1", "m1");
    script.start(
        "speak",
        "m1",
        Purpose::Speak {
            floor_token: token("token-1"),
        },
    );
    let Decision::Drain(drain) = advance(&script) else {
        panic!("a speaker has to end first");
    };
    assert_eq!(drain.calls, [call("speak")]);
    assert_eq!(drain.floor_token, Some(token("token-1")));
    assert_eq!(
        script.room().phase,
        GroupPhase::Discussing,
        "only a proposal"
    );

    script.end("speak", GroupCallOutcome::Cancelled);
    let Decision::Drain(drain) = advance(&script) else {
        panic!("a failed call does not release the token");
    };
    assert!(drain.calls.is_empty());
    script.ok(revoke("token-1", "m1"));
    assert!(matches!(advance(&script), Decision::EnterPhase(_)));
}

#[test]
fn a_generation_that_cannot_advance_is_an_error_and_not_a_wrap() {
    let mut script = room(&ALL, 2);
    let mut change = script.next_phase(GroupPhase::Proposing);
    change.snapshot.phase_generation = u64::MAX;
    script.ok(Event::PhaseChanged(change));
    for who in ALL {
        propose(&mut script, who);
    }
    assert_eq!(
        evaluate(&script, Trigger::Automatic).unwrap_err(),
        GroupMachineError::GenerationExhausted
    );
    assert!(read_phase_progress(&script.projection).is_ok());
}

#[test]
fn replay_gives_the_same_answer_as_the_incremental_fold() {
    for (phase, script) in running_phases() {
        let replayed = GroupProjection::replay(room_id(), &script.rows).unwrap();
        assert_eq!(
            evaluate_progression(&replayed, Trigger::Automatic),
            evaluate(&script, Trigger::Automatic),
            "{phase:?}"
        );
    }
}

#[test]
fn diagnostics_hold_no_content() {
    let mut script = to_auditing(&ALL, 2);
    audit(&mut script, "m2", 1, 'a', false);
    audit(&mut script, "m3", 1, 'a', true);
    let shown = format!(
        "{:?} {:?}",
        progress(&script),
        evaluate(&script, Trigger::Automatic)
    );
    assert!(!shown.contains(SECRET));
    assert!(!shown.contains(&digest('a')));

    let final_room = to_final(&ALL);
    let shown = format!("{:?}", auto(&final_room));
    assert!(!shown.contains(&digest('a')));
}

#[test]
fn terminal_follow_up_revision_replays_into_discussion() {
    for closed in [false, true] {
        let mut script = finalized();
        if closed {
            script.ok(Event::RoomClosed(RoomClosed {
                closed_from: GroupPhase::Finalized,
            }));
        }
        let chair = script.room().author.as_str().to_owned();
        let question_sequence = script.ok(Event::ConsultAsked(ConsultAsked {
            source_sequence: None,
            meeting_follow_up: true,
            attachments: vec![],
            client_request_id: ClientMessageId::new("reopen"),
            question: "Correct the plan".into(),
            targets: vec![],
        }));
        script.start(
            "answer",
            &chair,
            Purpose::ConsultAnswer { question_sequence },
        );
        script.submit(
            "answer",
            AcceptedSubmission::ConsultAnswered(AcceptedConsultAnswer {
                markdown: "REVISE".into(),
            }),
        );
        let mut charter = script.room().charter.clone();
        let revision = script.room().charter_revision + 1;
        charter.corrections.push("Correct the plan".into());
        script.ok(Event::CharterUpdated(CharterUpdated {
            from: script.room().phase,
            revised: CharterRevised { revision, charter },
            discussion: Some(GroupPhaseSnapshot {
                charter_revision: revision,
                ..script.next_phase(GroupPhase::Discussing).snapshot
            }),
            voided_plan_version: Some(1),
            voided_ballot_revision: None,
            released_floor: None,
        }));
        let replay = GroupProjection::replay(room_id(), &script.rows).unwrap();
        assert_eq!(replay, script.projection);
        assert!(read_phase_progress(&replay).is_ok(), "closed={closed}");
        assert_eq!(replay.room().unwrap().phase, GroupPhase::Discussing);
    }
}
