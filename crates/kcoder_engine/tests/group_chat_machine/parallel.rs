//! `Proposing` and `Reviewing`: frozen rosters, attempts as logical work, and the difference
//! between the automatic pause and an explicit advance.
use super::*;

const PROPOSAL: Purpose = Purpose::Proposal {};
const NOT_COUNTED: GroupResponseEffect = GroupResponseEffect::NotCounted;
const MISSED: GroupResponseEffect = GroupResponseEffect::Missed;

fn proposing() -> Script {
    to_proposing(&ALL, 2)
}

#[test]
fn nobody_started_means_every_slot_is_outstanding() {
    let script = proposing();
    let Decision::Waiting { outstanding, .. } = auto(&script) else {
        panic!("nothing has happened yet");
    };
    let members: Vec<_> = outstanding.iter().map(|item| &item.member_id).collect();
    assert_eq!(members, ids(&ALL).iter().collect::<Vec<_>>());
    assert!(
        outstanding
            .iter()
            .all(|item| item.status == GroupWorkStatus::NotStarted && item.attempts == 0)
    );
    let work = parallel_work(&script);
    assert_eq!(work.purpose, GroupWorkPurpose::Proposal);
    assert_eq!((work.usable_results, work.required_results), (0, 2));
}

#[test]
fn only_a_committed_submission_is_a_result() {
    let mut script = proposing();
    script.start("p-m1", "m1", PROPOSAL);
    assert_eq!(
        status_of(&script, "m1"),
        GroupWorkStatus::Running {
            call_id: call("p-m1")
        }
    );
    assert_eq!(parallel_work(&script).usable_results, 0);
    assert_eq!(progress(&script).unresolved_calls, [call("p-m1")]);

    let sequence = script.submit("p-m1", proposal());
    assert_eq!(
        status_of(&script, "m1"),
        GroupWorkStatus::Submitted {
            call_id: call("p-m1"),
            sequence
        }
    );
    assert_eq!(parallel_work(&script).usable_results, 1);
    assert!(progress(&script).unresolved_calls.is_empty());
}

#[test]
fn each_failed_outcome_keeps_its_own_meaning() {
    use GroupCallOutcome as Outcome;
    for (outcome, effect, cause) in [
        (
            Outcome::NoSubmission,
            NOT_COUNTED,
            GroupRetryCause::NoSubmission,
        ),
        (
            Outcome::ProviderError,
            NOT_COUNTED,
            GroupRetryCause::ProviderError,
        ),
        (
            Outcome::RateLimited,
            NOT_COUNTED,
            GroupRetryCause::RateLimited,
        ),
        (Outcome::Cancelled, NOT_COUNTED, GroupRetryCause::Cancelled),
    ] {
        let mut script = proposing();
        failed(&mut script, "p", "m1", PROPOSAL, outcome, effect);
        let status = status_of(&script, "m1");
        assert_eq!(
            status,
            GroupWorkStatus::AwaitingRetry {
                call_id: call("p"),
                cause
            }
        );
        assert!(!status.is_terminal(), "{outcome:?}");
    }
    for (outcome, effect) in [
        (Outcome::Timeout, MISSED),
        (Outcome::NoSubmission, MISSED),
        (Outcome::ProviderError, MISSED),
    ] {
        let mut script = proposing();
        failed(&mut script, "p", "m1", PROPOSAL, outcome, effect);
        let status = status_of(&script, "m1");
        assert_eq!(status, GroupWorkStatus::Exhausted { call_id: call("p") });
        assert!(status.is_terminal(), "{outcome:?}");
    }
}

#[test]
fn a_rejected_credential_is_unavailable_at_once() {
    let mut script = proposing();
    credential_rejected(&mut script, "p", "m1", PROPOSAL);
    assert_eq!(
        status_of(&script, "m1"),
        GroupWorkStatus::Unavailable(GroupUnavailableCause::CredentialRejected)
    );
    script.ok(Event::MemberOffline(MemberOffline {
        member_id: member("m1"),
        reason: OfflineReason::AuthenticationFailed,
    }));
    assert_eq!(
        status_of(&script, "m1"),
        GroupWorkStatus::Unavailable(GroupUnavailableCause::CredentialRejected)
    );
}

