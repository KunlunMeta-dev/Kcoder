//! Rooms walked to a phase with real rows, and checked calls into the policy.
use super::*;

pub(super) const ALL: [&str; 3] = ["m1", "m2", "m3"];

pub(super) fn room(names: &[&str], max_plan_revisions: u32) -> Script {
    let mut config = configuration(ROOM);
    config.members = names.iter().copied().map(profile).collect();
    config.author = member(names[0]);
    config.policy.max_plan_revisions = max_plan_revisions;
    let mut script = Script {
        projection: GroupProjection::new(room_id()),
        rows: Vec::new(),
    };
    script.ok(Event::RoomCreated(config));
    script
}

pub(super) fn ids(names: &[&str]) -> Vec<GroupMemberId> {
    names.iter().copied().map(member).collect()
}

/// Evaluates, and proves the policy left its source as it found it and bound its answer.
#[track_caller]
pub(super) fn evaluate(
    script: &Script,
    trigger: Trigger,
) -> Result<GroupProgression, GroupMachineError> {
    let before = script.projection.clone();
    let result = evaluate_progression(&script.projection, trigger);
    assert!(script.projection == before, "the policy changed its source");
    if let Ok(progression) = &result {
        assert_eq!(progression.binding.based_on_sequence, script.last());
        assert_eq!(progression.binding.phase, script.room().phase);
        assert_eq!(
            progression.binding.phase_generation,
            script.room().phase_generation
        );
        assert_eq!(progression.trigger, trigger);
    }
    result
}

#[track_caller]
pub(super) fn auto(script: &Script) -> Decision {
    evaluate(script, Trigger::Automatic).unwrap().decision
}

#[track_caller]
pub(super) fn advance(script: &Script) -> Decision {
    evaluate(script, Trigger::UserAdvance).unwrap().decision
}

#[track_caller]
pub(super) fn auto_error(script: &Script) -> GroupMachineError {
    let error = evaluate(script, Trigger::Automatic).unwrap_err();
    assert_eq!(read_phase_progress(&script.projection).unwrap_err(), error);
    error
}

#[track_caller]
pub(super) fn transition(decision: Decision) -> GroupPhaseTransition {
    match decision {
        Decision::EnterPhase(transition) => transition,
        other => panic!("expected a transition, got {other:?}"),
    }
}

#[track_caller]
pub(super) fn progress(script: &Script) -> GroupPhaseProgress {
    read_phase_progress(&script.projection).unwrap()
}

#[track_caller]
pub(super) fn parallel_work(script: &Script) -> GroupParallelWork {
    match progress(script).work {
        GroupPhaseWork::Parallel(work) | GroupPhaseWork::Voting(work) => work,
        GroupPhaseWork::Audit(audit) => audit.work,
        other => panic!("expected parallel work, got {other:?}"),
    }
}

#[track_caller]
pub(super) fn status_of(script: &Script, who: &str) -> GroupWorkStatus {
    let work = parallel_work(script);
    let item = work.work.iter().find(|item| item.member_id == member(who));
    item.unwrap().status.clone()
}

/// Writes what a proposal asks for, as the future coordinator would.
pub(super) fn apply(script: &mut Script, proposal: &GroupPhaseTransition) -> u64 {
    if let Some(void) = proposal.plan_void {
        script.ok(Event::PlanVoided(PlanVoided {
            version: void.version,
            reason: void.reason,
        }));
    }
    let input_event_watermark = script.last();
    script.ok(Event::PhaseChanged(PhaseChanged {
        from: proposal.from,
        snapshot: GroupPhaseSnapshot {
            phase: proposal.to,
            charter_revision: proposal.charter_revision,
            phase_generation: proposal.next_generation,
            input_event_watermark,
        },
        reason: proposal.reason,
    }))
}

/// Takes the transition the automatic trigger proposes.
#[track_caller]
pub(super) fn follow(script: &mut Script) -> u64 {
    let proposal = transition(auto(script));
    apply(script, &proposal)
}

pub(super) fn enter(script: &mut Script, phase: GroupPhase, reason: Reason) -> u64 {
    let change = PhaseChanged {
        reason,
        ..script.next_phase(phase)
    };
    script.ok(Event::PhaseChanged(change))
}

pub(super) fn pause(script: &mut Script, reason: PauseReason) -> u64 {
    script.ok(Event::Paused(Paused { reason }))
}

pub(super) fn resume(script: &mut Script, reason: PauseReason) -> u64 {
    script.ok(Event::Resumed(Resumed { reason }))
}

pub(super) fn removed(who: &str) -> Event {
    Event::MemberRemoved(MemberRemoved {
        member_id: member(who),
    })
}

pub(super) fn restored(who: &str) -> Event {
    Event::MemberRestored(MemberRestored {
        member_id: member(who),
    })
}

