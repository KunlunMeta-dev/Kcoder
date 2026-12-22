//! The open round against its decisions now. The fold lets an edit or removal come before the
//! `VotingVoided` it causes, so these prefixes are real and the policy has to fence them.
use super::*;

const OBSOLETE: GroupMachineError = GroupMachineError::ObsoleteVotingRound { ballot_revision: 1 };

fn void(script: &mut Script, ballot_revision: u32) -> u64 {
    script.ok(Event::VotingVoided(VotingVoided {
        ballot_revision,
        reason: VotingVoidReason::DecisionEdited,
    }))
}

/// `Voting` with `d1` and `d2` confirmed and open at ballot revision 1.
fn two_decisions() -> Script {
    let mut script = to_listing(&ALL, 2);
    let drafts = vec![draft("d1", 1, &["a", "b"]), draft("d2", 1, &["a", "b"])];
    list(&mut script, "list", drafts);
    confirm(&mut script, &[("d1", 1), ("d2", 1)]);
    enter(&mut script, GroupPhase::Voting, Reason::Completed);
    script.ok(script.voting_open(1, &ALL, &[("d1", 1), ("d2", 1)]));
    script
}

/// Nothing can be read off the room, by any trigger that could act on it.
#[track_caller]
fn fenced(script: &Script) {
    assert_eq!(auto_error(script), OBSOLETE);
    assert_eq!(
        evaluate(script, Trigger::UserAdvance).unwrap_err(),
        OBSOLETE
    );
}

#[test]
fn removing_the_only_pinned_decision_fences_the_open_round() {
    let mut script = to_voting(&ALL, 2);
    remove_decision(&mut script, "d1");
    fenced(&script);

    let reveal_row = reveal(
        1,
        &ALL,
        vec![decision_reveal("d1", 1, &["a", "b"], Vec::new(), 3)],
    );
    assert_eq!(
        script.refuse(reveal_row),
        "the decision does not exist",
        "the work the fence withholds could never have been revealed"
    );
}

#[test]
fn the_fence_writes_nothing_and_leaves_the_round_and_its_receipts_alone() {
    let mut script = to_voting(&ALL, 2);
    vote(&mut script, "m1", 1);
    script.start("b-m2", "m2", Purpose::Ballot { ballot_revision: 1 });
    remove_decision(&mut script, "d1");
    let before = script.projection.clone();
    fenced(&script);

    assert!(script.projection == before);
    assert!(script.projection.open_voting().is_some(), "not voided here");
    let receipt = script
        .projection
        .ballot_receipt(&SealedBallotRef::new("ref-m1-1"))
        .unwrap();
    assert_eq!(receipt.voided_at, None);
    assert_eq!(script.projection.unresolved_calls().count(), 1);
}

#[test]
fn removing_one_of_several_pinned_decisions_fences_the_whole_round() {
    let mut script = two_decisions();
    remove_decision(&mut script, "d2");
    fenced(&script);
}

#[test]
fn removing_every_pinned_decision_fences_the_round() {
    let mut script = two_decisions();
    remove_decision(&mut script, "d1");
    remove_decision(&mut script, "d2");
    fenced(&script);
}

#[test]
fn a_changed_revision_fences_the_round_before_any_confirmation_is_asked_about() {
    let mut script = to_voting(&ALL, 2);
    edit(&mut script, "d1", 2);
    fenced(&script);

    let mut several = two_decisions();
    edit(&mut several, "d2", 2);
    fenced(&several);
    confirm(&mut several, &[("d1", 1), ("d2", 2)]);
    fenced(&several);
}

#[test]
fn the_fence_outranks_a_pause_and_every_later_ballot() {
    let mut script = to_voting(&ALL, 2);
    for who in ALL {
        vote(&mut script, who, 1);
    }
    remove_decision(&mut script, "d1");
    fenced(&script);
    pause(&mut script, PauseReason::InsufficientResults);
    fenced(&script);
}

#[test]
fn an_unchanged_round_has_its_work_and_its_reveal() {
    let mut script = two_decisions();
    let work = parallel_work(&script);
    assert_eq!(work.outstanding().count(), 3);
    assert!(matches!(auto(&script), Decision::Waiting { .. }));
    pause(&mut script, PauseReason::User);
    resume(&mut script, PauseReason::User);
    for who in ALL {
        let id = format!("b-{who}");
        script.call(
            &id,
            who,
            Purpose::Ballot { ballot_revision: 1 },
            sealed(vec![
                receipt(&format!("x-{who}"), "d1", who, 1, 1),
                receipt(&format!("y-{who}"), "d2", who, 1, 1),
            ]),
        );
    }
    assert!(matches!(auto(&script), Decision::NeedBallotReveal(_)));
}

