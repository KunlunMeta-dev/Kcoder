//! Pure structural rules. Each case starts from a valid value and breaks one thing.
use super::fixtures::*;
use crate::group_chat::*;
use serde_json::json;

fn rejects<T>(
    mut value: T,
    breaks: impl FnOnce(&mut T),
    check: impl Fn(&T) -> Result<(), &'static str>,
) {
    check(&value).expect("fixture starts valid");
    breaks(&mut value);
    assert!(check(&value).is_err());
}

fn room_rejects(breaks: impl FnOnce(&mut GroupRoomConfiguration)) {
    rejects(room(), breaks, GroupRoomConfiguration::validate_shape);
}

fn settled_rejects(index: usize, breaks: impl FnOnce(&mut CallSettled)) {
    let (purpose, submission) = all_submissions().remove(index);
    rejects(
        settled(purpose, submission),
        breaks,
        CallSettled::validate_shape,
    );
}

#[test]
fn identifiers_must_be_explicit_bounded_atoms() {
    assert!(GroupMemberId::new("成员 1").is_valid());
    assert!(!GroupMemberId::new("").is_valid());
    assert!(!GroupMemberId::new("  ").is_valid());
    assert!(!GroupMemberId::new(" padded").is_valid());
    assert!(!GroupMemberId::new("line\nbreak").is_valid());
    assert!(!GroupMemberId::new("x".repeat(257)).is_valid());
    room_rejects(|room| room.room_id = GroupRoomId::new(""));
    room_rejects(|room| room.author = GroupMemberId::new("nobody"));
    room_rejects(|room| room.language = String::new());
}

#[test]
fn model_selection_is_explicit_and_never_a_default_or_credential() {
    room_rejects(|room| room.members[0].model_selection.provider = String::new());
    room_rejects(|room| room.members[0].model_selection.model = "   ".into());

    let mut value = event_json(GroupEvent::RoomCreated(room()));
    value["payload"]["members"][0]
        .as_object_mut()
        .unwrap()
        .remove("modelSelection");
    assert!(GroupEventEnvelope::from_value(value).is_err());

    for missing in ["provider", "model"] {
        let mut selection = json!({"provider": "a", "model": "m"});
        selection.as_object_mut().unwrap().remove(missing);
        assert!(serde_json::from_value::<GroupModelSelection>(selection).is_err());
    }
    let with_secret = json!({"provider": "a", "model": "m", "apiKey": "sk-secret"});
    assert!(serde_json::from_value::<GroupModelSelection>(with_secret).is_err());
}

#[test]
fn critical_fields_have_no_silent_defaults() {
    for field in [
        "roomId",
        "charter",
        "charterRevision",
        "members",
        "author",
        "baseline",
        "budget",
        "policy",
        "webEnabled",
        "language",
    ] {
        let mut value = event_json(GroupEvent::RoomCreated(room()));
        value["payload"].as_object_mut().unwrap().remove(field);
        assert!(GroupEventEnvelope::from_value(value).is_err(), "{field}");
    }
    for field in ["workMode", "alias", "memberId"] {
        let mut value = serde_json::to_value(profile("m1", "A")).unwrap();
        value.as_object_mut().unwrap().remove(field);
        assert!(
            serde_json::from_value::<GroupMemberProfile>(value).is_err(),
            "{field}"
        );
    }
    for field in ["callId", "memberId", "purpose", "outcome", "usage"] {
        let mut value = settled_json(MESSAGE_SUBMISSION);
        value["payload"].as_object_mut().unwrap().remove(field);
        assert!(GroupEventEnvelope::from_value(value).is_err(), "{field}");
    }
    let mut no_reason = serde_json::to_value(sealed_record()).unwrap();
    no_reason["ballot"]
        .as_object_mut()
        .unwrap()
        .remove("reason");
    assert!(serde_json::from_value::<PrivateBallotRecord>(no_reason).is_err());
}