pub(super) fn author_is(who: &str) -> Event {
    Event::AuthorChanged(AuthorChanged {
        member_id: member(who),
        reason: AuthorChangeReason::UserSelected,
    })
}

pub(super) fn revise_charter(script: &mut Script) -> u64 {
    let revision = script.room().charter_revision + 1;
    script.ok(Event::CharterRevised(CharterRevised {
        revision,
        charter: charter("revised"),
    }))
}

/// A started call that ended without a result.
pub(super) fn failed(
    script: &mut Script,
    id: &str,
    who: &str,
    purpose: Purpose,
    outcome: GroupCallOutcome,
    effect: GroupResponseEffect,
) -> u64 {
    script.start(id, who, purpose);
    script.end_as(id, outcome, effect)
}

pub(super) fn retry(script: &mut Script, id: &str, who: &str, purpose: Purpose, of: &str) -> u64 {
    let mut started = script.started(id, who, purpose);
    started.retry_of = Some(call(of));
    script.ok(Event::CallStarted(started))
}

pub(super) fn timed_out(script: &mut Script, id: &str, who: &str, purpose: Purpose) -> u64 {
    failed(
        script,
        id,
        who,
        purpose,
        GroupCallOutcome::Timeout,
        GroupResponseEffect::Missed,
    )
}

pub(super) fn credential_rejected(script: &mut Script, id: &str, who: &str, purpose: Purpose) {
    script.start(id, who, purpose);
    let settled = CallSettled {
        provider_failure: Some(ProviderFailureCategory::AuthenticationError),
        response_effect: Some(GroupResponseEffect::NotCounted),
        ..script.ended(id, GroupCallOutcome::ProviderError)
    };
    script.ok(Event::CallSettled(settled));
}

pub(super) fn to_proposing(names: &[&str], max_plan_revisions: u32) -> Script {
    let mut script = room(names, max_plan_revisions);
    enter(&mut script, GroupPhase::Proposing, Reason::UserAdvanced);
    script
}

pub(super) fn propose(script: &mut Script, who: &str) -> u64 {
    script.call(&format!("p-{who}"), who, Purpose::Proposal {}, proposal())
}

pub(super) fn to_reviewing(names: &[&str], max_plan_revisions: u32) -> Script {
    let mut script = to_proposing(names, max_plan_revisions);
    for who in names {
        propose(&mut script, who);
    }
    enter(&mut script, GroupPhase::Reviewing, Reason::Completed);
    script
}

pub(super) fn write_review(script: &mut Script, who: &str) -> u64 {
    let id = format!("r-{who}");
    script.call(&id, who, Purpose::Review {}, review(&["p-m1"]))
}

pub(super) fn to_discussing(names: &[&str], max_plan_revisions: u32) -> Script {
    let mut script = to_reviewing(names, max_plan_revisions);
    for who in names {
        write_review(&mut script, who);
    }
    enter(&mut script, GroupPhase::Discussing, Reason::Completed);
    script
}

pub(super) fn to_listing(names: &[&str], max_plan_revisions: u32) -> Script {
    let mut script = to_discussing(names, max_plan_revisions);
    enter(&mut script, GroupPhase::ListingDecisions, Reason::Completed);
    script
}

pub(super) fn list(script: &mut Script, id: &str, drafts: Vec<DecisionDraft>) -> u64 {
    let author = script.room().author.clone();
    script.call(
        id,
        author.as_str(),
        Purpose::ListDecisions {},
        decision_list(drafts),
    )
}

pub(super) fn confirm(script: &mut Script, decisions: &[(&str, u32)]) -> u64 {
    script.ok(Event::DecisionsConfirmed(DecisionsConfirmed {
        decisions: decisions
            .iter()
            .map(|(id, revision)| revision_ref(id, *revision))
            .collect(),
    }))
}

pub(super) fn edit(script: &mut Script, id: &str, revision: u32) -> u64 {
    script.ok(Event::DecisionEdited(DecisionEdited {
        draft: draft(id, revision, &["a", "b"]),
    }))
}

pub(super) fn remove_decision(script: &mut Script, id: &str) -> u64 {
    script.ok(Event::DecisionRemoved(DecisionRemoved {
        decision_id: decision_id(id),
    }))
}

pub(super) fn resolve(script: &mut Script, id: &str, revision: u32) -> u64 {
    script.ok(Event::DecisionResolved(UserResolution {
        source: Default::default(),
        decision_id: decision_id(id),
        option_revision: revision,
        chosen: option_id("a"),
        overrode_tally: false,
        adopted_without_user: false,
        adjudicator: None,
        rationale: None,
    }))
}

pub(super) fn refs(decisions: &[(&str, u32)]) -> Vec<DecisionRevisionRef> {
    decisions
        .iter()
        .map(|(id, revision)| revision_ref(id, *revision))
        .collect()
}

