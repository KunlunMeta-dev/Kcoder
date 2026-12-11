//! `ListingDecisions` and `Drafting`: one slot that belongs to the phase once it is accepted.
use super::*;

const LIST: Purpose = Purpose::ListDecisions {};

fn author_work(script: &Script) -> GroupAuthorWork {
    match progress(script).work {
        GroupPhaseWork::Author(work) => work,
        other => panic!("expected author work, got {other:?}"),
    }
}

#[test]
fn listing_waits_for_the_author_and_a_running_call_is_outstanding() {
    let mut script = to_listing(&ALL, 2);
    let work = author_work(&script);
    assert_eq!(work.purpose, GroupWorkPurpose::ListDecisions);
    assert_eq!(work.work.member_id, member("m1"));
    assert_eq!(work.work.status, GroupWorkStatus::NotStarted);

    script.start("list", "m1", LIST);
    let Decision::Waiting { outstanding, .. } = auto(&script) else {
        panic!("the list is not accepted yet");
    };
    assert_eq!(outstanding[0].member_id, member("m1"));
    assert!(matches!(
        outstanding[0].status,
        GroupWorkStatus::Running { .. }
    ));
}

#[test]
fn an_accepted_list_is_not_redone_because_the_author_changed() {
    let mut script = to_listing(&ALL, 2);
    list(&mut script, "list", vec![draft("d1", 1, &["a", "b"])]);
    script.ok(author_is("m2"));
    assert_eq!(
        auto(&script),
        Decision::NeedDecisionConfirmation {
            decisions: refs(&[("d1", 1)])
        }
    );
}

#[test]
fn an_accepted_list_stands_if_its_author_leaves() {
    let mut script = to_listing(&ALL, 2);
    list(&mut script, "list", vec![draft("d1", 1, &["a", "b"])]);
    script.ok(author_is("m2"));
    script.ok(removed("m1"));
    confirm(&mut script, &[("d1", 1)]);
    assert_eq!(transition(auto(&script)).to, GroupPhase::Voting);
}

#[test]
fn two_accepted_lists_in_a_phase_are_rejected() {
    let mut script = to_listing(&ALL, 2);
    list(&mut script, "list-1", vec![draft("d1", 1, &["a", "b"])]);
    script.ok(author_is("m2"));
    list(&mut script, "list-2", vec![draft("d2", 1, &["a", "b"])]);
    assert_eq!(
        auto_error(&script),
        GroupMachineError::ConflictingHistory("a single-author phase has two accepted results")
    );
}

#[test]
fn a_failed_author_exposes_the_fallback_without_choosing_it() {
    let mut script = to_listing(&ALL, 2);
    timed_out(&mut script, "list-1", "m1", LIST);
    let work = author_work(&script);
    assert!(matches!(
        work.work.status,
        GroupWorkStatus::Exhausted { .. }
    ));
    assert_eq!(work.fallback_candidates, ids(&["m2", "m3"]));
    assert_eq!(
        auto(&script),
        Decision::Waiting {
            outstanding: Vec::new(),
            fallback_candidates: ids(&["m2", "m3"]),
        }
    );
    assert_eq!(script.room().author, member("m1"), "nothing was written");
}

#[test]
fn a_takeover_owns_the_slot_while_the_phase_keeps_its_first_author() {
    let mut script = to_listing(&ALL, 2);
    timed_out(&mut script, "list-1", "m1", LIST);
    script.ok(author_is("m2"));
    let work = author_work(&script);
    assert_eq!(work.phase_author, member("m1"));
    assert_eq!(work.work.member_id, member("m2"));
    assert_eq!(work.work.status, GroupWorkStatus::NotStarted);
    assert_eq!(work.fallback_candidates, ids(&["m3"]), "m1 already failed");

    list(&mut script, "list-2", vec![]);
    assert!(matches!(
        progress(&script).work,
        GroupPhaseWork::DecisionConfirmation(_)
    ));
}

#[test]
fn when_nobody_can_take_over_the_room_pauses() {
    let mut script = to_listing(&["m1", "m2"], 2);
    timed_out(&mut script, "list-1", "m1", LIST);
    script.ok(offline("m2"));
    assert_eq!(
        auto(&script),
        Decision::Pause(PauseReason::AuthorUnavailable)
    );
    assert_eq!(
        advance(&script),
        Decision::Pause(PauseReason::AuthorUnavailable),
        "an advance has nothing to accept here"
    );
}

#[test]
fn resuming_exhausted_authors_retries_once_per_member_before_pausing_again() {
    let mut script = to_listing(&["m1", "m2"], 2);
    timed_out(&mut script, "first", "m1", LIST);
    script.ok(author_is("m2"));
    timed_out(&mut script, "second", "m2", LIST);
    assert_eq!(
        auto(&script),
        Decision::Pause(PauseReason::AuthorUnavailable)
    );
    pause(&mut script, PauseReason::AuthorUnavailable);
    resume(&mut script, PauseReason::AuthorUnavailable);
    let work = author_work(&script);
    assert!(matches!(
        work.work.status,
        GroupWorkStatus::AwaitingRetry {
            cause: GroupRetryCause::UserResumed,
            ..
        }
    ));
    assert_eq!(work.fallback_candidates, ids(&["m1"]));
    timed_out(&mut script, "retry-second", "m2", LIST);
    assert_eq!(author_work(&script).fallback_candidates, ids(&["m1"]));
    script.ok(author_is("m1"));
    timed_out(&mut script, "retry-first", "m1", LIST);
    assert_eq!(
        auto(&script),
        Decision::Pause(PauseReason::AuthorUnavailable)
    );
}