#[test]
fn room_structure_is_checked_without_consulting_other_events() {
    room_rejects(|room| room.charter_revision = 0);
    // A topic may be missing only from a blank charter, and a goal is optional but
    // never whitespace.
    room_rejects(|room| room.charter.topic = " ".into());
    room_rejects(|room| room.charter.goal = " ".into());
    room_rejects(|room| room.charter.attachments[0].content_sha256 = "short".into());
    room_rejects(|room| room.members.truncate(1));
    room_rejects(|room| {
        let extra: Vec<_> = (3..=6)
            .map(|id| profile(&format!("m{id}"), &format!("Member {id}")))
            .collect();
        room.members.extend(extra);
    });
    room_rejects(|room| room.members[1].member_id = member("m1"));
    room_rejects(|room| room.members[1].alias = room.members[0].alias.clone());
    room_rejects(|room| room.members[1].display_name = room.members[0].display_name.clone());
    room_rejects(|room| room.budget.total_tokens = Some(0));
    room_rejects(|room| room.budget.discussion_messages = Some(0));
    room_rejects(|room| room.budget.closing_reserve_percent = 101);
    room_rejects(|room| room.policy.bid_window_ms = 0);
    room_rejects(|room| room.policy.summary_trigger_percent = 0);
    room_rejects(|room| {
        room.baseline = WorkspaceBaseline::Git {
            head: None,
            branch: None,
            dirty_file_count: 3,
            dirty_diff_sha256: None,
        };
    });
    assert!(WorkspaceBaseline::NoRepository {}.validate_shape().is_ok());
}

#[test]
fn expert_references_reuse_the_existing_contract_and_are_only_data() {
    room_rejects(|room| {
        let expert = room.members[1].expert.as_mut().unwrap();
        expert.definition.definition_sha256 = "not-a-digest".into();
    });
    room_rejects(|room| {
        let expert = room.members[1].expert.as_mut().unwrap();
        expert.effective_definition_sha256 = "A".repeat(64);
    });
    let mut value = event_json(GroupEvent::RoomCreated(room()));
    value["payload"]["members"][1]["expert"]["authorized"] = json!(true);
    assert!(GroupEventEnvelope::from_value(value).is_err());
}

#[test]
fn snapshots_carry_positive_revisions_generations_and_watermarks() {
    let valid = snapshot(GroupPhase::Proposing);
    for broken in [
        GroupPhaseSnapshot {
            charter_revision: 0,
            ..valid
        },
        GroupPhaseSnapshot {
            phase_generation: 0,
            ..valid
        },
        GroupPhaseSnapshot {
            input_event_watermark: 0,
            ..valid
        },
    ] {
        assert!(broken.validate_shape().is_err());
    }
    let unchanged = PhaseChanged {
        from: GroupPhase::Reviewing,
        snapshot: snapshot(GroupPhase::Reviewing),
        reason: PhaseChangeReason::Completed,
    };
    assert!(unchanged.validate_shape().is_err());
}

#[test]
fn envelope_construction_applies_the_decoding_rules() {
    let event = || {
        GroupEvent::Paused(Paused {
            reason: PauseReason::User,
        })
    };
    assert!(GroupEventEnvelope::new(0, 1, event()).is_err());
    assert!(GroupEventEnvelope::new(1, 0, event()).is_ok());
    let invalid = GroupEvent::BidsCleared(BidsCleared {
        bid_generation: 0,
        reason: BidsClearReason::UserMessage,
    });
    assert!(GroupEventEnvelope::new(1, 1, invalid).is_err());
}

#[test]
fn bids_require_valid_importance_and_a_generation() {
    let bid = FloorBid {
        member_id: member("m1"),
        bid_sequence: 3,
        round_sequence: 2,
        bid_generation: 1,
        tag: BidTag::Add,
        importance: 1,
    };
    bid.validate_shape().unwrap();
    for importance in [0, 6, u8::MAX] {
        assert!(
            FloorBid {
                importance,
                ..bid.clone()
            }
            .validate_shape()
            .is_err()
        );
    }
    assert!(
        FloorBid {
            importance: 5,
            ..bid.clone()
        }
        .validate_shape()
        .is_ok()
    );
    assert!(
        FloorBid {
            bid_generation: 0,
            ..bid
        }
        .validate_shape()
        .is_err()
    );

    let stale_shape = GroupCallPurpose::FloorBid {
        round_sequence: 1,
        bid_generation: 0,
    };
    assert!(stale_shape.validate_shape().is_err());
}

