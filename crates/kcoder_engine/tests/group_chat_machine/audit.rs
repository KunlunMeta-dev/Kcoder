//! `Auditing`: frozen auditors, the actual author, the exact plan and the revision budget.
use super::*;

const AUDIT: Purpose = Purpose::Audit { plan_version: 1 };

fn audit_progress(script: &Script) -> GroupAuditProgress {
    match progress(script).work {
        GroupPhaseWork::Audit(audit) => *audit,
        other => panic!("expected an audit, got {other:?}"),
    }
}

fn auditors(script: &Script) -> Vec<GroupMemberId> {
    let audit = audit_progress(script);
    audit
        .work
        .work
        .into_iter()
        .map(|item| item.member_id)
        .collect()
}

/// Both auditors report on `version`, the first unfaithfully.
fn audit_unfaithfully(script: &mut Script, version: u32, fill: char) {
    audit(script, "m2", version, fill, false);
    audit(script, "m3", version, fill, true);
}

/// Follows the policy through one audit that finds a problem, and writes the next version.
fn return_and_redraft(script: &mut Script, version: u32, fill: char, next_fill: char) {
    audit_unfaithfully(script, version, fill);
    let returned = transition(auto(script));
    assert_eq!(returned.to, GroupPhase::Drafting);
    apply(script, &returned);
    draft_plan(script, version + 1, next_fill);
    follow(script);
}

#[test]
fn every_participant_but_the_writer_audits_with_a_quorum_of_two() {
    let script = to_auditing(&ALL, 2);
    assert_eq!(auditors(&script), ids(&["m2", "m3"]));
    let audit = audit_progress(&script);
    assert_eq!(audit.plan_author, member("m1"));
    assert_eq!(audit.work.required_results, 2);
    assert_eq!(audit.plan.version, 1);
    assert!(matches!(auto(&script), Decision::Waiting { .. }));
}

#[test]
fn a_two_member_room_audits_with_its_one_auditor() {
    let mut script = to_auditing(&["m1", "m2"], 2);
    assert_eq!(auditors(&script), ids(&["m2"]));
    assert_eq!(audit_progress(&script).work.required_results, 1);
    audit(&mut script, "m2", 1, 'a', true);
    let next = transition(auto(&script));
    assert_eq!(
        (next.to, next.reason),
        (GroupPhase::AwaitingFinal, Reason::Completed)
    );
}

#[test]
fn a_two_member_room_can_return_a_plan_on_its_one_report() {
    let mut script = to_auditing(&["m1", "m2"], 2);
    audit(&mut script, "m2", 1, 'a', false);
    assert_eq!(transition(auto(&script)).to, GroupPhase::Drafting);
}

#[test]
fn a_changed_author_does_not_change_who_audits() {
    let mut script = to_auditing(&ALL, 2);
    script.ok(author_is("m2"));
    assert_eq!(auditors(&script), ids(&["m2", "m3"]));
    assert_eq!(audit_progress(&script).plan_author, member("m1"));
    audit(&mut script, "m2", 1, 'a', true);
    audit(&mut script, "m3", 1, 'a', true);
    assert_eq!(transition(auto(&script)).to, GroupPhase::AwaitingFinal);
}

#[test]
fn the_excluded_member_is_the_actual_writer_and_not_the_room_author() {
    let mut script = to_drafting(&ALL, 2);
    draft_plan(&mut script, 1, 'a');
    script.ok(author_is("m2"));
    enter(&mut script, GroupPhase::Auditing, Reason::Completed);
    assert_eq!(script.room().author, member("m2"));
    assert_eq!(auditors(&script), ids(&["m2", "m3"]));
}

#[test]
fn a_taken_over_draft_excludes_the_member_who_finished_it() {
    let mut script = to_drafting(&ALL, 2);
    timed_out(
        &mut script,
        "draft-failed",
        "m1",
        Purpose::Draft { plan_version: 1 },
    );
    script.ok(author_is("m2"));
    draft_plan(&mut script, 1, 'a');
    enter(&mut script, GroupPhase::Auditing, Reason::Completed);
    assert_eq!(audit_progress(&script).plan_author, member("m2"));
    assert_eq!(auditors(&script), ids(&["m1", "m3"]));
}

