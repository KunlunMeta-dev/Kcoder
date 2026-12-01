//! Plan versions, audits and conversion. `Script::refuse` also proves nothing moved.
use super::*;

#[test]
fn plan_versions_increase_and_are_attributed() {
    let mut script = planned();
    let first = script.projection.plan_version(1).unwrap();
    assert_eq!(
        first.origin,
        GroupPlanOrigin::Call {
            call_id: call("draft-1"),
            member_id: member("m1"),
        }
    );
    assert_eq!(first.audits.len(), 1);
    assert_eq!(first.audits[0].audit.member_id, member("m2"));
    assert_eq!(first.audits[0].audit.call_id, call("audit-1"));

    assert_eq!(
        script.refuse(Event::CallStarted(script.started(
            "repeat",
            "m1",
            Purpose::Draft { plan_version: 1 }
        ))),
        "a draft call must name a new plan version"
    );
    script.start("draft-5", "m1", Purpose::Draft { plan_version: 5 });
    script.start("draft-4", "m1", Purpose::Draft { plan_version: 4 });
    script.start("draft-3", "m2", Purpose::Draft { plan_version: 3 });
    script.submit("draft-5", plan_submission(5, 'e'));
    assert_eq!(script.room().plan.as_ref().unwrap().version, 5);
    assert_eq!(
        script.refuse_submission("draft-4", plan_submission(4, 'd')),
        "plan version must increase"
    );
    script.end("draft-4", GroupCallOutcome::Cancelled);
    assert_eq!(
        script.refuse(plan_edit(1, 6, 'f')),
        "the edit does not start from the current plan"
    );
    assert_eq!(
        script.refuse(plan_edit(5, 4, 'f')),
        "plan version must increase"
    );
    assert_eq!(
        script.refuse_submission(
            "draft-3",
            AcceptedSubmission::PlanSubmitted(AcceptedPlan {
                version: 3,
                sha256: digest('c'),
                markdown: SECRET.into(),
                decision_coverage: vec![PlanDecisionCoverage {
                    decision_id: decision_id("d9"),
                    section: "section".into(),
                }],
                conclusion: String::new(),
                actions: Vec::new(),
            })
        ),
        "plan version must increase",
        "the version rule comes first here"
    );
}

#[test]
fn plan_coverage_and_audit_issues_name_real_decisions() {
    let mut script = Script::new();
    script.phase(GroupPhase::Drafting);
    script.start("draft", "m1", Purpose::Draft { plan_version: 1 });
    assert_eq!(
        script.refuse_submission(
            "draft",
            AcceptedSubmission::PlanSubmitted(AcceptedPlan {
                version: 1,
                sha256: digest('a'),
                markdown: SECRET.into(),
                decision_coverage: vec![PlanDecisionCoverage {
                    decision_id: decision_id("d9"),
                    section: "section".into(),
                }],
                conclusion: String::new(),
                actions: Vec::new(),
            })
        ),
        "plan coverage names an unknown decision"
    );
    script.submit("draft", plan_submission(1, 'a'));
    script.phase(GroupPhase::Auditing);
    script.start("audit", "m2", Purpose::Audit { plan_version: 1 });
    assert_eq!(
        script.refuse_submission(
            "audit",
            AcceptedSubmission::PlanAudited(PlanAuditReport {
                plan_version: 1,
                plan_sha256: digest('a'),
                faithful: false,
                issues: vec![PlanAuditIssue {
                    decision_id: Some(decision_id("d9")),
                    problem: SECRET.into(),
                }],
            })
        ),
        "an audit issue names an unknown decision"
    );
}

#[test]
fn a_stale_audit_cannot_attach_to_a_newer_version() {
    let mut script = planned();
    script.start("audit-old", "m3", Purpose::Audit { plan_version: 1 });
    script.start("audit-digest", "m2", Purpose::Audit { plan_version: 1 });
    assert_eq!(
        script.refuse_submission("audit-digest", audit_report(1, 'f')),
        "the audit does not name the current plan"
    );
    script.ok(plan_edit(1, 2, 'b'));
    assert_eq!(
        script.refuse_submission("audit-old", audit_report(1, 'a')),
        "the audit does not name the current plan"
    );
    script.end("audit-old", GroupCallOutcome::Cancelled);
    assert_eq!(
        script.refuse(Event::CallStarted(script.started(
            "audit-past",
            "m3",
            Purpose::Audit { plan_version: 1 }
        ))),
        "an audit call must name the current plan"
    );
    assert_eq!(script.room().plan.as_ref().unwrap().audits.len(), 0);
    assert_eq!(script.projection.plan_version(2).unwrap().audits.len(), 0);
    assert_eq!(script.projection.plan_version(1).unwrap().audits.len(), 1);
}