#[test]
fn ballots_need_unique_rankings_and_reasons_unless_abstaining() {
    let ranked = |ranking: &[&str], reason: &str| {
        let ranking = ranking.iter().copied().map(DecisionOptionId::new).collect();
        private_ballot("m1", BallotChoice::Ranked { ranking }, reason)
    };
    assert!(ranked(&["o1", "o2"], "因为").validate_shape().is_ok());
    assert!(ranked(&["o1", "o1"], "因为").validate_shape().is_err());
    assert!(ranked(&[], "因为").validate_shape().is_err());
    assert!(ranked(&["o1", ""], "因为").validate_shape().is_err());
    assert!(ranked(&["o1", "o2"], "  ").validate_shape().is_err());
    assert!(
        private_ballot("m1", BallotChoice::Abstain {}, "")
            .validate_shape()
            .is_ok()
    );

    let abstain_with_ranking = json!({"kind": "abstain", "ranking": ["o1"]});
    assert!(serde_json::from_value::<BallotChoice>(abstain_with_ranking).is_err());
}

#[test]
fn reveal_must_agree_with_its_roster_tally_and_ballots() {
    let rejected = |breaks: fn(&mut BallotsRevealed)| {
        rejects(reveal(), breaks, BallotsRevealed::validate_shape);
    };
    rejected(|reveal| reveal.eligible_members.clear());
    rejected(|reveal| reveal.eligible_members[2] = member("m1"));
    rejected(|reveal| reveal.eligible_members.truncate(1));
    rejected(|reveal| reveal.decisions[0].tally.no_response = 0);
    rejected(|reveal| reveal.decisions[0].tally.abstained = 0);
    rejected(|reveal| reveal.decisions[0].ballots[0].ballot.ballot_revision = 2);
    rejected(|reveal| reveal.decisions[0].ballots[0].ballot.option_revision = 9);
    rejected(|reveal| reveal.decisions[0].ballots[1].ballot.member_id = member("m1"));
    rejected(|reveal| {
        reveal.decisions[0].ballots[0].ballot.choice = BallotChoice::Ranked {
            ranking: vec![DecisionOptionId::new("elsewhere")],
        };
    });
}

#[test]
fn tallies_only_suggest_a_single_leader_with_enough_ballots() {
    let scored = |scores: &[(&str, u32)], valid_ballots, suggested: Option<&str>| Tally {
        method: if scores.len() == 2 {
            TallyMethod::SimpleMajority
        } else {
            TallyMethod::Borda
        },
        scores: scores
            .iter()
            .map(|(id, score)| OptionScore {
                option_id: DecisionOptionId::new(*id),
                score: *score,
            })
            .collect(),
        valid_ballots,
        abstained: 0,
        no_response: 0,
        distinct_models: 1,
        suggested: suggested.map(DecisionOptionId::new),
    };
    assert!(
        scored(&[("a", 2), ("b", 1)], 3, Some("a"))
            .validate_shape()
            .is_ok()
    );
    assert!(
        scored(&[("a", 2), ("b", 1)], 3, Some("b"))
            .validate_shape()
            .is_err()
    );
    assert!(
        scored(&[("a", 2), ("b", 2)], 4, Some("a"))
            .validate_shape()
            .is_err()
    );
    assert!(
        scored(&[("a", 2), ("b", 2)], 4, None)
            .validate_shape()
            .is_ok()
    );
    assert!(
        scored(&[("a", 1), ("b", 0)], 1, Some("a"))
            .validate_shape()
            .is_err()
    );
    assert!(
        scored(&[("a", 1), ("a", 0)], 2, None)
            .validate_shape()
            .is_err()
    );
    assert!(
        scored(&[("a", 4), ("b", 3), ("c", 2)], 3, Some("a"))
            .validate_shape()
            .is_ok()
    );
    let wrong_method = Tally {
        method: TallyMethod::Borda,
        ..scored(&[("a", 2), ("b", 1)], 3, None)
    };
    assert!(wrong_method.validate_shape().is_err());
}

