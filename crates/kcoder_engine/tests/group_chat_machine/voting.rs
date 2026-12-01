//! `Voting`: the opened roster and round, sealed until a real reveal, and rounds found as records
//! whatever their revision.
use super::*;

const BALLOT: Purpose = Purpose::Ballot { ballot_revision: 1 };

fn void(script: &mut Script, ballot_revision: u32) -> u64 {
    script.ok(Event::VotingVoided(VotingVoided {
        ballot_revision,
        reason: VotingVoidReason::UserAbandoned,
    }))
}

fn reveal_request(decision: Decision) -> GroupBallotRevealRequest {
    match decision {
        Decision::NeedBallotReveal(request) => request,
        other => panic!("expected a reveal request, got {other:?}"),
    }
}

#[test]
fn a_phase_with_no_round_asks_for_one_from_the_frozen_participants() {
    let mut script = to_voting_unopened(&ALL, 2);
    script.ok(removed("m3"));
    script.ok(offline("m2"));
    script.ok(Event::MemberAdded(MemberAdded {
        member: profile("m4"),
    }));
    assert_eq!(
        auto(&script),
        Decision::NeedVotingOpened {
            roster: ids(&["m1", "m2"]),
            decisions: refs(&[("d1", 1)]),
            ballot_revision: 1,
        },
        "offline may be listed, removed may not, and the new member has no place"
    );
    assert_eq!(progress(&script).binding.ballot_revision, None);
}

#[test]
fn a_room_whose_every_participant_was_removed_cannot_open_a_round() {
    let mut script = to_voting_unopened(&["m1", "m2"], 2);
    script.ok(Event::MemberAdded(MemberAdded {
        member: profile("m3"),
    }));
    script.ok(removed("m1"));
    script.ok(removed("m2"));
    assert_eq!(
        auto(&script),
        Decision::Pause(PauseReason::InsufficientResults)
    );
}

#[test]
fn an_advance_never_proposes_a_second_pause() {
    let mut script = to_voting_unopened(&["m1", "m2"], 2);
    script.ok(Event::MemberAdded(MemberAdded {
        member: profile("m3"),
    }));
    script.ok(removed("m1"));
    script.ok(removed("m2"));
    pause(&mut script, PauseReason::InsufficientResults);
    let progression = evaluate(&script, Trigger::UserAdvance).unwrap();
    assert_eq!(
        progression.decision,
        Decision::Paused(PauseReason::InsufficientResults)
    );
    assert_eq!(progression.resume_first, None);
}

#[test]
fn work_follows_the_opened_roster_and_not_the_room() {
    let mut script = to_voting_unopened(&ALL, 2);
    script.ok(script.voting_open(1, &["m1", "m2"], &[("d1", 1)]));
    script.ok(Event::MemberAdded(MemberAdded {
        member: profile("m4"),
    }));
    let work = parallel_work(&script);
    assert_eq!(
        work.purpose,
        GroupWorkPurpose::Ballot { ballot_revision: 1 }
    );
    assert_eq!(
        work.work
            .iter()
            .map(|item| &item.member_id)
            .collect::<Vec<_>>(),
        ids(&["m1", "m2"]).iter().collect::<Vec<_>>()
    );
    assert_eq!(progress(&script).binding.ballot_revision, Some(1));
}

#[test]
fn a_member_lost_after_opening_stays_on_the_roster_and_keeps_their_vote() {
    let mut script = to_voting(&ALL, 2);
    vote(&mut script, "m1", 1);
    vote(&mut script, "m2", 1);
    script.ok(removed("m1"));
    script.ok(removed("m3"));
    let work = parallel_work(&script);
    assert_eq!(work.work.len(), 3);
    assert_eq!(work.usable_results, 2);
    assert_eq!(
        status_of(&script, "m3"),
        GroupWorkStatus::Unavailable(GroupUnavailableCause::Removed)
    );
    let request = reveal_request(auto(&script));
    assert_eq!(request.responded, ids(&["m1", "m2"]));
    assert_eq!(request.no_response, ids(&["m3"]));
}