#[test]
fn the_writer_of_a_user_edited_version_is_found_through_its_origin() {
    let mut script = to_drafting(&ALL, 2);
    draft_plan(&mut script, 1, 'a');
    script.ok(plan_edit(1, 2, 'b'));
    script.ok(plan_edit(2, 3, 'c'));
    script.ok(author_is("m3"));
    enter(&mut script, GroupPhase::Auditing, Reason::Completed);
    let audit = audit_progress(&script);
    assert_eq!(audit.plan.version, 3);
    assert_eq!(audit.plan.sha256, digest('c'));
    assert_eq!(audit.plan_author, member("m1"));
    assert_eq!(auditors(&script), ids(&["m2", "m3"]));
}

#[test]
fn the_writer_cannot_audit_their_own_plan() {
    let mut script = to_auditing(&ALL, 2);
    audit(&mut script, "m1", 1, 'a', true);
    assert_eq!(
        auto_error(&script),
        GroupMachineError::ConflictingHistory(
            "a call came from a member outside the frozen roster"
        )
    );
}

#[test]
fn the_auditors_are_frozen_at_entry() {
    let mut script = to_drafting(&ALL, 2);
    draft_plan(&mut script, 1, 'a');
    script.ok(offline("m3"));
    enter(&mut script, GroupPhase::Auditing, Reason::Completed);
    script.ok(restored("m3"));
    assert_eq!(auditors(&script), ids(&["m2"]), "m3 came back too late");
    assert_eq!(audit_progress(&script).work.required_results, 1);

    let mut script = to_auditing(&ALL, 2);
    script.ok(removed("m3"));
    assert_eq!(auditors(&script), ids(&["m2", "m3"]));
    assert_eq!(audit_progress(&script).work.required_results, 2);
}

#[test]
fn no_eligible_auditor_is_not_a_pass() {
    let mut script = to_drafting(&ALL, 2);
    draft_plan(&mut script, 1, 'a');
    script.ok(offline("m2"));
    script.ok(offline("m3"));
    enter(&mut script, GroupPhase::Auditing, Reason::Completed);
    assert!(auditors(&script).is_empty());
    assert_eq!(
        auto(&script),
        Decision::Pause(PauseReason::InsufficientResults)
    );

    let next = transition(advance(&script));
    assert_eq!(
        (next.to, next.reason),
        (GroupPhase::AwaitingFinal, Reason::UserAdvanced),
        "the user may go on, to a gate that is still theirs"
    );
}

#[test]
fn resuming_an_insufficient_audit_retries_the_timeout_and_keeps_the_other_report() {
    let mut script = to_auditing(&ALL, 2);
    audit(&mut script, "m2", 1, 'a', true);
    timed_out(&mut script, "slow", "m3", AUDIT);
    pause(&mut script, PauseReason::InsufficientResults);
    resume(&mut script, PauseReason::InsufficientResults);
    let work = audit_progress(&script).work;
    assert_eq!(work.usable_results, 1);
    assert!(work.work.iter().any(|slot| matches!(
        slot.status,
        GroupWorkStatus::AwaitingRetry {
            cause: GroupRetryCause::AuditTimeout,
            ..
        }
    )));
}

#[test]
fn too_few_reports_pause_and_never_return_or_pass_the_plan() {
    let mut script = to_auditing(&ALL, 2);
    audit(&mut script, "m2", 1, 'a', false);
    timed_out(&mut script, "audit-m3", "m3", AUDIT);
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
    let next = transition(progression.decision);
    assert_eq!(next.to, GroupPhase::AwaitingFinal);
    assert_eq!(next.missing, ids(&["m3"]));
    assert_eq!(next.plan_void, None);
}

#[test]
fn a_running_audit_is_drained_before_an_advance() {
    let mut script = to_auditing(&ALL, 2);
    script.start("audit-m2", "m2", AUDIT);
    assert!(matches!(advance(&script), Decision::Drain(_)));
}

#[test]
fn a_faithful_quorum_goes_on_and_every_audit_stays() {
    let mut script = to_auditing(&ALL, 2);
    audit(&mut script, "m2", 1, 'a', true);
    audit(&mut script, "m3", 1, 'a', true);
    let next = transition(auto(&script));
    assert_eq!(next.to, GroupPhase::AwaitingFinal);
    apply(&mut script, &next);
    assert_eq!(script.projection.plan_version(1).unwrap().audits.len(), 2);
    assert!(script.room().plan.is_some());
}