#[test]
fn decisions_need_distinct_options_and_consistent_results() {
    let draft_rejects = |breaks: fn(&mut DecisionDraft)| {
        rejects(draft(), breaks, DecisionDraft::validate_shape);
    };
    draft_rejects(|draft| draft.option_revision = 0);
    draft_rejects(|draft| draft.question = " ".into());
    draft_rejects(|draft| draft.options.truncate(1));
    draft_rejects(|draft| draft.options[1].option_id = DecisionOptionId::new("o1"));
    draft_rejects(|draft| draft.options[0].label = String::new());

    let resolution = |chosen: &str, option_revision| UserResolution {
        source: Default::default(),
        decision_id: DecisionId::new("d1"),
        option_revision,
        chosen: DecisionOptionId::new(chosen),
        overrode_tally: false,
        adopted_without_user: false,
        adjudicator: None,
        rationale: None,
    };
    let decision = |state, resolution| Decision {
        draft: draft(),
        state,
        tally: None,
        resolution,
    };
    assert!(
        decision(DecisionState::Resolved, Some(resolution("o1", 2)))
            .validate_shape()
            .is_ok()
    );
    assert!(
        decision(DecisionState::Resolved, None)
            .validate_shape()
            .is_err()
    );
    assert!(
        decision(DecisionState::Tallied, None)
            .validate_shape()
            .is_err()
    );
    assert!(
        decision(DecisionState::Voting, Some(resolution("o1", 2)))
            .validate_shape()
            .is_err()
    );
    assert!(
        decision(DecisionState::Resolved, Some(resolution("gone", 2)))
            .validate_shape()
            .is_err()
    );
    assert!(
        decision(DecisionState::Resolved, Some(resolution("o1", 1)))
            .validate_shape()
            .is_err()
    );
}

#[test]
fn settlement_outcome_and_submission_must_agree() {
    const FLOOR: usize = 0;
    settled_rejects(FLOOR, |settled| settled.submission = None);
    settled_rejects(FLOOR, |settled| settled.outcome = GroupCallOutcome::Timeout);
    settled_rejects(FLOOR, |settled| {
        settled.outcome = GroupCallOutcome::Cancelled
    });
    settled_rejects(FLOOR, |settled| {
        settled.cancel_reason = Some(GroupCallCancelReason::RoomPaused);
    });
    settled_rejects(FLOOR, |settled| {
        settled.provider_failure = Some(crate::ProviderFailureCategory::RateLimit);
    });
    settled_rejects(FLOOR, |settled| settled.call_id = GroupCallId::new(""));
    settled_rejects(FLOOR, |settled| {
        settled.evidence_checks = vec![verified_check()];
    });
    settled_rejects(MESSAGE_SUBMISSION, |settled| {
        settled.evidence_checks.pop().map(drop).unwrap()
    });

    assert!(
        CallSettled {
            cancel_reason: None,
            ..failed(GroupCallOutcome::Cancelled)
        }
        .validate_shape()
        .is_err()
    );
    assert!(failed(GroupCallOutcome::Cancelled).validate_shape().is_ok());
    assert!(
        CallSettled {
            evidence_checks: vec![unverifiable_check()],
            ..failed(GroupCallOutcome::Timeout)
        }
        .validate_shape()
        .is_err()
    );
}