#[test]
fn a_former_authors_live_call_keeps_the_room_from_pausing_yet() {
    let mut script = to_listing(&["m1", "m2"], 2);
    script.start("list-1", "m1", LIST);
    script.ok(author_is("m2"));
    script.ok(offline("m1"));
    script.ok(offline("m2"));
    assert!(
        matches!(auto(&script), Decision::Waiting { .. }),
        "the unsettled call can still be accepted"
    );
    assert_eq!(progress(&script).unresolved_calls, [call("list-1")]);

    script.end("list-1", GroupCallOutcome::Cancelled);
    assert_eq!(
        auto(&script),
        Decision::Pause(PauseReason::AuthorUnavailable)
    );
}

#[test]
fn a_retryable_author_failure_waits_instead_of_falling_back() {
    let mut script = to_listing(&ALL, 2);
    failed(
        &mut script,
        "list-1",
        "m1",
        LIST,
        GroupCallOutcome::RateLimited,
        GroupResponseEffect::NotCounted,
    );
    let Decision::Waiting { outstanding, .. } = auto(&script) else {
        panic!("a rate limit is not exhausted");
    };
    assert_eq!(outstanding.len(), 1);
}

#[test]
fn a_user_advance_does_not_pass_an_unaccepted_list_or_plan() {
    let listing = to_listing(&ALL, 2);
    assert_eq!(advance(&listing), auto(&listing));
    assert!(matches!(advance(&listing), Decision::Waiting { .. }));

    let drafting = to_drafting(&ALL, 2);
    assert_eq!(advance(&drafting), auto(&drafting));
    assert!(matches!(advance(&drafting), Decision::Waiting { .. }));
}

#[test]
fn drafting_advances_only_on_the_plan_this_phase_accepted() {
    let mut script = to_drafting(&ALL, 2);
    assert_eq!(author_work(&script).purpose, GroupWorkPurpose::Draft);
    script.start("draft-1", "m1", Purpose::Draft { plan_version: 1 });
    assert!(matches!(auto(&script), Decision::Waiting { .. }));
    script.submit("draft-1", plan_submission(1, 'a'));

    let GroupPhaseWork::PlanAccepted { plan } = progress(&script).work else {
        panic!("the plan is live");
    };
    assert_eq!(
        (plan.version, plan.sha256.as_str()),
        (1, digest('a').as_str())
    );
    assert_eq!(transition(auto(&script)).to, GroupPhase::Auditing);
}

#[test]
fn a_user_edit_of_this_phases_plan_still_counts_as_accepted() {
    let mut script = to_drafting(&ALL, 2);
    draft_plan(&mut script, 1, 'a');
    script.ok(plan_edit(1, 2, 'b'));
    script.ok(plan_edit(2, 3, 'c'));
    assert_eq!(transition(auto(&script)).to, GroupPhase::Auditing);
}

#[test]
fn an_accepted_plan_stays_this_phases_result_after_the_author_changes() {
    let mut script = to_drafting(&ALL, 2);
    draft_plan(&mut script, 1, 'a');
    script.ok(author_is("m2"));
    assert_eq!(transition(auto(&script)).to, GroupPhase::Auditing);
}

#[test]
fn an_accepted_plan_that_is_no_longer_live_cannot_advance() {
    let mut script = to_drafting(&ALL, 2);
    draft_plan(&mut script, 1, 'a');
    script.ok(Event::PlanVoided(PlanVoided {
        version: 1,
        reason: PlanVoidReason::UserAbandoned,
    }));
    assert_eq!(auto_error(&script), GroupMachineError::PlanNotCurrent);
}

#[test]
fn a_plan_left_from_an_earlier_generation_is_not_this_phases_result() {
    let mut script = to_auditing(&ALL, 2);
    audit(&mut script, "m2", 1, 'a', false);
    audit(&mut script, "m3", 1, 'a', true);
    enter(&mut script, GroupPhase::Drafting, Reason::PlanReturned);
    assert!(script.room().plan.is_some(), "the void was never written");
    assert!(matches!(auto(&script), Decision::Waiting { .. }));
}

#[test]
fn awaiting_final_needs_the_user_whatever_the_trigger() {
    let script = to_final(&ALL);
    assert!(matches!(auto(&script), Decision::NeedFinalization { .. }));
    assert!(matches!(
        advance(&script),
        Decision::NeedFinalization { .. }
    ));
    assert_eq!(auto(&script), auto(&script), "asking again changes nothing");
}