#[test]
fn accepted_work_counts_once_through_failed_attempts_on_either_side() {
    let mut script = proposing();
    failed(
        &mut script,
        "p-1",
        "m1",
        PROPOSAL,
        GroupCallOutcome::NoSubmission,
        NOT_COUNTED,
    );
    retry(&mut script, "p-2", "m1", PROPOSAL, "p-1");
    script.end_as("p-2", GroupCallOutcome::RateLimited, NOT_COUNTED);
    retry(&mut script, "p-3", "m1", PROPOSAL, "p-2");
    let accepted_at = script.submit("p-3", proposal());
    retry(&mut script, "p-4", "m1", PROPOSAL, "p-3");
    script.end_as("p-4", GroupCallOutcome::Timeout, MISSED);

    let work = parallel_work(&script);
    assert_eq!(work.usable_results, 1, "one slot, one result");
    assert_eq!(work.work[0].attempts, 4);
    assert_eq!(
        work.work[0].status,
        GroupWorkStatus::Submitted {
            call_id: call("p-3"),
            sequence: accepted_at
        }
    );
}

#[test]
fn a_retry_that_succeeds_replaces_the_awaited_retry() {
    let mut script = proposing();
    failed(
        &mut script,
        "p-1",
        "m1",
        PROPOSAL,
        GroupCallOutcome::ProviderError,
        NOT_COUNTED,
    );
    retry(&mut script, "p-2", "m1", PROPOSAL, "p-1");
    assert_eq!(
        status_of(&script, "m1"),
        GroupWorkStatus::Running {
            call_id: call("p-2")
        }
    );
}

#[test]
fn two_accepted_results_in_one_slot_are_rejected_and_not_chosen_between() {
    let mut script = proposing();
    script.call("p-1", "m1", PROPOSAL, proposal());
    script.call("p-2", "m1", PROPOSAL, proposal());
    assert_eq!(
        auto_error(&script),
        GroupMachineError::ConflictingHistory("one logical slot has two accepted results")
    );
}

#[test]
fn two_live_attempts_in_one_slot_are_rejected() {
    let mut script = proposing();
    script.start("p-1", "m1", PROPOSAL);
    script.start("p-2", "m1", PROPOSAL);
    assert_eq!(
        auto_error(&script),
        GroupMachineError::ConflictingHistory("one logical slot has two running calls")
    );
}

#[test]
fn a_retry_of_another_members_call_is_rejected() {
    let mut script = proposing();
    failed(
        &mut script,
        "p-m2",
        "m2",
        PROPOSAL,
        GroupCallOutcome::NoSubmission,
        NOT_COUNTED,
    );
    retry(&mut script, "p-m1", "m1", PROPOSAL, "p-m2");
    assert_eq!(
        auto_error(&script),
        GroupMachineError::ConflictingHistory("a retry names a call outside its logical slot")
    );
}

#[test]
fn a_retry_of_an_earlier_generation_is_rejected() {
    let mut script = to_proposing(&ALL, 2);
    failed(
        &mut script,
        "old",
        "m1",
        PROPOSAL,
        GroupCallOutcome::NoSubmission,
        NOT_COUNTED,
    );
    enter(&mut script, GroupPhase::Reviewing, Reason::UserAdvanced);
    retry(&mut script, "new", "m1", Purpose::Review {}, "old");
    assert!(matches!(
        auto_error(&script),
        GroupMachineError::ConflictingHistory(_)
    ));
}

#[test]
fn a_call_of_the_wrong_purpose_is_rejected() {
    let mut script = proposing();
    script.start("r", "m1", Purpose::Review {});
    assert_eq!(
        auto_error(&script),
        GroupMachineError::ConflictingHistory("a call does not belong to its phase")
    );
}

#[test]
fn a_member_who_joined_after_entry_has_no_slot_and_cannot_fill_one() {
    let mut script = proposing();
    script.ok(Event::MemberAdded(MemberAdded {
        member: profile("m4"),
    }));
    assert_eq!(parallel_work(&script).work.len(), 3);
    script.start("late", "m4", PROPOSAL);
    assert_eq!(
        auto_error(&script),
        GroupMachineError::ConflictingHistory(
            "a call came from a member outside the frozen roster"
        )
    );
}

#[test]
fn a_member_offline_at_entry_never_joins_the_phase() {
    let mut script = room(&ALL, 2);
    script.ok(offline("m3"));
    enter(&mut script, GroupPhase::Proposing, Reason::UserAdvanced);
    script.ok(restored("m3"));
    let work = parallel_work(&script);
    assert_eq!(
        work.work
            .iter()
            .map(|item| &item.member_id)
            .collect::<Vec<_>>(),
        ids(&["m1", "m2"]).iter().collect::<Vec<_>>()
    );
}