#[test]
fn a_response_effect_must_fit_its_outcome() {
    use GroupCallOutcome as Outcome;
    use GroupResponseEffect as Effect;
    let accepts = |base: &CallSettled, effect| {
        CallSettled {
            response_effect: effect,
            ..base.clone()
        }
        .validate_shape()
        .is_ok()
    };
    let check = |base: CallSettled, [responded, missed, not_counted]: [bool; 3]| {
        assert_eq!(accepts(&base, Some(Effect::Responded)), responded);
        assert_eq!(accepts(&base, Some(Effect::Missed)), missed);
        assert_eq!(accepts(&base, Some(Effect::NotCounted)), not_counted);
        assert!(accepts(&base, None), "not recorded is a readable old row");
    };
    let (purpose, submission) = all_submissions().remove(MESSAGE_SUBMISSION);
    check(settled(purpose, submission), [true, false, false]);
    check(failed(Outcome::Timeout), [false, true, false]);
    check(failed(Outcome::RateLimited), [false, false, true]);
    check(failed(Outcome::Cancelled), [false, false, true]);
    check(failed(Outcome::NoSubmission), [false, true, true]);
    check(failed(Outcome::ProviderError), [false, true, true]);

    use crate::ProviderFailureCategory as Category;
    let provider = |category| CallSettled {
        provider_failure: Some(category),
        ..failed(Outcome::ProviderError)
    };
    check(
        provider(Category::AuthenticationError),
        [false, false, true],
    );
    check(provider(Category::Forbidden), [false, false, true]);
    check(provider(Category::NetworkError), [false, true, true]);
    check(provider(Category::ProviderError), [false, true, true]);
}

#[test]
fn a_submission_must_fit_the_call_that_produced_it() {
    let submissions = all_submissions();
    for (index, (purpose, _)) in submissions.iter().enumerate() {
        for (other_index, (other_purpose, submission)) in submissions.iter().enumerate() {
            let same_family = other_purpose == purpose
                || matches!(submission, AcceptedSubmission::TurnPassed(_))
                    && matches!(purpose, GroupCallPurpose::Speak { .. });
            let result = settled(purpose.clone(), submission.clone()).validate_shape();
            assert_eq!(result.is_ok(), same_family, "{index} with {other_index}");
        }
    }
    let wrong_version = settled(
        GroupCallPurpose::Draft { plan_version: 9 },
        submissions[7].1.clone(),
    );
    assert!(wrong_version.validate_shape().is_err());
    let wrong_ballot = settled(
        GroupCallPurpose::Ballot { ballot_revision: 9 },
        submissions[BALLOT_SUBMISSION].1.clone(),
    );
    assert!(wrong_ballot.validate_shape().is_err());
    settled_rejects(BALLOT_SUBMISSION, |settled| {
        settled.member_id = member("m2")
    });
}

#[test]
fn accepted_content_is_checked_for_its_own_structure() {
    let submission_rejects = |index: usize, breaks: fn(&mut AcceptedSubmission)| {
        rejects(
            all_submissions().remove(index).1,
            breaks,
            AcceptedSubmission::validate_shape,
        );
    };
    use AcceptedSubmission as Accepted;
    submission_rejects(MESSAGE_SUBMISSION, |submission| {
        let Accepted::MemberMessage(message) = submission else {
            unreachable!()
        };
        message.content = " ".into();
    });
    submission_rejects(MESSAGE_SUBMISSION, |submission| {
        let Accepted::MemberMessage(message) = submission else {
            unreachable!()
        };
        message.evidence = vec![reference(); GROUP_MAX_EVIDENCE_PER_MESSAGE + 1];
    });
    submission_rejects(MESSAGE_SUBMISSION, |submission| {
        let Accepted::MemberMessage(message) = submission else {
            unreachable!()
        };
        message.evidence[0].end_line = 1;
    });
    submission_rejects(MESSAGE_SUBMISSION, |submission| {
        let Accepted::MemberMessage(message) = submission else {
            unreachable!()
        };
        message.stance_change.as_mut().unwrap().evidence = String::new();
    });
    submission_rejects(BALLOT_SUBMISSION, |submission| {
        let Accepted::BallotsSealed(sealed) = submission else {
            unreachable!()
        };
        sealed.receipts.clear();
    });
    submission_rejects(BALLOT_SUBMISSION, |submission| {
        let Accepted::BallotsSealed(sealed) = submission else {
            unreachable!()
        };
        sealed.receipts.push(sealed.receipts[0].clone());
    });
    submission_rejects(8, |submission| {
        let Accepted::PlanAudited(report) = submission else {
            unreachable!()
        };
        report.faithful = true;
    });
    submission_rejects(8, |submission| {
        let Accepted::PlanAudited(report) = submission else {
            unreachable!()
        };
        report.issues.clear();
    });
    submission_rejects(9, |submission| {
        let Accepted::SummaryCreated(summary) = submission else {
            unreachable!()
        };
        summary.covers_through_sequence = 1;
    });
}