#[test]
fn an_unfaithful_report_returns_the_plan_and_asks_for_the_void_first() {
    let mut script = to_auditing(&ALL, 2);
    audit_unfaithfully(&mut script, 1, 'a');
    let audit = audit_progress(&script);
    assert_eq!(audit.unfaithful_reports, 1);
    assert_eq!(audit.returned_revisions, 0);

    let next = transition(auto(&script));
    assert_eq!(
        (next.to, next.reason),
        (GroupPhase::Drafting, Reason::PlanReturned)
    );
    let void = next.plan_void.unwrap();
    assert_eq!(
        (void.version, void.reason),
        (1, PlanVoidReason::AuditReturned)
    );
    assert!(script.room().plan.is_some(), "only a proposal");

    apply(&mut script, &next);
    let fact = script.projection.plan_version(1).unwrap();
    assert_eq!(fact.audits.len(), 2, "the version and its audits stay");
    assert!(fact.voided.is_some());
}

#[test]
fn a_crash_between_the_void_and_the_phase_row_continues_from_the_void() {
    let mut script = to_auditing(&ALL, 2);
    audit_unfaithfully(&mut script, 1, 'a');
    script.ok(Event::PlanVoided(PlanVoided {
        version: 1,
        reason: PlanVoidReason::AuditReturned,
    }));
    assert!(audit_progress(&script).plan_voided);
    let next = transition(auto(&script));
    assert_eq!(next.to, GroupPhase::Drafting);
    assert_eq!(next.plan_void, None, "written once");
}

#[test]
fn a_returned_void_that_the_audits_do_not_support_is_a_conflict() {
    let mut script = to_auditing(&ALL, 2);
    audit(&mut script, "m2", 1, 'a', true);
    audit(&mut script, "m3", 1, 'a', true);
    script.ok(Event::PlanVoided(PlanVoided {
        version: 1,
        reason: PlanVoidReason::AuditReturned,
    }));
    assert!(matches!(
        evaluate(&script, Trigger::Automatic).unwrap_err(),
        GroupMachineError::ConflictingHistory(_)
    ));
}

#[test]
fn any_other_void_leaves_the_audit_without_its_plan() {
    let mut script = to_auditing(&ALL, 2);
    script.ok(Event::PlanVoided(PlanVoided {
        version: 1,
        reason: PlanVoidReason::UserAbandoned,
    }));
    assert_eq!(auto_error(&script), GroupMachineError::AuditPlanChanged);
}

#[test]
fn an_audit_of_another_version_is_rejected_and_the_phase_does_not_adopt_it() {
    let mut script = to_auditing(&ALL, 2);
    audit(&mut script, "m2", 1, 'a', true);
    script.ok(plan_edit(1, 2, 'b'));
    assert_eq!(auto_error(&script), GroupMachineError::AuditPlanChanged);
    audit(&mut script, "m3", 2, 'b', true);
    assert_eq!(auto_error(&script), GroupMachineError::AuditPlanChanged);
}

#[test]
fn a_phase_entered_with_no_plan_cannot_audit() {
    let mut script = to_drafting(&ALL, 2);
    enter(&mut script, GroupPhase::Auditing, Reason::Completed);
    assert_eq!(auto_error(&script), GroupMachineError::AuditPlanChanged);
}

#[test]
fn reports_of_an_earlier_audit_do_not_count_for_a_new_version() {
    let mut script = to_auditing(&ALL, 2);
    return_and_redraft(&mut script, 1, 'a', 'b');
    let audit = audit_progress(&script);
    assert_eq!(audit.plan.version, 2);
    assert_eq!(audit.work.usable_results, 0);
    assert_eq!(audit.unfaithful_reports, 0);
    assert_eq!(audit.returned_revisions, 1);
}

#[test]
fn a_cap_of_zero_never_returns_and_keeps_the_audit() {
    let mut script = to_auditing(&ALL, 0);
    audit_unfaithfully(&mut script, 1, 'a');
    let next = transition(auto(&script));
    assert_eq!(next.to, GroupPhase::AwaitingFinal);
    assert_eq!(next.plan_void, None);
    apply(&mut script, &next);
    assert_eq!(script.projection.plan_version(1).unwrap().audits.len(), 2);
}

#[test]
fn a_cap_of_one_returns_once() {
    let mut script = to_auditing(&ALL, 1);
    return_and_redraft(&mut script, 1, 'a', 'b');
    audit_unfaithfully(&mut script, 2, 'b');
    assert_eq!(transition(auto(&script)).to, GroupPhase::AwaitingFinal);
}