#[test]
fn voting_waits_for_all_work_then_asks_for_a_reveal_and_stays_put() {
    let mut script = to_voting(&ALL, 2);
    vote(&mut script, "m1", 1);
    vote(&mut script, "m2", 1);
    assert!(matches!(auto(&script), Decision::Waiting { .. }));
    timed_out(&mut script, "b-m3", "m3", BALLOT);

    let request = reveal_request(auto(&script));
    assert_eq!(request.ballot_revision, 1);
    assert_eq!(
        request.snapshot,
        *script.projection.phase_snapshot().unwrap()
    );
    assert_eq!(script.room().phase, GroupPhase::Voting);
    assert_eq!(
        reveal_request(auto(&script)),
        request,
        "still sealed, however often it is asked"
    );

    reveal_d1(&mut script, 1, &ALL, &["m1", "m2"], &[]);
    let next = transition(auto(&script));
    assert_eq!(next.to, GroupPhase::UserResolving);
    assert_eq!(next.missing, ids(&["m3"]));
}

#[test]
fn an_abstention_is_a_usable_response_and_stays_out_of_valid_ballots() {
    let mut script = to_voting(&ALL, 2);
    vote(&mut script, "m1", 1);
    vote(&mut script, "m2", 1);
    timed_out(&mut script, "b-m3", "m3", BALLOT);
    assert_eq!(parallel_work(&script).usable_results, 2);
    assert!(matches!(auto(&script), Decision::NeedBallotReveal(_)));

    reveal_d1(&mut script, 1, &ALL, &["m1", "m2"], &["m1", "m2"]);
    let tally = script.room().decisions[0].tally.as_ref().unwrap();
    assert_eq!((tally.valid_ballots, tally.abstained), (0, 2));
    assert_eq!(transition(auto(&script)).to, GroupPhase::UserResolving);
}

#[test]
fn too_few_responses_pause_and_an_advance_still_goes_through_a_reveal() {
    let mut script = to_voting(&ALL, 2);
    vote(&mut script, "m1", 1);
    timed_out(&mut script, "b-m2", "m2", BALLOT);
    timed_out(&mut script, "b-m3", "m3", BALLOT);
    assert_eq!(
        auto(&script),
        Decision::Pause(PauseReason::InsufficientResults)
    );

    pause(&mut script, PauseReason::InsufficientResults);
    let progression = evaluate(&script, Trigger::UserAdvance).unwrap();
    assert_eq!(
        progression.resume_first,
        Some(PauseReason::InsufficientResults)
    );
    let request = reveal_request(progression.decision);
    assert_eq!(request.no_response, ids(&["m2", "m3"]));
}

#[test]
fn an_advance_cannot_leave_voting_before_a_real_reveal() {
    let mut script = to_voting(&ALL, 2);
    vote(&mut script, "m1", 1);
    script.start("b-m2", "m2", BALLOT);
    assert!(matches!(advance(&script), Decision::Drain(_)));
    script.end("b-m2", GroupCallOutcome::Cancelled);
    assert!(matches!(advance(&script), Decision::NeedBallotReveal(_)));

    reveal_d1(&mut script, 1, &ALL, &["m1"], &[]);
    let next = transition(advance(&script));
    assert_eq!(
        (next.to, next.reason),
        (GroupPhase::UserResolving, Reason::UserAdvanced)
    );
}

#[test]
fn a_voided_round_does_not_count_and_the_next_round_starts_empty() {
    let mut script = to_voting(&ALL, 2);
    for who in ALL {
        vote(&mut script, who, 1);
    }
    void(&mut script, 1);
    assert_eq!(
        auto(&script),
        Decision::NeedVotingOpened {
            roster: ids(&ALL),
            decisions: refs(&[("d1", 1)]),
            ballot_revision: 2,
        }
    );
    script.ok(script.voting_open(2, &ALL, &[("d1", 1)]));
    let work = parallel_work(&script);
    assert_eq!(work.usable_results, 0);
    assert!(
        work.outstanding().count() == 3,
        "voided ballots fill nothing"
    );
    assert_eq!(progress(&script).binding.ballot_revision, Some(2));
}

#[test]
fn a_reveal_of_an_earlier_voting_phase_does_not_let_this_one_advance() {
    let mut script = to_resolving(&ALL, 2);
    enter(&mut script, GroupPhase::Discussing, Reason::UserAbandoned);
    enter(&mut script, GroupPhase::ListingDecisions, Reason::Completed);
    list(&mut script, "list-2", vec![]);
    confirm(&mut script, &[("d1", 1)]);
    enter(&mut script, GroupPhase::Voting, Reason::Completed);
    let Decision::NeedVotingOpened {
        ballot_revision, ..
    } = auto(&script)
    else {
        panic!("this phase has no round of its own");
    };
    assert_eq!(ballot_revision, 2);
}