#[test]
fn offline_is_unavailable_restore_brings_the_slot_back_and_the_roster_stays() {
    let mut script = proposing();
    script.ok(offline("m3"));
    assert_eq!(
        status_of(&script, "m3"),
        GroupWorkStatus::Unavailable(GroupUnavailableCause::Offline)
    );
    assert!(parallel_work(&script).work[2].status.is_terminal());

    script.ok(restored("m3"));
    assert_eq!(status_of(&script, "m3"), GroupWorkStatus::NotStarted);
    assert_eq!(parallel_work(&script).work.len(), 3);
}

#[test]
fn an_awaited_retry_stops_being_outstanding_while_its_member_is_gone() {
    let mut script = proposing();
    failed(
        &mut script,
        "p",
        "m1",
        PROPOSAL,
        GroupCallOutcome::RateLimited,
        NOT_COUNTED,
    );
    script.ok(offline("m1"));
    assert_eq!(
        status_of(&script, "m1"),
        GroupWorkStatus::Unavailable(GroupUnavailableCause::Offline)
    );
    script.ok(restored("m1"));
    assert!(matches!(
        status_of(&script, "m1"),
        GroupWorkStatus::AwaitingRetry { .. }
    ));
}

#[test]
fn a_running_call_is_not_terminal_even_if_its_member_is_gone() {
    let mut script = proposing();
    script.start("p", "m1", PROPOSAL);
    script.ok(removed("m1"));
    assert!(matches!(
        status_of(&script, "m1"),
        GroupWorkStatus::Running { .. }
    ));
}

#[test]
fn accepted_work_survives_its_member_leaving_and_the_quorum_does_not_shrink() {
    let mut script = proposing();
    propose(&mut script, "m1");
    propose(&mut script, "m2");
    script.ok(removed("m1"));
    script.ok(offline("m2"));
    script.ok(offline("m3"));

    let work = parallel_work(&script);
    assert_eq!(work.usable_results, 2);
    assert_eq!(work.required_results, 2);
    assert_eq!(
        status_of(&script, "m3"),
        GroupWorkStatus::Unavailable(GroupUnavailableCause::Offline)
    );
    let next = transition(auto(&script));
    assert_eq!(next.to, GroupPhase::Reviewing);
    assert_eq!(next.missing, ids(&["m3"]));
}

#[test]
fn a_phase_completes_only_when_all_work_is_terminal() {
    let mut script = proposing();
    propose(&mut script, "m1");
    propose(&mut script, "m2");
    let Decision::Waiting { outstanding, .. } = auto(&script) else {
        panic!("two results are not enough while a third can still come");
    };
    assert_eq!(outstanding.len(), 1);
    timed_out(&mut script, "p-m3", "m3", PROPOSAL);
    assert_eq!(transition(auto(&script)).missing, ids(&["m3"]));
}

#[test]
fn an_awaited_retry_keeps_the_phase_open() {
    let mut script = proposing();
    propose(&mut script, "m1");
    propose(&mut script, "m2");
    failed(
        &mut script,
        "p-m3",
        "m3",
        PROPOSAL,
        GroupCallOutcome::RateLimited,
        NOT_COUNTED,
    );
    assert!(matches!(auto(&script), Decision::Waiting { .. }));
}

#[test]
fn too_few_results_pause_automatically_and_change_nothing() {
    let mut script = proposing();
    propose(&mut script, "m1");
    timed_out(&mut script, "p-m2", "m2", PROPOSAL);
    timed_out(&mut script, "p-m3", "m3", PROPOSAL);
    let before = script.room().clone();
    assert_eq!(
        auto(&script),
        Decision::Pause(PauseReason::InsufficientResults)
    );
    assert!(*script.room() == before);
}

#[test]
fn resume_retries_only_missed_proposals_once() {
    let mut script = proposing();
    propose(&mut script, "m1");
    failed(
        &mut script,
        "p2",
        "m2",
        PROPOSAL,
        GroupCallOutcome::ProviderError,
        MISSED,
    );
    timed_out(&mut script, "p3", "m3", PROPOSAL);
    assert_eq!(
        auto(&script),
        Decision::Pause(PauseReason::InsufficientResults)
    );
    pause(&mut script, PauseReason::InsufficientResults);
    resume(&mut script, PauseReason::InsufficientResults);
    let work = parallel_work(&script);
    assert_eq!(work.usable_results, 1);
    assert_eq!(
        work.work
            .iter()
            .filter(|item| matches!(
                item.status,
                GroupWorkStatus::AwaitingRetry {
                    cause: GroupRetryCause::UserResumed,
                    ..
                }
            ))
            .count(),
        2
    );
    timed_out(&mut script, "p2-second", "m2", PROPOSAL);
    assert!(matches!(
        status_of(&script, "m2"),
        GroupWorkStatus::Exhausted { .. }
    ));
}