#[test]
fn removing_a_member_is_not_removing_a_decision() {
    let mut script = to_voting(&ALL, 2);
    vote(&mut script, "m1", 1);
    vote(&mut script, "m2", 1);
    script.ok(removed("m1"));
    script.ok(offline("m2"));
    script.ok(removed("m3"));

    let work = parallel_work(&script);
    assert_eq!(work.work.len(), 3, "the roster stays as it was opened");
    assert_eq!(work.usable_results, 2, "their votes stay accepted");
    let Decision::NeedBallotReveal(request) = auto(&script) else {
        panic!("the round still stands");
    };
    assert_eq!(request.responded, ids(&["m1", "m2"]));
    assert_eq!(request.no_response, ids(&["m3"]));

    reveal_d1(&mut script, 1, &ALL, &["m1", "m2"], &[]);
    assert_eq!(transition(auto(&script)).to, GroupPhase::UserResolving);
}

#[test]
fn after_an_explicit_void_the_remaining_decisions_can_open_a_new_round() {
    let mut script = two_decisions();
    remove_decision(&mut script, "d2");
    fenced(&script);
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
    assert!(matches!(auto(&script), Decision::Waiting { .. }));
    assert_eq!(progress(&script).binding.ballot_revision, Some(2));
}

#[test]
fn after_a_void_an_edited_decision_still_needs_its_confirmation() {
    let mut script = to_voting(&ALL, 2);
    edit(&mut script, "d1", 2);
    void(&mut script, 1);
    assert_eq!(
        auto_error(&script),
        GroupMachineError::MissingDecisionConfirmation
    );
    confirm(&mut script, &[("d1", 2)]);
    assert_eq!(
        auto(&script),
        Decision::NeedVotingOpened {
            roster: ids(&ALL),
            decisions: refs(&[("d1", 2)]),
            ballot_revision: 2,
        }
    );
}

#[test]
fn with_every_decision_gone_a_void_asks_for_no_empty_round() {
    let mut script = two_decisions();
    remove_decision(&mut script, "d1");
    remove_decision(&mut script, "d2");
    void(&mut script, 1);
    let expected =
        GroupMachineError::ConflictingHistory("voting has no open decision to put to a vote");
    assert_eq!(auto_error(&script), expected);
    assert_eq!(
        evaluate(&script, Trigger::UserAdvance).unwrap_err(),
        expected
    );
}

#[test]
fn a_revealed_round_stays_evidence_after_its_decision_is_removed() {
    let mut script = to_voting(&ALL, 2);
    for who in ALL {
        vote(&mut script, who, 1);
    }
    let revealed_at = reveal_d1(&mut script, 1, &ALL, &ALL, &[]);
    remove_decision(&mut script, "d1");

    let GroupPhaseWork::VotesRevealed {
        revealed_at: at, ..
    } = progress(&script).work
    else {
        panic!("removal does not undo a reveal");
    };
    assert_eq!(at, revealed_at);
    let next = transition(auto(&script));
    assert_eq!(next.to, GroupPhase::UserResolving);
    apply(&mut script, &next);
    assert_eq!(transition(auto(&script)).to, GroupPhase::Drafting);
}

#[test]
fn a_reveal_of_an_earlier_phase_is_not_doubted_by_a_later_removal() {
    let mut script = to_resolving(&ALL, 2);
    remove_decision(&mut script, "d1");
    assert_eq!(transition(auto(&script)).to, GroupPhase::Drafting);
    assert!(matches!(
        script.projection.voting_round(1).unwrap().end,
        Some(GroupVotingEnd::Revealed { .. })
    ));
}

#[test]
fn the_error_holds_only_a_revision() {
    let mut script = to_voting(&ALL, 2);
    remove_decision(&mut script, "d1");
    let error = evaluate(&script, Trigger::Automatic).unwrap_err();
    let shown = format!("{error} {error:?}");
    assert!(shown.contains('1'));
    assert!(!shown.contains("d1"));
    assert!(!shown.contains(SECRET));
}
