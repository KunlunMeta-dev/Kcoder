//! The human gates. The fold takes graph-legal prefixes with no list or confirmation behind
//! them, so each of these rooms is real and the policy has to refuse it.
use super::*;

const MISSING: GroupMachineError = GroupMachineError::MissingDecisionConfirmation;

fn d(id: &str) -> DecisionDraft {
    draft(id, 1, &["a", "b"])
}

fn to_resolving_skipped(script: &mut Script) {
    enter(script, GroupPhase::UserResolving, Reason::Skipped);
}

#[test]
fn a_nonempty_list_with_an_empty_confirmation_does_not_reach_user_resolving() {
    let mut script = to_listing(&ALL, 2);
    list(&mut script, "list", vec![d("d1")]);
    confirm(&mut script, &[]);
    assert_eq!(
        auto(&script),
        Decision::NeedDecisionConfirmation {
            decisions: refs(&[("d1", 1)])
        }
    );
    to_resolving_skipped(&mut script);
    assert_eq!(auto_error(&script), MISSING);
    assert_eq!(
        evaluate(&script, Trigger::UserAdvance).unwrap_err(),
        MISSING
    );
}

#[test]
fn a_confirmation_before_the_list_was_accepted_confirms_nothing() {
    let mut script = to_listing(&ALL, 2);
    confirm(&mut script, &[]);
    list(&mut script, "list", vec![]);
    assert_eq!(
        auto(&script),
        Decision::NeedDecisionConfirmation {
            decisions: Vec::new()
        },
        "an empty list needs its confirmation too"
    );
    to_resolving_skipped(&mut script);
    assert_eq!(auto_error(&script), MISSING);
}

#[test]
fn a_confirmation_with_no_accepted_list_at_all_confirms_nothing() {
    let mut script = to_listing(&ALL, 2);
    confirm(&mut script, &[]);
    to_resolving_skipped(&mut script);
    assert_eq!(auto_error(&script), MISSING);
}

#[test]
fn a_failed_list_call_is_not_an_accepted_list() {
    let mut script = to_listing(&ALL, 2);
    timed_out(&mut script, "list", "m1", Purpose::ListDecisions {});
    confirm(&mut script, &[]);
    to_resolving_skipped(&mut script);
    assert_eq!(auto_error(&script), MISSING);
}

#[test]
fn a_list_from_an_earlier_listing_generation_does_not_govern_a_later_one() {
    let mut script = to_listing(&ALL, 2);
    list(&mut script, "list", vec![]);
    confirm(&mut script, &[]);
    enter(&mut script, GroupPhase::Discussing, Reason::UserAbandoned);
    enter(&mut script, GroupPhase::ListingDecisions, Reason::Completed);
    confirm(&mut script, &[]);
    to_resolving_skipped(&mut script);
    assert_eq!(auto_error(&script), MISSING);
}

#[test]
fn an_edit_after_confirmation_stops_voting_on_the_new_revision() {
    let mut script = to_listing(&ALL, 2);
    list(&mut script, "list", vec![d("d1")]);
    confirm(&mut script, &[("d1", 1)]);
    edit(&mut script, "d1", 2);
    assert_eq!(
        auto(&script),
        Decision::NeedDecisionConfirmation {
            decisions: refs(&[("d1", 2)])
        }
    );

    enter(&mut script, GroupPhase::Voting, Reason::Completed);
    assert_eq!(auto_error(&script), MISSING, "no round may be proposed");
    script.ok(script.voting_open(1, &ALL, &[("d1", 2)]));
    assert_eq!(auto_error(&script), MISSING, "nor can a round stand");

    confirm(&mut script, &[("d1", 2)]);
    assert!(matches!(auto(&script), Decision::Waiting { .. }));
}

#[test]
fn an_incomplete_confirmation_is_not_completed_by_dropping_what_it_left_out() {
    let mut voting = to_listing(&ALL, 2);
    list(&mut voting, "list", vec![d("d1"), d("d2")]);
    confirm(&mut voting, &[("d1", 1)]);
    assert_eq!(
        auto(&voting),
        Decision::NeedDecisionConfirmation {
            decisions: refs(&[("d1", 1), ("d2", 1)])
        }
    );
    let mut resolving = Script {
        projection: voting.projection.clone(),
        rows: voting.rows.clone(),
    };

    enter(&mut voting, GroupPhase::Voting, Reason::Completed);
    assert_eq!(auto_error(&voting), MISSING);

    to_resolving_skipped(&mut resolving);
    assert_eq!(auto_error(&resolving), MISSING);
    resolve(&mut resolving, "d1", 1);
    assert_eq!(auto_error(&resolving), MISSING, "d2 is still unconfirmed");
}