#[test]
fn review_has_the_same_minimum() {
    let mut script = to_reviewing(&ALL, 2);
    write_review(&mut script, "m1");
    timed_out(&mut script, "r-m2", "m2", Purpose::Review {});
    timed_out(&mut script, "r-m3", "m3", Purpose::Review {});
    assert_eq!(
        auto(&script),
        Decision::Pause(PauseReason::InsufficientResults)
    );
    let next = transition(advance(&script));
    assert_eq!(
        (next.to, next.reason, next.skipped),
        (GroupPhase::Discussing, Reason::UserAdvanced, None)
    );
    assert_eq!(next.missing, ids(&["m2", "m3"]));
}

#[test]
fn results_of_an_earlier_phase_do_not_fill_this_one() {
    let script = to_reviewing(&ALL, 2);
    assert_eq!(parallel_work(&script).usable_results, 0);
    assert_eq!(script.projection.proposals().count(), 3);
}

#[test]
fn an_unsettled_call_of_an_earlier_generation_is_no_evidence_here() {
    let mut script = to_proposing(&ALL, 2);
    script.start("old", "m1", PROPOSAL);
    enter(&mut script, GroupPhase::Reviewing, Reason::UserAdvanced);
    assert!(progress(&script).unresolved_calls.is_empty());
    assert_eq!(status_of(&script, "m1"), GroupWorkStatus::NotStarted);
}

#[test]
fn explicit_advance_with_two_results_goes_to_review_listing_who_is_missing() {
    let mut script = proposing();
    propose(&mut script, "m1");
    propose(&mut script, "m2");
    let next = transition(advance(&script));
    assert_eq!(
        (next.to, next.reason, next.skipped),
        (GroupPhase::Reviewing, Reason::UserAdvanced, None)
    );
    assert_eq!(next.missing, ids(&["m3"]));
}

#[test]
fn explicit_advance_under_two_proposals_skips_review_visibly() {
    let mut script = proposing();
    propose(&mut script, "m1");
    let next = transition(advance(&script));
    assert_eq!(
        (next.to, next.reason, next.skipped),
        (
            GroupPhase::Discussing,
            Reason::Skipped,
            Some(GroupPhase::Reviewing)
        )
    );
    assert_eq!(next.missing, ids(&["m2", "m3"]));
    apply(&mut script, &next);
    assert_eq!(auto(&script), Decision::NeedFloorPolicy);
}

#[test]
fn explicit_advance_drains_a_running_call_and_does_not_guess_the_target() {
    let mut script = proposing();
    propose(&mut script, "m1");
    script.start("p-m2", "m2", PROPOSAL);
    let before = script.room().phase_generation;
    let Decision::Drain(drain) = advance(&script) else {
        panic!("the call has to end first");
    };
    assert_eq!(drain.calls, [call("p-m2")]);
    assert_eq!(drain.floor_token, None);
    assert_eq!(script.room().phase_generation, before);

    script.submit("p-m2", proposal());
    assert_eq!(transition(advance(&script)).to, GroupPhase::Reviewing);
}

#[test]
fn a_drained_cancellation_leaves_the_advance_on_the_results_that_exist() {
    let mut script = proposing();
    propose(&mut script, "m1");
    script.start("p-m2", "m2", PROPOSAL);
    assert!(matches!(advance(&script), Decision::Drain(_)));
    script.end("p-m2", GroupCallOutcome::Cancelled);
    let next = transition(advance(&script));
    assert_eq!(next.to, GroupPhase::Discussing);
    assert_eq!(next.missing, ids(&["m2", "m3"]));
}

#[test]
fn a_running_summary_drains_even_a_finished_phase() {
    let mut script = proposing();
    for who in ALL {
        propose(&mut script, who);
    }
    script.start("sum", "m1", Purpose::Summary {});
    assert!(matches!(auto(&script), Decision::Drain(_)));
    assert_eq!(parallel_work(&script).usable_results, 3);
}