#[test]
fn a_round_left_open_by_an_earlier_generation_blocks_until_voided() {
    let mut script = to_voting(&ALL, 2);
    enter(&mut script, GroupPhase::Discussing, Reason::CharterRevised);
    let stale = GroupMachineError::StaleVotingRound { ballot_revision: 1 };
    assert_eq!(auto_error(&script), stale);
    void(&mut script, 1);
    assert_eq!(auto(&script), Decision::NeedFloorPolicy);
}

#[test]
fn a_round_that_left_out_a_confirmed_decision_is_rejected() {
    let mut script = to_listing(&ALL, 2);
    let drafts = vec![draft("d1", 1, &["a", "b"]), draft("d2", 1, &["a", "b"])];
    list(&mut script, "list", drafts);
    confirm(&mut script, &[("d1", 1), ("d2", 1)]);
    enter(&mut script, GroupPhase::Voting, Reason::Completed);
    script.ok(script.voting_open(1, &ALL, &[("d1", 1)]));
    assert_eq!(
        auto_error(&script),
        GroupMachineError::MissingDecisionConfirmation
    );
}

#[test]
fn a_ballot_call_of_a_voided_round_can_end_without_counting() {
    let mut script = to_voting(&ALL, 2);
    script.start("late", "m1", BALLOT);
    void(&mut script, 1);
    script.ok(script.voting_open(2, &ALL, &[("d1", 1)]));
    assert_eq!(status_of(&script, "m1"), GroupWorkStatus::NotStarted);
    assert_eq!(progress(&script).unresolved_calls, [call("late")]);
    script.end("late", GroupCallOutcome::Cancelled);
    assert_eq!(status_of(&script, "m1"), GroupWorkStatus::NotStarted);
}

#[test]
fn a_pause_and_resume_keep_the_round_and_its_snapshot_bound() {
    let mut script = to_voting(&ALL, 2);
    vote(&mut script, "m1", 1);
    let before = progress(&script).binding;
    pause(&mut script, PauseReason::HostRestarted);
    assert_eq!(auto(&script), Decision::Paused(PauseReason::HostRestarted));
    resume(&mut script, PauseReason::HostRestarted);
    let after = progress(&script).binding;
    assert_eq!(after.snapshot, before.snapshot);
    assert_eq!(after.ballot_revision, before.ballot_revision);
    assert!(status_of(&script, "m1").is_submitted());
}

// Ballot revisions only have to increase, so the fold accepts any of these at a low sequence.

#[test]
fn an_open_round_far_past_every_sequence_is_found() {
    let mut script = to_voting_unopened(&ALL, 2);
    let opened_at = script.ok(script.voting_open(1_000, &ALL, &[("d1", 1)]));
    assert!(opened_at < 1_000);
    assert_eq!(progress(&script).binding.ballot_revision, Some(1_000));
    for who in ALL {
        vote(&mut script, who, 1_000);
    }
    assert_eq!(reveal_request(auto(&script)).ballot_revision, 1_000);
}

#[test]
fn a_revealed_round_far_past_every_sequence_lets_the_phase_advance() {
    let mut script = to_voting_unopened(&ALL, 2);
    script.ok(script.voting_open(1_000, &ALL, &[("d1", 1)]));
    for who in ALL {
        vote(&mut script, who, 1_000);
    }
    let revealed_at = reveal_d1(&mut script, 1_000, &ALL, &ALL, &[]);
    let GroupPhaseWork::VotesRevealed {
        revealed_at: at, ..
    } = progress(&script).work
    else {
        panic!("the reveal is a record, whatever its number");
    };
    assert_eq!(at, revealed_at);
    assert_eq!(transition(auto(&script)).to, GroupPhase::UserResolving);
}

#[test]
fn a_reveal_with_no_ballot_at_all_is_still_found() {
    let mut script = to_voting_unopened(&ALL, 2);
    script.ok(script.voting_open(4_000_000, &ALL, &[("d1", 1)]));
    reveal_d1(&mut script, 4_000_000, &ALL, &[], &[]);
    let next = transition(auto(&script));
    assert_eq!(next.to, GroupPhase::UserResolving);
    assert_eq!(next.missing, ids(&ALL));
}