#[test]
fn the_latest_confirmation_governs_not_an_earlier_complete_one() {
    let mut script = to_listing(&ALL, 2);
    list(&mut script, "list", vec![d("d1"), d("d2")]);
    confirm(&mut script, &[("d1", 1), ("d2", 1)]);
    assert_eq!(transition(auto(&script)).to, GroupPhase::Voting);
    confirm(&mut script, &[("d1", 1)]);
    assert!(matches!(
        auto(&script),
        Decision::NeedDecisionConfirmation { .. }
    ));
}

#[test]
fn a_genuine_empty_list_with_its_confirmation_skips_voting() {
    let mut script = to_listing(&ALL, 2);
    list(&mut script, "list", vec![]);
    confirm(&mut script, &[]);
    let next = transition(auto(&script));
    assert_eq!(
        (next.to, next.reason, next.skipped),
        (
            GroupPhase::UserResolving,
            Reason::Skipped,
            Some(GroupPhase::Voting)
        )
    );
    apply(&mut script, &next);
    assert_eq!(
        progress(&script).work,
        GroupPhaseWork::DecisionResolution {
            pending: Vec::new()
        }
    );
    assert_eq!(transition(auto(&script)).to, GroupPhase::Drafting);
}

#[test]
fn removing_a_decision_after_confirmation_keeps_the_rest_confirmed() {
    let mut script = to_listing(&ALL, 2);
    list(&mut script, "list", vec![d("d1"), d("d2")]);
    confirm(&mut script, &[("d1", 1), ("d2", 1)]);
    remove_decision(&mut script, "d2");
    let voting = transition(auto(&script));
    assert_eq!(voting.to, GroupPhase::Voting);
    apply(&mut script, &voting);
    let Decision::NeedVotingOpened { decisions, .. } = auto(&script) else {
        panic!("only d1 is left to vote on");
    };
    assert_eq!(decisions, refs(&[("d1", 1)]));
}

#[test]
fn removing_every_confirmed_decision_leaves_nothing_to_vote_on() {
    let mut script = to_listing(&ALL, 2);
    list(&mut script, "list", vec![d("d1")]);
    confirm(&mut script, &[("d1", 1)]);
    remove_decision(&mut script, "d1");
    let next = transition(auto(&script));
    assert_eq!(next.to, GroupPhase::UserResolving);
    assert_eq!(next.skipped, Some(GroupPhase::Voting));
    apply(&mut script, &next);
    assert_eq!(transition(auto(&script)).to, GroupPhase::Drafting);
}

#[test]
fn a_decision_removed_during_resolution_stops_being_pending() {
    let mut script = to_resolving(&ALL, 2);
    assert_eq!(
        auto(&script),
        Decision::NeedDecisionResolution {
            pending: refs(&[("d1", 1)])
        }
    );
    remove_decision(&mut script, "d1");
    assert_eq!(transition(auto(&script)).to, GroupPhase::Drafting);
}

#[test]
fn user_resolving_waits_until_every_decision_is_really_resolved() {
    let mut script = to_listing(&ALL, 2);
    list(&mut script, "list", vec![d("d1"), d("d2")]);
    confirm(&mut script, &[("d1", 1), ("d2", 1)]);
    enter(&mut script, GroupPhase::Voting, Reason::Completed);
    script.ok(script.voting_open(1, &ALL, &[("d1", 1), ("d2", 1)]));
    for who in ALL {
        script.call(
            &format!("b-{who}"),
            who,
            Purpose::Ballot { ballot_revision: 1 },
            sealed(vec![
                receipt(&format!("x-{who}"), "d1", who, 1, 1),
                receipt(&format!("y-{who}"), "d2", who, 1, 1),
            ]),
        );
    }
    let ballots = |decision: &str, prefix: &str| {
        ALL.iter()
            .map(|who| {
                let reference = format!("{prefix}-{who}");
                revealed(&reference, decision, who, (1, 1), &["a", "b"])
            })
            .collect::<Vec<_>>()
    };
    script.ok(reveal(
        1,
        &ALL,
        vec![
            decision_reveal("d1", 1, &["a", "b"], ballots("d1", "x"), 3),
            decision_reveal("d2", 1, &["a", "b"], ballots("d2", "y"), 3),
        ],
    ));
    enter(&mut script, GroupPhase::UserResolving, Reason::Completed);

    resolve(&mut script, "d1", 1);
    assert_eq!(
        auto(&script),
        Decision::NeedDecisionResolution {
            pending: refs(&[("d2", 1)])
        }
    );
    assert_eq!(
        advance(&script),
        auto(&script),
        "an advance does not pass the gate"
    );
    resolve(&mut script, "d2", 1);
    assert_eq!(transition(auto(&script)).to, GroupPhase::Drafting);
}