#[test]
fn owner_can_revise_a_rejected_plan_after_the_cap_and_must_obtain_fresh_audits() {
    let mut script = to_auditing(&ALL, 0);
    let decisions = script.room().decisions.clone();
    audit_unfaithfully(&mut script, 1, 'a');
    follow(&mut script);
    assert!(matches!(auto(&script), Decision::NeedFinalization { .. }));

    let retry = transition(advance(&script));
    assert_eq!(
        (retry.to, retry.reason),
        (GroupPhase::Drafting, Reason::UserAdvanced)
    );
    assert_eq!(retry.plan_void, None);
    apply(&mut script, &retry);
    assert_eq!(script.projection.plan_version(1).unwrap().audits.len(), 2);
    draft_plan(&mut script, 2, 'b');
    follow(&mut script);
    assert_eq!(audit_progress(&script).work.usable_results, 0);
    assert!(matches!(auto(&script), Decision::Waiting { .. }));

    audit(&mut script, "m2", 2, 'b', true);
    audit(&mut script, "m3", 2, 'b', true);
    follow(&mut script);
    assert_eq!(script.room().decisions, decisions);
    assert!(matches!(
        advance(&script),
        Decision::NeedFinalization { .. }
    ));
}

#[test]
fn a_cap_of_two_returns_twice() {
    let mut script = to_auditing(&ALL, 2);
    return_and_redraft(&mut script, 1, 'a', 'b');
    return_and_redraft(&mut script, 2, 'b', 'c');
    assert_eq!(audit_progress(&script).returned_revisions, 2);
    audit_unfaithfully(&mut script, 3, 'c');
    assert_eq!(transition(auto(&script)).to, GroupPhase::AwaitingFinal);
}

#[test]
fn user_edits_number_versions_and_spend_no_revision() {
    let mut script = to_drafting(&ALL, 1);
    draft_plan(&mut script, 1, 'a');
    script.ok(plan_edit(1, 2, 'b'));
    script.ok(plan_edit(2, 3, 'c'));
    enter(&mut script, GroupPhase::Auditing, Reason::Completed);
    audit_unfaithfully(&mut script, 3, 'c');
    assert_eq!(audit_progress(&script).returned_revisions, 0);
    assert_eq!(
        transition(auto(&script)).to,
        GroupPhase::Drafting,
        "version 3 is still the first draft of this lineage"
    );
}

#[test]
fn a_cycle_abandoned_earlier_spends_nothing_of_the_next_lineage() {
    let mut script = to_auditing(&ALL, 1);
    return_and_redraft(&mut script, 1, 'a', 'b');
    assert_eq!(audit_progress(&script).returned_revisions, 1);

    script.ok(Event::PlanVoided(PlanVoided {
        version: 2,
        reason: PlanVoidReason::UserAbandoned,
    }));
    enter(&mut script, GroupPhase::Discussing, Reason::UserAbandoned);
    enter(&mut script, GroupPhase::ListingDecisions, Reason::Completed);
    list(&mut script, "list-2", vec![]);
    confirm(&mut script, &[]);
    follow(&mut script);
    follow(&mut script);
    draft_plan(&mut script, 3, 'c');
    follow(&mut script);

    assert_eq!(audit_progress(&script).returned_revisions, 0);
    audit_unfaithfully(&mut script, 3, 'c');
    assert_eq!(transition(auto(&script)).to, GroupPhase::Drafting);
}

#[test]
fn a_pause_and_resume_keep_the_auditors_and_the_plan() {
    let mut script = to_auditing(&ALL, 2);
    audit(&mut script, "m2", 1, 'a', true);
    pause(&mut script, PauseReason::HostRestarted);
    script.ok(author_is("m2"));
    assert_eq!(auto(&script), Decision::Paused(PauseReason::HostRestarted));
    resume(&mut script, PauseReason::HostRestarted);
    assert_eq!(auditors(&script), ids(&["m2", "m3"]));
    assert!(status_of(&script, "m2").is_submitted(), "not asked again");
}