#[test]
fn a_voided_round_far_past_every_sequence_gives_the_next_revision_after_it() {
    let mut script = to_voting_unopened(&ALL, 2);
    script.ok(script.voting_open(1_000, &ALL, &[("d1", 1)]));
    void(&mut script, 1_000);
    assert_eq!(
        auto(&script),
        Decision::NeedVotingOpened {
            roster: ids(&ALL),
            decisions: refs(&[("d1", 1)]),
            ballot_revision: 1_001,
        }
    );
}

#[test]
fn the_next_revision_follows_rounds_of_every_phase_not_only_this_one() {
    let mut script = to_voting_unopened(&ALL, 2);
    script.ok(script.voting_open(7_000, &ALL, &[("d1", 1)]));
    void(&mut script, 7_000);
    enter(&mut script, GroupPhase::Discussing, Reason::UserAbandoned);
    enter(&mut script, GroupPhase::ListingDecisions, Reason::Completed);
    list(&mut script, "list-2", vec![]);
    confirm(&mut script, &[("d1", 1)]);
    enter(&mut script, GroupPhase::Voting, Reason::Completed);
    let Decision::NeedVotingOpened {
        ballot_revision, ..
    } = auto(&script)
    else {
        panic!("this generation has no round");
    };
    assert_eq!(ballot_revision, 7_001);
}

#[test]
fn the_highest_possible_round_works_while_open_and_when_revealed() {
    let mut script = to_voting_unopened(&ALL, 2);
    script.ok(script.voting_open(u32::MAX, &ALL, &[("d1", 1)]));
    assert_eq!(progress(&script).binding.ballot_revision, Some(u32::MAX));
    for who in ALL {
        vote(&mut script, who, u32::MAX);
    }
    assert_eq!(reveal_request(auto(&script)).ballot_revision, u32::MAX);
    reveal_d1(&mut script, u32::MAX, &ALL, &ALL, &[]);
    assert_eq!(transition(auto(&script)).to, GroupPhase::UserResolving);
}

#[test]
fn no_revision_follows_the_highest_one() {
    let mut script = to_voting_unopened(&ALL, 2);
    script.ok(script.voting_open(u32::MAX, &ALL, &[("d1", 1)]));
    void(&mut script, u32::MAX);
    assert_eq!(
        auto_error(&script),
        GroupMachineError::BallotRevisionExhausted
    );
}

#[test]
fn a_jump_between_rounds_matches_the_later_round_exactly() {
    let mut script = to_voting(&ALL, 2);
    vote(&mut script, "m1", 1);
    void(&mut script, 1);
    script.ok(script.voting_open(u32::MAX - 1, &ALL, &[("d1", 1)]));
    assert_eq!(parallel_work(&script).usable_results, 0);
    vote(&mut script, "m1", u32::MAX - 1);
    vote(&mut script, "m2", u32::MAX - 1);
    vote(&mut script, "m3", u32::MAX - 1);
    assert_eq!(parallel_work(&script).usable_results, 3);
    assert_eq!(reveal_request(auto(&script)).ballot_revision, u32::MAX - 1);
}

#[test]
fn model_auto_arbitration_reveals_too_few_ballots_for_the_host() {
    let mut script = to_voting(&ALL, 2);
    auto_arbitration(&mut script);
    vote(&mut script, "m1", 1);
    timed_out(&mut script, "b-m2", "m2", BALLOT);
    timed_out(&mut script, "b-m3", "m3", BALLOT);
    let request = reveal_request(auto(&script));
    assert_eq!(request.no_response, ids(&["m2", "m3"]));
}

#[test]
fn chair_reveals_only_received_votes_while_another_ballot_is_still_in_flight() {
    let mut script = to_voting(&ALL, 2);
    auto_arbitration(&mut script);
    vote(&mut script, "m1", 1);
    script.start("late", "m2", BALLOT);
    chair_accepts_one_report(&mut script);
    let request = reveal_request(evaluate(&script, Trigger::HostCheckIn).unwrap().decision);
    assert_eq!(request.responded, ids(&["m1"]));
    assert_eq!(request.no_response, ids(&["m2", "m3"]));
    assert_eq!(progress(&script).unresolved_calls, [call("late")]);
}