#[test]
fn a_pause_stops_automatic_evaluation_whatever_the_evidence() {
    for reason in [
        PauseReason::User,
        PauseReason::HostRestarted,
        PauseReason::BudgetReached,
        PauseReason::InsufficientResults,
    ] {
        let mut script = proposing();
        for who in ALL {
            propose(&mut script, who);
        }
        pause(&mut script, reason);
        assert_eq!(auto(&script), Decision::Paused(reason));
    }
}

#[test]
fn pause_and_resume_keep_the_generation_the_snapshot_and_the_roster() {
    let mut script = proposing();
    propose(&mut script, "m1");
    let before = progress(&script);
    let snapshot = before.binding.snapshot;
    pause(&mut script, PauseReason::HostRestarted);
    script.ok(Event::MemberAdded(MemberAdded {
        member: profile("m4"),
    }));
    assert_eq!(progress(&script).paused, Some(PauseReason::HostRestarted));
    resume(&mut script, PauseReason::HostRestarted);

    let after = progress(&script);
    assert_eq!(after.binding.snapshot, snapshot);
    assert_eq!(
        after.binding.phase_generation,
        before.binding.phase_generation
    );
    assert_eq!(parallel_work(&script).work.len(), 3);
    assert!(status_of(&script, "m1").is_submitted(), "not reissued");
}

#[test]
fn a_call_cancelled_by_a_restart_is_awaited_again_and_never_accepted_or_failed() {
    let mut script = proposing();
    propose(&mut script, "m1");
    script.start("unknown", "m2", PROPOSAL);
    pause(&mut script, PauseReason::HostRestarted);
    script.end("unknown", GroupCallOutcome::Cancelled);
    assert_eq!(auto(&script), Decision::Paused(PauseReason::HostRestarted));
    resume(&mut script, PauseReason::HostRestarted);

    assert_eq!(
        status_of(&script, "m2"),
        GroupWorkStatus::AwaitingRetry {
            call_id: call("unknown"),
            cause: GroupRetryCause::Cancelled
        }
    );
    let Decision::Waiting { outstanding, .. } = auto(&script) else {
        panic!("the work is still to do");
    };
    assert_eq!(
        outstanding
            .iter()
            .map(|item| item.member_id.clone())
            .collect::<Vec<_>>(),
        ids(&["m2", "m3"]),
        "the accepted slot is not offered again"
    );
    assert_eq!(parallel_work(&script).usable_results, 1);
}

#[test]
fn an_advance_may_act_through_the_pause_for_too_few_results_and_names_it() {
    let mut script = proposing();
    propose(&mut script, "m1");
    timed_out(&mut script, "p-m2", "m2", PROPOSAL);
    timed_out(&mut script, "p-m3", "m3", PROPOSAL);
    pause(&mut script, PauseReason::InsufficientResults);

    let progression = evaluate(&script, Trigger::UserAdvance).unwrap();
    assert_eq!(
        progression.resume_first,
        Some(PauseReason::InsufficientResults)
    );
    assert_eq!(transition(progression.decision).to, GroupPhase::Discussing);
}

#[test]
fn an_advance_cannot_act_through_any_other_pause() {
    for reason in [
        PauseReason::User,
        PauseReason::ClientDetached,
        PauseReason::HostRestarted,
        PauseReason::AllOffline,
        PauseReason::TooFewMembers,
        PauseReason::SystemSuspended,
        PauseReason::AuthorUnavailable,
        PauseReason::RecorderUnavailable,
    ] {
        let mut script = proposing();
        pause(&mut script, reason);
        assert_eq!(
            evaluate(&script, Trigger::UserAdvance).unwrap_err(),
            GroupMachineError::BlockedByPause(reason)
        );
    }
}

#[test]
fn an_explicit_advance_can_leave_a_spent_discussion_allocation() {
    let mut script = to_discussing(&ALL, 2);
    pause(&mut script, PauseReason::BudgetReached);
    assert_eq!(auto(&script), Decision::Paused(PauseReason::BudgetReached));
    let progression = evaluate(&script, Trigger::UserAdvance).unwrap();
    assert_eq!(progression.resume_first, Some(PauseReason::BudgetReached));
    assert_eq!(
        transition(progression.decision).to,
        GroupPhase::ListingDecisions
    );
}