#[test]
fn model_auto_arbitration_keeps_an_incomplete_audit_open_for_retry() {
    let mut script = to_auditing(&ALL, 2);
    auto_arbitration(&mut script);
    audit(&mut script, "m2", 1, 'a', true);
    timed_out(&mut script, "audit-m3", "m3", AUDIT);
    assert_eq!(
        auto(&script),
        Decision::Pause(PauseReason::InsufficientResults)
    );

    // With nobody available, the room still needs an independent review.
    let mut script = to_drafting(&ALL, 2);
    auto_arbitration(&mut script);
    draft_plan(&mut script, 1, 'a');
    script.ok(offline("m2"));
    script.ok(offline("m3"));
    enter(&mut script, GroupPhase::Auditing, Reason::Completed);
    assert_eq!(
        auto(&script),
        Decision::Pause(PauseReason::InsufficientResults)
    );
    // Older versions stored a final-confirmation gate even after zero submissions.
    enter(&mut script, GroupPhase::AwaitingFinal, Reason::Completed);
    assert_eq!(transition(advance(&script)).to, GroupPhase::Drafting);
}

#[test]
fn automatic_reconciliation_preserves_decisions_and_requires_fresh_audits() {
    let original = to_auditing(&ALL, 0);
    let mut script = Script {
        projection: GroupProjection::new(room_id()),
        rows: Vec::new(),
    };
    for row in original.rows {
        let mut event = row.known_event().unwrap().clone();
        if let Event::RoomCreated(config) = &mut event {
            config.policy.automatic_workflow = true;
            config.policy.auto_adopt_decisions = true;
            config.policy.decision_policy_version = 2;
        }
        script.ok(event);
    }
    let decisions = script.room().decisions.clone();
    audit_unfaithfully(&mut script, 1, 'a');
    follow(&mut script);
    assert_eq!(script.room().phase, GroupPhase::AwaitingFinal);
    let recovery = transition(auto(&script));
    assert_eq!(
        (recovery.to, recovery.reason),
        (GroupPhase::Drafting, Reason::Completed)
    );
    apply(&mut script, &recovery);
    draft_plan(&mut script, 2, 'b');
    follow(&mut script);
    assert_eq!(audit_progress(&script).work.usable_results, 0);
    audit_unfaithfully(&mut script, 2, 'b');
    follow(&mut script);
    follow(&mut script);
    draft_plan(&mut script, 3, 'c');
    follow(&mut script);
    let mut regressed = Script {
        projection: GroupProjection::new(room_id()),
        rows: Vec::new(),
    };
    for row in &script.rows {
        regressed.ok(row.known_event().unwrap().clone());
    }
    audit(&mut regressed, "m2", 3, 'c', false);
    audit(&mut regressed, "m3", 3, 'c', false);
    follow(&mut regressed);
    assert_eq!(transition(auto(&regressed)).to, GroupPhase::Drafting);
    audit_unfaithfully(&mut script, 3, 'c');
    follow(&mut script);
    assert!(matches!(auto(&script), Decision::EndWithoutConsensus));
    assert_eq!(script.room().decisions, decisions);
}

#[test]
fn unanimous_objections_trigger_a_narrower_answer_before_ending() {
    let original = to_auditing(&ALL, 0);
    let mut script = Script {
        projection: GroupProjection::new(room_id()),
        rows: Vec::new(),
    };
    for row in original.rows {
        let mut event = row.known_event().unwrap().clone();
        if let Event::RoomCreated(config) = &mut event {
            config.policy.automatic_workflow = true;
            config.policy.auto_adopt_decisions = true;
            config.policy.decision_policy_version = 2;
        }
        script.ok(event);
    }
    for (version, fill, next) in [(1, 'a', 'b'), (2, 'b', 'c')] {
        audit(&mut script, "m2", version, fill, false);
        audit(&mut script, "m3", version, fill, false);
        follow(&mut script);
        follow(&mut script);
        draft_plan(&mut script, version + 1, next);
        follow(&mut script);
    }
    let mut approved = Script {
        projection: GroupProjection::new(room_id()),
        rows: Vec::new(),
    };
    for row in &script.rows {
        approved.ok(row.known_event().unwrap().clone());
    }
    audit(&mut approved, "m2", 3, 'c', true);
    audit(&mut approved, "m3", 3, 'c', true);
    follow(&mut approved);
    assert!(matches!(auto(&approved), Decision::NeedFinalization { .. }));
    assert!(
        approved
            .room()
            .plan
            .as_ref()
            .unwrap()
            .audits
            .iter()
            .all(|audit| audit.report.faithful)
    );

    audit(&mut script, "m2", 3, 'c', false);
    audit(&mut script, "m3", 3, 'c', false);
    follow(&mut script);
    assert!(matches!(auto(&script), Decision::EndWithoutConsensus));
}