/// `Voting` with a confirmed `d1` and no round yet.
pub(super) fn to_voting_unopened(names: &[&str], max_plan_revisions: u32) -> Script {
    let mut script = to_listing(names, max_plan_revisions);
    list(&mut script, "list", vec![draft("d1", 1, &["a", "b"])]);
    confirm(&mut script, &[("d1", 1)]);
    enter(&mut script, GroupPhase::Voting, Reason::Completed);
    script
}

pub(super) fn to_voting(names: &[&str], max_plan_revisions: u32) -> Script {
    let mut script = to_voting_unopened(names, max_plan_revisions);
    script.ok(script.voting_open(1, names, &[("d1", 1)]));
    script
}

/// One member's accepted ballot on `d1`.
pub(super) fn vote(script: &mut Script, who: &str, ballot_revision: u32) -> u64 {
    let (id, reference) = (
        format!("b-{who}-{ballot_revision}"),
        format!("ref-{who}-{ballot_revision}"),
    );
    script.call(
        &id,
        who,
        Purpose::Ballot { ballot_revision },
        sealed(vec![receipt(&reference, "d1", who, 1, ballot_revision)]),
    )
}

/// Reveals `d1` with these members' ballots, the ones in `abstained` as abstentions.
pub(super) fn reveal_d1(
    script: &mut Script,
    ballot_revision: u32,
    roster: &[&str],
    voters: &[&str],
    abstained: &[&str],
) -> u64 {
    let ballots = voters
        .iter()
        .map(|who| {
            let ranking: &[&str] = if abstained.contains(who) {
                &[]
            } else {
                &["a", "b"]
            };
            let reference = format!("ref-{who}-{ballot_revision}");
            revealed(&reference, "d1", who, (1, ballot_revision), ranking)
        })
        .collect();
    script.ok(reveal(
        ballot_revision,
        roster,
        vec![decision_reveal("d1", 1, &["a", "b"], ballots, roster.len())],
    ))
}

pub(super) fn to_resolving(names: &[&str], max_plan_revisions: u32) -> Script {
    let mut script = to_voting(names, max_plan_revisions);
    for who in names {
        vote(&mut script, who, 1);
    }
    reveal_d1(&mut script, 1, names, names, &[]);
    enter(&mut script, GroupPhase::UserResolving, Reason::Completed);
    script
}

pub(super) fn to_drafting(names: &[&str], max_plan_revisions: u32) -> Script {
    let mut script = to_resolving(names, max_plan_revisions);
    resolve(&mut script, "d1", 1);
    enter(&mut script, GroupPhase::Drafting, Reason::Completed);
    script
}

pub(super) fn draft_plan(script: &mut Script, version: u32, fill: char) -> u64 {
    let author = script.room().author.clone();
    script.call(
        &format!("draft-{version}"),
        author.as_str(),
        Purpose::Draft {
            plan_version: version,
        },
        plan_submission(version, fill),
    )
}

/// `Auditing` of plan v1 with digest `a`, written by the first member.
pub(super) fn to_auditing(names: &[&str], max_plan_revisions: u32) -> Script {
    let mut script = to_drafting(names, max_plan_revisions);
    draft_plan(&mut script, 1, 'a');
    enter(&mut script, GroupPhase::Auditing, Reason::Completed);
    script
}

pub(super) fn audit(script: &mut Script, who: &str, version: u32, fill: char, faithful: bool) {
    let report = PlanAuditReport {
        plan_version: version,
        plan_sha256: digest(fill),
        faithful,
        issues: if faithful {
            Vec::new()
        } else {
            vec![PlanAuditIssue {
                decision_id: None,
                problem: SECRET.into(),
            }]
        },
    };
    script.call(
        &format!("audit-{who}-{version}"),
        who,
        Purpose::Audit {
            plan_version: version,
        },
        AcceptedSubmission::PlanAudited(report),
    );
}

pub(super) fn to_final(names: &[&str]) -> Script {
    let mut script = to_auditing(names, 2);
    for who in &names[1..] {
        audit(&mut script, who, 1, 'a', true);
    }
    enter(&mut script, GroupPhase::AwaitingFinal, Reason::Completed);
    script
}

/// Switches model auto arbitration on, as the owner's command would.
pub(super) fn auto_arbitration(script: &mut Script) {
    script.ok(Event::AutoArbitrationChanged(AutoArbitrationChanged {
        enabled: true,
    }));
}

pub(super) fn chair_accepts_one_report(script: &mut Script) {
    script.start("chair-check", "m1", Purpose::Converge { after_messages: 1 });
    script.submit(
        "chair-check",
        AcceptedSubmission::ConvergenceJudged(AcceptedConvergence {
            close: true,
            reason: "The submitted evidence covers this phase.".into(),
        }),
    );
}