#[test]
fn a_user_edit_exposes_the_new_version_and_keeps_old_audits() {
    let mut script = planned();
    script.ok(plan_edit(1, 2, 'b'));

    let current = script.room().plan.as_ref().unwrap();
    assert_eq!(current.version, 2);
    assert_eq!(current.sha256, digest('b'));
    assert!(current.audits.is_empty());
    assert!(current.edited_by_user_after_audit);
    // The user edits the text; the host's conclusion and actions stay with it.
    assert_eq!(current.conclusion, PLAN_CONCLUSION);
    assert_eq!(current.actions.len(), 1);
    assert_eq!(current.actions[0].verification, "The health check passes");

    let new = script.projection.plan_version(2).unwrap();
    assert_eq!(
        new.origin,
        GroupPlanOrigin::User {
            previous_version: 1
        }
    );
    let old = script.projection.plan_version(1).unwrap();
    assert_eq!(old.audits.len(), 1, "audit history is immutable");
    assert_eq!(old.sha256, digest('a'));
    assert!(!old.edited_by_user_after_audit);
    assert_eq!(script.projection.plan_versions().count(), 2);

    // Finalizing has to tell the truth about that edit, until a new audit covers it.
    assert_eq!(
        script.refuse(plan_final(2, 'b', false)),
        "finalization misstates whether the text was edited after audit"
    );
    script.call(
        "audit-2",
        "m2",
        Purpose::Audit { plan_version: 2 },
        audit_report(2, 'b'),
    );
    assert!(
        !script
            .room()
            .plan
            .as_ref()
            .unwrap()
            .edited_by_user_after_audit
    );
    script.ok(plan_final(2, 'b', false));
}

#[test]
fn voiding_ends_the_current_version_and_its_number() {
    let mut script = planned();
    let voided = |version| {
        Event::PlanVoided(PlanVoided {
            version,
            reason: PlanVoidReason::UserAbandoned,
        })
    };
    assert_eq!(
        script.refuse(voided(2)),
        "the void does not name the current plan"
    );
    script.start("late-audit", "m3", Purpose::Audit { plan_version: 1 });
    let at = script.ok(voided(1));
    assert!(script.room().plan.is_none());
    assert_eq!(
        script.refuse_submission("late-audit", audit_report(1, 'a')),
        "there is no current plan to audit"
    );
    script.end("late-audit", GroupCallOutcome::Cancelled);
    let fact = script.projection.plan_version(1).unwrap();
    assert_eq!(fact.voided.unwrap().sequence, at);
    assert_eq!(fact.audits.len(), 1);
    assert_eq!(
        script.refuse(voided(1)),
        "the void does not name the current plan"
    );
    assert_eq!(
        script.refuse(plan_final(1, 'a', false)),
        "there is no current plan to finalize"
    );
    assert_eq!(
        script.refuse(plan_edit(1, 2, 'b')),
        "the edit does not start from the current plan"
    );
    assert_eq!(
        script.refuse(Event::CallStarted(script.started(
            "draft-again",
            "m1",
            Purpose::Draft { plan_version: 1 }
        ))),
        "a draft call must name a new plan version"
    );
    script.call(
        "draft-2",
        "m1",
        Purpose::Draft { plan_version: 2 },
        plan_submission(2, 'b'),
    );
    assert_eq!(script.room().plan.as_ref().unwrap().version, 2);
}

#[test]
fn finalization_and_conversion_bind_the_exact_plan() {
    let mut script = planned();
    assert_eq!(
        script.refuse(converted(1, 'a', "r1", "t1")),
        "only the finalized plan can convert"
    );
    let wrong = "finalization does not name the current plan";
    assert_eq!(script.refuse(plan_final(2, 'a', false)), wrong);
    assert_eq!(script.refuse(plan_final(1, 'b', false)), wrong);
    let at = script.ok(plan_final(1, 'a', false));
    assert_eq!(
        script
            .projection
            .plan_version(1)
            .unwrap()
            .finalized
            .unwrap()
            .sequence,
        at
    );
    assert_eq!(
        script.room().phase,
        GroupPhase::Finalized,
        "in the same fold"
    );

    assert_eq!(
        script.refuse(converted(2, 'a', "r1", "t1")),
        "only the finalized plan can convert"
    );
    assert_eq!(
        script.refuse(converted(1, 'b', "r1", "t1")),
        "the conversion does not name the finalized digest"
    );
    let at = script.ok(converted(1, 'a', "r1", "t1"));
    let conversion = script.projection.plan_conversion("r1").unwrap();
    assert_eq!(conversion.sequence, at);
    assert_eq!(conversion.conversion.task_thread_id, "t1");
    assert_eq!(
        script.refuse(converted(1, 'a', "r1", "t1")),
        "the conversion request is already recorded",
        "a repeat reconciles with the original row"
    );
    assert_eq!(
        script.refuse(converted(1, 'a', "r1", "t2")),
        "the conversion request is already recorded"
    );
    assert_eq!(
        script.refuse(converted(1, 'a', "r2", "t1")),
        "the conversion task is already recorded"
    );
    script.ok(converted(1, 'a', "r2", "t2"));
}