#[test]
fn voting_records_its_phase_roster_and_option_revisions() {
    let opened = || VotingOpened {
        snapshot: snapshot(GroupPhase::Voting),
        ballot_revision: 1,
        eligible_members: vec![member("m1"), member("m2")],
        decisions: vec![DecisionRevisionRef {
            decision_id: DecisionId::new("d1"),
            option_revision: 2,
        }],
    };
    let rejected = |breaks: fn(&mut VotingOpened)| {
        rejects(opened(), breaks, VotingOpened::validate_shape);
    };
    rejected(|opened| opened.snapshot.phase = GroupPhase::Discussing);
    rejected(|opened| opened.ballot_revision = 0);
    rejected(|opened| opened.eligible_members.clear());
    rejected(|opened| opened.eligible_members[1] = member("m1"));
    rejected(|opened| opened.decisions.clear());
    rejected(|opened| opened.decisions[0].option_revision = 0);
}

#[test]
fn legal_looking_events_are_not_judged_against_room_history() {
    // These are State and Engine questions: Types has no notion of the current room.
    let unknown_member = GroupEvent::MemberRemoved(MemberRemoved {
        member_id: member("never-joined"),
    });
    assert!(GroupEventEnvelope::new(1, 1, unknown_member).is_ok());
    let out_of_order = GroupEvent::PlanFinalized(PlanFinalized {
        version: 99,
        sha256: digest('a'),
        edited_by_user_after_audit: false,
        baseline_changed: false,
    });
    assert!(GroupEventEnvelope::new(1, 1, out_of_order).is_ok());
}

#[test]
fn the_recorder_is_never_the_author_and_a_room_has_at_most_one() {
    let mut recorded = room();
    recorded.members.push(profile("m3", "Member C"));
    recorded.members.push(profile("rec", "Recorder"));
    recorded.members[3].role = Some(GroupRole::Recorder);
    recorded.validate_shape().unwrap();
    rejects(
        recorded.clone(),
        |room| room.author = member("rec"),
        GroupRoomConfiguration::validate_shape,
    );
    rejects(
        recorded,
        |room| room.members[2].role = Some(GroupRole::Recorder),
        GroupRoomConfiguration::validate_shape,
    );
}

#[test]
fn a_resolution_source_fixes_what_the_resolution_may_carry() {
    let user = UserResolution {
        decision_id: DecisionId::new("d1"),
        option_revision: 2,
        chosen: DecisionOptionId::new("o1"),
        overrode_tally: true,
        adopted_without_user: false,
        adjudicator: None,
        rationale: Some("用户理由".into()),
        source: ResolutionSource::User,
    };
    user.validate_shape().unwrap();
    // A user row keeps its older bytes: no source field at all.
    assert!(serde_json::to_value(&user).unwrap().get("source").is_none());
    let tally = UserResolution {
        overrode_tally: false,
        adopted_without_user: false,
        adjudicator: None,
        rationale: None,
        source: ResolutionSource::Tally,
        ..user.clone()
    };
    tally.validate_shape().unwrap();
    assert_eq!(
        serde_json::to_value(&tally).unwrap()["source"],
        json!("tally")
    );
    rejects(
        tally.clone(),
        |row| row.rationale = Some("r".into()),
        UserResolution::validate_shape,
    );
    rejects(
        tally,
        |row| row.overrode_tally = true,
        UserResolution::validate_shape,
    );
    let arbiter = UserResolution {
        overrode_tally: false,
        adopted_without_user: false,
        adjudicator: None,
        rationale: Some("平票裁决".into()),
        source: ResolutionSource::Arbiter,
        ..user
    };
    arbiter.validate_shape().unwrap();
    rejects(
        arbiter.clone(),
        |row| row.rationale = Some(" ".into()),
        UserResolution::validate_shape,
    );
    rejects(
        arbiter,
        |row| row.rationale = None,
        UserResolution::validate_shape,
    );
}