#[test]
fn an_edit_during_resolution_needs_a_new_confirmation_and_can_get_one() {
    let mut script = to_resolving(&ALL, 2);
    edit(&mut script, "d1", 2);
    assert_eq!(auto_error(&script), MISSING);
    confirm(&mut script, &[("d1", 2)]);
    assert_eq!(
        auto(&script),
        Decision::NeedDecisionResolution {
            pending: refs(&[("d1", 2)])
        }
    );
    resolve(&mut script, "d1", 2);
    assert_eq!(transition(auto(&script)).to, GroupPhase::Drafting);
}

/// Back to the list after a draft was abandoned, with `d1` resolved in the first cycle.
fn second_cycle() -> Script {
    let mut script = to_drafting(&ALL, 2);
    enter(&mut script, GroupPhase::Discussing, Reason::UserAbandoned);
    enter(&mut script, GroupPhase::ListingDecisions, Reason::Completed);
    script
}

#[test]
fn a_resolved_choice_stays_bound_and_needs_no_new_confirmation_or_vote() {
    let mut script = second_cycle();
    list(&mut script, "list-2", vec![d("d2")]);
    assert_eq!(
        auto(&script),
        Decision::NeedDecisionConfirmation {
            decisions: refs(&[("d2", 1)])
        },
        "d1 is not asked again"
    );
    confirm(&mut script, &[("d2", 1)]);
    let voting = transition(auto(&script));
    assert_eq!(voting.to, GroupPhase::Voting);
    apply(&mut script, &voting);

    let Decision::NeedVotingOpened {
        decisions,
        ballot_revision,
        ..
    } = auto(&script)
    else {
        panic!("d2 still has to be voted on");
    };
    assert_eq!(decisions, refs(&[("d2", 1)]));
    assert_eq!(ballot_revision, 2);
    assert_eq!(script.room().decisions[0].state, DecisionState::Resolved);
}

#[test]
fn a_second_cycle_of_only_resolved_choices_goes_straight_through() {
    let mut script = second_cycle();
    list(&mut script, "list-2", vec![]);
    confirm(&mut script, &[]);
    let next = transition(auto(&script));
    assert_eq!(next.to, GroupPhase::UserResolving);
    apply(&mut script, &next);
    assert_eq!(transition(auto(&script)).to, GroupPhase::Drafting);
    assert!(script.room().decisions[0].resolution.is_some());
}

#[test]
fn a_confirmation_naming_a_resolved_choice_is_still_a_confirmation() {
    let mut script = second_cycle();
    list(&mut script, "list-2", vec![d("d2")]);
    confirm(&mut script, &[("d1", 1), ("d2", 1)]);
    assert_eq!(transition(auto(&script)).to, GroupPhase::Voting);
}

#[test]
fn a_decision_left_open_by_an_abandoned_cycle_has_to_be_confirmed_again() {
    let mut script = to_listing(&ALL, 2);
    list(&mut script, "list", vec![d("d1")]);
    confirm(&mut script, &[("d1", 1)]);
    enter(&mut script, GroupPhase::Discussing, Reason::UserAbandoned);
    enter(&mut script, GroupPhase::ListingDecisions, Reason::Completed);
    list(&mut script, "list-2", vec![]);
    assert_eq!(
        auto(&script),
        Decision::NeedDecisionConfirmation {
            decisions: refs(&[("d1", 1)])
        }
    );
    confirm(&mut script, &[("d1", 1)]);
    assert_eq!(transition(auto(&script)).to, GroupPhase::Voting);
}

#[test]
fn a_human_gate_is_not_passed_from_the_pause_for_too_few_results() {
    let mut script = to_listing(&ALL, 2);
    list(&mut script, "list", vec![d("d1")]);
    pause(&mut script, PauseReason::InsufficientResults);
    assert_eq!(
        evaluate(&script, Trigger::UserAdvance).unwrap_err(),
        GroupMachineError::BlockedByPause(PauseReason::InsufficientResults)
    );
}