#[test]
fn budget_pause_can_accept_a_partial_parallel_phase_without_removing_its_rules() {
    let mut script = proposing();
    propose(&mut script, "m1");
    pause(&mut script, PauseReason::BudgetReached);
    let progression = evaluate(&script, Trigger::UserAdvance).unwrap();
    assert_eq!(progression.resume_first, Some(PauseReason::BudgetReached));
    let next = transition(progression.decision);
    assert_eq!(next.to, GroupPhase::Discussing);
    assert_eq!(next.missing, ids(&["m2", "m3"]));
}

#[test]
fn an_advance_through_a_pause_still_drains_first() {
    let mut script = proposing();
    script.start("p-m1", "m1", PROPOSAL);
    pause(&mut script, PauseReason::InsufficientResults);
    let progression = evaluate(&script, Trigger::UserAdvance).unwrap();
    assert!(matches!(progression.decision, Decision::Drain(_)));
    assert_eq!(
        progression.resume_first,
        Some(PauseReason::InsufficientResults)
    );
}

#[test]
fn a_start_cannot_act_through_a_pause() {
    let mut script = room(&ALL, 2);
    pause(&mut script, PauseReason::InsufficientResults);
    assert_eq!(
        evaluate(&script, Trigger::UserStart).unwrap_err(),
        GroupMachineError::BlockedByPause(PauseReason::InsufficientResults)
    );
}

#[test]
fn model_auto_arbitration_discusses_a_single_proposal_instead_of_pausing() {
    let mut script = proposing();
    auto_arbitration(&mut script);
    propose(&mut script, "m1");
    timed_out(&mut script, "p-m2", "m2", PROPOSAL);
    timed_out(&mut script, "p-m3", "m3", PROPOSAL);
    let next = transition(auto(&script));
    assert_eq!(
        (next.to, next.reason, next.skipped),
        (
            GroupPhase::Discussing,
            Reason::Skipped,
            Some(GroupPhase::Reviewing)
        )
    );
    assert_eq!(next.missing, ids(&["m2", "m3"]));
}

#[test]
fn model_auto_arbitration_still_pauses_when_every_proposal_failed() {
    let mut script = proposing();
    auto_arbitration(&mut script);
    timed_out(&mut script, "p-m1", "m1", PROPOSAL);
    timed_out(&mut script, "p-m2", "m2", PROPOSAL);
    timed_out(&mut script, "p-m3", "m3", PROPOSAL);
    assert_eq!(
        auto(&script),
        Decision::Pause(PauseReason::InsufficientResults)
    );
}

#[test]
fn model_auto_arbitration_discusses_a_single_review() {
    let mut script = to_reviewing(&ALL, 2);
    auto_arbitration(&mut script);
    write_review(&mut script, "m1");
    timed_out(&mut script, "r-m2", "m2", Purpose::Review {});
    timed_out(&mut script, "r-m3", "m3", Purpose::Review {});
    let next = transition(auto(&script));
    assert_eq!(
        (next.to, next.reason, next.skipped),
        (GroupPhase::Discussing, Reason::Completed, None)
    );
    assert_eq!(next.missing, ids(&["m2", "m3"]));
}

#[test]
fn chair_can_move_on_with_a_real_proposal_while_a_peer_is_still_running() {
    let mut script = proposing();
    script.start("still-reading", "m3", PROPOSAL);
    propose(&mut script, "m1");
    assert!(matches!(
        evaluate(&script, Trigger::HostCheckIn).unwrap().decision,
        Decision::Waiting { .. }
    ));
    auto_arbitration(&mut script);
    assert!(matches!(auto(&script), Decision::Waiting { .. }));
    assert!(matches!(
        evaluate(&script, Trigger::HostCheckIn).unwrap().decision,
        Decision::Waiting { .. }
    ));
    chair_accepts_one_report(&mut script);
    let next = transition(evaluate(&script, Trigger::HostCheckIn).unwrap().decision);
    assert_eq!(next.to, GroupPhase::Discussing);
    assert_eq!(next.missing, ids(&["m2", "m3"]));
    assert_eq!(progress(&script).unresolved_calls, [call("still-reading")]);
}

#[test]
fn a_clock_cannot_manufacture_a_proposal_or_skip_a_pause() {
    let mut script = proposing();
    auto_arbitration(&mut script);
    script.start("busy", "m1", PROPOSAL);
    assert!(matches!(
        evaluate(&script, Trigger::HostCheckIn).unwrap().decision,
        Decision::Waiting { .. }
    ));
    pause(&mut script, PauseReason::InsufficientResults);
    assert_eq!(
        evaluate(&script, Trigger::HostCheckIn).unwrap().decision,
        Decision::Paused(PauseReason::InsufficientResults)
    );
}