#[test]
fn group_chat_blank_charter_is_allowed_only_before_the_room_starts() {
    let mut blank = room();
    blank.charter = Charter {
        topic: String::new(),
        goal: String::new(),
        background: String::new(),
        attachments: Vec::new(),
        corrections: Vec::new(),
        source: None,
    };
    assert!(blank.charter.is_blank() && !blank.charter.has_topic());
    blank.validate_shape().unwrap();

    let mut topic_only = room();
    topic_only.charter.goal = String::new();
    topic_only.validate_shape().unwrap();

    let revision = CharterRevised {
        revision: 2,
        charter: blank.charter.clone(),
    };
    assert!(
        revision.validate_shape().is_err(),
        "a revision sets a topic"
    );
}

#[test]
fn a_factual_conclusion_can_stand_alone_and_execution_steps_require_verification() {
    use AcceptedSubmission as Accepted;
    let plan = || match all_submissions().remove(7).1 {
        Accepted::PlanSubmitted(plan) => plan,
        _ => unreachable!("the eighth fixture is the plan"),
    };
    assert!(Accepted::PlanSubmitted(plan()).validate_shape().is_ok());
    // A plan recorded before conclusions existed keeps its bytes and stays valid.
    let mut older = plan();
    older.conclusion.clear();
    older.actions.clear();
    let encoded = serde_json::to_value(Accepted::PlanSubmitted(older.clone())).unwrap();
    assert!(encoded.get("conclusion").is_none() && encoded.get("actions").is_none());
    assert!(Accepted::PlanSubmitted(older).validate_shape().is_ok());
    let mut factual = plan();
    factual.actions.clear();
    assert!(Accepted::PlanSubmitted(factual).validate_shape().is_ok());
    for breaks in [
        (|plan: &mut AcceptedPlan| plan.conclusion.clear()) as fn(&mut AcceptedPlan),
        |plan| plan.conclusion = " ".into(),
        |plan| plan.actions[0].verification = " ".into(),
        |plan| plan.actions[0].step.clear(),
        |plan| {
            let action = plan.actions[0].clone();
            plan.actions = vec![action; GROUP_MAX_PLAN_ACTIONS + 1];
        },
    ] {
        let mut broken = plan();
        breaks(&mut broken);
        assert!(Accepted::PlanSubmitted(broken).validate_shape().is_err());
    }
}

#[test]
fn a_source_conversation_is_bounded_context_that_leaves_a_charter_blank() {
    use crate::group_chat::{GROUP_SOURCE_MAX_CHARS, SourceConversation};
    let source = SourceConversation {
        thread_id: "thread-1".into(),
        title: "存储讨论".into(),
        messages: 4,
        truncated: false,
        sha256: digest('c'),
        transcript: "User: 选哪种存储？\nAssistant: 先比较两种方案。".into(),
    };
    let mut blank = Charter {
        topic: String::new(),
        goal: String::new(),
        background: String::new(),
        attachments: Vec::new(),
        corrections: Vec::new(),
        source: Some(Box::new(source.clone())),
    };
    assert!(blank.is_blank());
    blank.validate_shape().unwrap();
    // Older charters have no source and keep their bytes.
    let older = charter();
    let encoded = serde_json::to_value(&older).unwrap();
    assert!(encoded.get("source").is_none());
    assert_eq!(serde_json::from_value::<Charter>(encoded).unwrap(), older);
    for breaks in [
        (|source: &mut SourceConversation| source.sha256 = "x".into())
            as fn(&mut SourceConversation),
        |source| source.transcript = " ".into(),
        |source| source.thread_id.clear(),
        |source| source.messages = 0,
        |source| source.transcript = "a".repeat(GROUP_SOURCE_MAX_CHARS + 1),
    ] {
        let mut broken = source.clone();
        breaks(&mut broken);
        blank.source = Some(Box::new(broken));
        assert!(blank.validate_shape().is_err());
    }
}
