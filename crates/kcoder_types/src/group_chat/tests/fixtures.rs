//! One representative value per event and submission, with recognizable private text.
use crate::StudioWorkMode;
use crate::agent_definition::AgentDefinitionRef;
use crate::group_chat::*;
use serde_json::{Value, json};

pub(super) const SECRET_CHOICE: &str = "secret-option-机密";
pub(super) const SECRET_REASON: &str = "secret-ballot-reason-投票理由";
pub(super) const MESSAGE_TEXT: &str = "讨论内容 🚀 member-private-text";
pub(super) const CHARTER_TEXT: &str = "章程内容 🧭 charter-private-text";

pub(super) fn digest(fill: char) -> String {
    fill.to_string().repeat(64)
}

pub(super) fn member(id: &str) -> GroupMemberId {
    GroupMemberId::new(id)
}

pub(super) fn charter() -> Charter {
    Charter {
        corrections: Vec::new(),
        source: None,
        topic: CHARTER_TEXT.into(),
        goal: "确定存储方案".into(),
        background: String::new(),
        attachments: vec![CharterAttachmentRef {
            path: "docs/架构.md".into(),
            content_sha256: digest('a'),
        }],
    }
}

pub(super) fn profile(id: &str, alias: &str) -> GroupMemberProfile {
    GroupMemberProfile {
        member_id: member(id),
        display_name: format!("成员 {id}"),
        system_prompt: None,
        alias: alias.into(),
        work_mode: StudioWorkMode::Kcoder,
        expert: None,
        model_selection: GroupModelSelection {
            provider: "provider-a".into(),
            model: "model-1".into(),
        },
        role: None,
    }
}

pub(super) fn expert_profile() -> GroupMemberProfile {
    let owner = serde_json::from_value(json!({
        "accountId": "account",
        "targetId": "target",
        "workspaceId": "workspace"
    }))
    .unwrap();
    GroupMemberProfile {
        expert: Some(PinnedExpertRef {
            definition: AgentDefinitionRef {
                id: "personal.review".into(),
                version: "1".into(),
                definition_sha256: digest('b'),
            },
            owner,
            effective_definition_sha256: digest('c'),
            personalization_revision: Some(3),
        }),
        role: Some(GroupRole::DevilsAdvocate),
        ..profile("m2", "Member B")
    }
}

pub(super) fn budget() -> GroupBudget {
    GroupBudget {
        discussion_messages: Some(15),
        total_tokens: Some(2_000_000),
        closing_reserve_percent: 20,
    }
}

pub(super) fn policy() -> GroupRoomPolicy {
    GroupRoomPolicy {
        auto_adopt_decisions: false,
        decision_policy_version: 2,
        automatic_workflow: false,
        legacy_display_summaries: None,
        max_plan_revisions: 2,
        bid_window_ms: 20_000,
        speak_timeout_ms: 120_000,
        proposal_timeout_ms: 300_000,
        review_timeout_ms: 180_000,
        ballot_timeout_ms: 120_000,
        draft_timeout_ms: 300_000,
        audit_timeout_ms: 120_000,
        quiet_countdown_ms: 10_000,
        user_merge_window_ms: 2_000,
        max_speech_chars: 800,
        max_proposal_chars: 12_000,
        max_charter_chars: 40_000,
        max_workers_per_provider: 2,
        offline_after_missed: 3,
        summary_trigger_percent: 60,
    }
}

pub(super) fn clean_baseline() -> WorkspaceBaseline {
    WorkspaceBaseline::Git {
        head: Some("abc123".into()),
        branch: Some("group-chat".into()),
        dirty_file_count: 0,
        dirty_diff_sha256: None,
    }
}

pub(super) fn dirty_baseline() -> WorkspaceBaseline {
    WorkspaceBaseline::Git {
        head: Some("abc123".into()),
        branch: None,
        dirty_file_count: 2,
        dirty_diff_sha256: Some(digest('d')),
    }
}

pub(super) fn room() -> GroupRoomConfiguration {
    GroupRoomConfiguration {
        room_id: GroupRoomId::new("room-1"),
        charter: charter(),
        charter_revision: 1,
        members: vec![profile("m1", "Member A"), expert_profile()],
        author: member("m1"),
        baseline: clean_baseline(),
        budget: budget(),
        policy: policy(),
        web_enabled: false,
        language: "zh-CN".into(),
    }
}

pub(super) fn snapshot(phase: GroupPhase) -> GroupPhaseSnapshot {
    GroupPhaseSnapshot {
        phase,
        charter_revision: 1,
        phase_generation: 4,
        input_event_watermark: 9,
    }
}

pub(super) fn draft() -> DecisionDraft {
    DecisionDraft {
        decision_id: DecisionId::new("d1"),
        option_revision: 2,
        question: "选哪种存储？".into(),
        options: ["o1", "o2", "o3"]
            .map(|id| DecisionOption {
                option_id: DecisionOptionId::new(id),
                label: format!("选项 {id}"),
                detail: String::new(),
            })
            .into(),
    }
}

pub(super) fn reference() -> UnverifiedEvidenceRef {
    UnverifiedEvidenceRef {
        path: "crates/x.rs".into(),
        start_line: 10,
        end_line: 12,
    }
}

pub(super) fn verified_check() -> GroupEvidenceCheck {
    GroupEvidenceCheck::Verified(
        VerifiedEvidenceExcerpt::from_coordinator_read(
            reference(),
            "fn verified() {}\n".into(),
            digest('e'),
        )
        .unwrap(),
    )
}

pub(super) fn unverifiable_check() -> GroupEvidenceCheck {
    GroupEvidenceCheck::Unverifiable(UnverifiableEvidence {
        reference: reference(),
        reason: EvidenceFailureReason::OutsideWorkspace,
    })
}

pub(super) fn private_ballot(member_id: &str, choice: BallotChoice, reason: &str) -> Ballot {
    Ballot {
        decision_id: DecisionId::new("d1"),
        member_id: member(member_id),
        option_revision: 2,
        ballot_revision: 1,
        choice,
        reason: reason.into(),
    }
}

pub(super) fn secret_ranking() -> BallotChoice {
    BallotChoice::Ranked {
        ranking: [SECRET_CHOICE, "o2", "o3"]
            .map(DecisionOptionId::new)
            .into(),
    }
}

pub(super) fn sealed_record() -> PrivateBallotRecord {
    PrivateBallotRecord::new(
        SealedBallotRef::new("ballot-1"),
        GroupCallId::new("call-ballot"),
        private_ballot("m1", secret_ranking(), SECRET_REASON),
    )
}

pub(super) fn tally() -> Tally {
    Tally {
        method: TallyMethod::Borda,
        scores: [SECRET_CHOICE, "o2", "o3"]
            .map(|id| OptionScore {
                option_id: DecisionOptionId::new(id),
                score: u32::from(id == SECRET_CHOICE) * 2,
            })
            .into(),
        valid_ballots: 1,
        abstained: 1,
        no_response: 1,
        distinct_models: 1,
        suggested: None,
    }
}

pub(super) fn reveal() -> BallotsRevealed {
    BallotsRevealed {
        ballot_revision: 1,
        eligible_members: vec![member("m1"), member("m2"), member("m3")],
        decisions: vec![DecisionReveal {
            decision_id: DecisionId::new("d1"),
            option_revision: 2,
            ballots: vec![
                sealed_record().into_revealed(),
                RevealedBallot {
                    ballot_ref: SealedBallotRef::new("ballot-2"),
                    ballot: private_ballot("m2", BallotChoice::Abstain {}, ""),
                },
            ],
            tally: tally(),
        }],
    }
}

pub(super) fn settled(purpose: GroupCallPurpose, submission: AcceptedSubmission) -> CallSettled {
    let evidence_checks = match &submission {
        AcceptedSubmission::MemberMessage(_) => vec![verified_check(), unverifiable_check()],
        _ => Vec::new(),
    };
    CallSettled {
        call_id: GroupCallId::new("call-1"),
        member_id: member("m1"),
        purpose,
        outcome: GroupCallOutcome::Submitted,
        submission: Some(submission),
        evidence_checks,
        cancel_reason: None,
        provider_failure: None,
        response_effect: Some(GroupResponseEffect::Responded),
        usage: GroupCallUsage::Measured(MeasuredTokenUsage {
            total_tokens: 120,
            input_tokens: 100,
            output_tokens: 20,
            cache_creation_input_tokens: None,
            cache_read_input_tokens: Some(10),
        }),
        duration_ms: Some(1_500),
    }
}

/// A settlement that produced nothing, for the five non-submitted outcomes.
pub(super) fn failed(outcome: GroupCallOutcome) -> CallSettled {
    CallSettled {
        outcome,
        submission: None,
        evidence_checks: Vec::new(),
        cancel_reason: (outcome == GroupCallOutcome::Cancelled)
            .then_some(GroupCallCancelReason::HostRestarted),
        response_effect: Some(match outcome {
            GroupCallOutcome::Timeout | GroupCallOutcome::ProviderError => {
                GroupResponseEffect::Missed
            }
            _ => GroupResponseEffect::NotCounted,
        }),
        usage: GroupCallUsage::Unknown {},
        duration_ms: None,
        ..settled(
            GroupCallPurpose::Proposal {},
            AcceptedSubmission::TurnPassed(AcceptedPass { reason: None }),
        )
    }
}

pub(super) fn message() -> AcceptedMemberMessage {
    AcceptedMemberMessage {
        content: MESSAGE_TEXT.into(),
        mentions: vec![member("m2")],
        question_for_user: true,
        stance_change: Some(StanceChange {
            from: "旧立场".into(),
            to: "新立场".into(),
            evidence: "新证据".into(),
        }),
        evidence: vec![reference(), reference()],
    }
}

/// Every submission paired with a purpose that may produce it.
pub(super) fn all_submissions() -> Vec<(GroupCallPurpose, AcceptedSubmission)> {
    use AcceptedSubmission as Accepted;
    let bid = GroupCallPurpose::FloorBid {
        round_sequence: 8,
        bid_generation: 2,
    };
    vec![
        (
            bid.clone(),
            Accepted::FloorRequested(AcceptedFloorRequest {
                tag: BidTag::Challenge,
                importance: 5,
                reason: "有新风险".into(),
            }),
        ),
        (bid, Accepted::TurnPassed(AcceptedPass { reason: None })),
        (
            GroupCallPurpose::Speak {
                floor_token: FloorToken::new("token-1"),
            },
            Accepted::MemberMessage(message()),
        ),
        (
            GroupCallPurpose::Proposal {},
            Accepted::Proposal(AcceptedProposal {
                title: "方案".into(),
                summary: "摘要".into(),
                markdown: "# 方案".into(),
                assumptions: vec!["假设".into()],
                risks: vec!["风险".into()],
            }),
        ),
        (
            GroupCallPurpose::Review {},
            Accepted::Review(AcceptedReview {
                reviews: vec![ProposalReview {
                    proposal_call_id: GroupCallId::new("call-proposal"),
                    strengths: vec!["优点".into()],
                    problems: vec![],
                    questions: vec![],
                }],
            }),
        ),
        (
            GroupCallPurpose::ListDecisions {},
            Accepted::DecisionsProposed(AcceptedDecisionList {
                decisions: vec![draft()],
                agreed: vec!["已同意".into()],
            }),
        ),
        (
            GroupCallPurpose::Ballot { ballot_revision: 1 },
            Accepted::BallotsSealed(AcceptedSealedBallots {
                receipts: vec![sealed_record().receipt()],
            }),
        ),
        (
            GroupCallPurpose::Draft { plan_version: 1 },
            Accepted::PlanSubmitted(AcceptedPlan {
                version: 1,
                sha256: digest('f'),
                markdown: "# 最终方案".into(),
                decision_coverage: vec![PlanDecisionCoverage {
                    decision_id: DecisionId::new("d1"),
                    section: "方案".into(),
                }],
                conclusion: "采用可回滚的方案".into(),
                actions: vec![PlanAction {
                    step: "先在预发环境部署".into(),
                    verification: "健康检查连续通过".into(),
                }],
            }),
        ),
        (
            GroupCallPurpose::Audit { plan_version: 1 },
            Accepted::PlanAudited(PlanAuditReport {
                plan_version: 1,
                plan_sha256: digest('f'),
                faithful: false,
                issues: vec![PlanAuditIssue {
                    decision_id: Some(DecisionId::new("d1")),
                    problem: "遗漏少数意见".into(),
                }],
            }),
        ),
        (
            GroupCallPurpose::Summary {},
            Accepted::SummaryCreated(AcceptedSummary {
                covers_from_sequence: 2,
                covers_through_sequence: 20,
                markdown: "摘要内容".into(),
            }),
        ),
        (
            GroupCallPurpose::ConsultAnswer {
                question_sequence: 12,
            },
            Accepted::ConsultAnswered(AcceptedConsultAnswer {
                markdown: "咨询回答".into(),
            }),
        ),
        (
            GroupCallPurpose::MessageSummary { source_sequence: 9 },
            Accepted::MessageSummarized(AcceptedMessageSummary {
                source_sequence: 9,
                markdown: "结论、理由和保留意见".into(),
            }),
        ),
        (
            GroupCallPurpose::Minutes {},
            Accepted::MinutesUpdated(AcceptedMinutes {
                direction: "当前方向".into(),
                consensus: vec!["共识".into()],
                open_questions: vec!["待解决问题".into()],
                markdown: "# 会议纪要".into(),
                covers_through_sequence: 20,
            }),
        ),
        (
            GroupCallPurpose::Arbitrate {},
            Accepted::DecisionsArbitrated(AcceptedArbitration {
                resolutions: vec![ArbitratedDecision {
                    decision_id: DecisionId::new("d1"),
                    option_revision: 2,
                    chosen: DecisionOptionId::new("o1"),
                    rationale: "平票时选择更易回滚的方案".into(),
                }],
            }),
        ),
        (
            GroupCallPurpose::Converge { after_messages: 6 },
            Accepted::ConvergenceJudged(AcceptedConvergence {
                close: true,
                reason: "立场已经清楚，剩下的分歧交给投票".into(),
            }),
        ),
    ]
}

/// Every event except `BallotsRevealed`, which is the one allowed to show ballots.
pub(super) fn pre_reveal_events() -> Vec<GroupEvent> {
    use GroupEvent as Event;
    let mut events = vec![
        Event::RoomCreated(room()),
        Event::CharterRevised(CharterRevised {
            revision: 2,
            charter: charter(),
        }),
        Event::CharterUpdated(CharterUpdated {
            from: GroupPhase::Configuring,
            revised: CharterRevised {
                revision: 2,
                charter: charter(),
            },
            discussion: None,
            voided_ballot_revision: None,
            voided_plan_version: None,
            released_floor: None,
        }),
        Event::PhaseChanged(PhaseChanged {
            from: GroupPhase::Proposing,
            snapshot: snapshot(GroupPhase::Reviewing),
            reason: PhaseChangeReason::Completed,
        }),
        Event::StepAbandoned(StepAbandoned {
            from: GroupPhase::Voting,
            snapshot: snapshot(GroupPhase::Discussing),
            voided_ballot_revision: Some(2),
            voided_plan_version: None,
            discussion_message_limit: None,
        }),
        Event::AutoArbitrationChanged(AutoArbitrationChanged { enabled: false }),
        Event::AdjudicationModeChanged(AdjudicationModeChanged { automatic: false }),
        Event::RecorderAsked(RecorderAsked {
            client_request_id: ClientMessageId::new("legacy-question-1"),
            question: "What is still unresolved?".into(),
            recipients: vec![member("m1")],
            task: None,
        }),
        Event::ConsultAsked(ConsultAsked {
            source_sequence: None,
            meeting_follow_up: false,
            attachments: vec![],
            client_request_id: ClientMessageId::new("consult-1"),
            question: "谁反对迁移？".into(),
            targets: vec![GroupMemberId::new("m1")],
        }),
        Event::Paused(Paused {
            reason: PauseReason::HostRestarted,
        }),
        Event::Resumed(Resumed {
            reason: PauseReason::HostRestarted,
        }),
        Event::BudgetExtended(BudgetExtended {
            budget: budget(),
            reason: BudgetChangeReason::UserExtended,
        }),
        Event::BaselineChanged(BaselineChanged {
            previous: clean_baseline(),
            current: dirty_baseline(),
        }),
        Event::RoomEnded(RoomEnded {
            closed_from: GroupPhase::Discussing,
            released_floor: Some(FloorToken::new("floor-1")),
            cancelled_quiet_at: None,
            voided_ballot_revision: None,
        }),
        Event::RoomClosed(RoomClosed {
            closed_from: GroupPhase::Discussing,
        }),
        Event::MemberAdded(MemberAdded {
            member: profile("m3", "Member C"),
        }),
        Event::MemberJoined(MemberAdded {
            member: profile("m4", "Member D"),
        }),
        Event::MemberRemoved(MemberRemoved {
            member_id: member("m3"),
        }),
        Event::MemberOffline(MemberOffline {
            member_id: member("m2"),
            reason: OfflineReason::MissedResponses,
        }),
        Event::MemberRestored(MemberRestored {
            member_id: member("m2"),
        }),
        Event::AuthorChanged(AuthorChanged {
            member_id: member("m2"),
            reason: AuthorChangeReason::PreviousAuthorFailed,
        }),
        Event::AuthorHandoff(AuthorHandoff {
            member_id: member("m3"),
        }),
        Event::UserMessage(UserMessage {
            client_message_id: ClientMessageId::new("client-1"),
            content: MESSAGE_TEXT.into(),
            mentions: vec![member("m2"), member("m1")],
            interrupt: true,
        }),
        Event::QuestionSkipped(QuestionSkipped {
            message_sequence: 12,
        }),
        Event::FloorGranted(FloorGrant {
            token: FloorToken::new("token-1"),
            member_id: member("m1"),
            granted_at_sequence: 13,
            forced_by_user: true,
        }),
        Event::FloorRevoked(FloorRevoked {
            token: FloorToken::new("token-1"),
            member_id: member("m1"),
            reason: FloorRevokeReason::UserInterrupted,
        }),
        Event::BidsCleared(BidsCleared {
            bid_generation: 3,
            reason: BidsClearReason::UserMessage,
        }),
        Event::QuietStarted(QuietStarted {
            round_sequence: 14,
            duration_ms: 10_000,
        }),
        Event::QuietCancelled(QuietCancelled {
            round_sequence: 14,
            reason: QuietCancelReason::UserTyping,
        }),
        Event::DecisionEdited(DecisionEdited { draft: draft() }),
        Event::DecisionRemoved(DecisionRemoved {
            decision_id: DecisionId::new("d2"),
        }),
        Event::DecisionsConfirmed(DecisionsConfirmed {
            decisions: vec![revision_ref()],
        }),
        Event::VotingOpened(VotingOpened {
            snapshot: snapshot(GroupPhase::Voting),
            ballot_revision: 1,
            eligible_members: vec![member("m1"), member("m2")],
            decisions: vec![revision_ref()],
        }),
        Event::VotingVoided(VotingVoided {
            ballot_revision: 1,
            reason: VotingVoidReason::CharterRevised,
        }),
        Event::DecisionResolved(UserResolution {
            source: Default::default(),
            decision_id: DecisionId::new("d1"),
            option_revision: 2,
            chosen: DecisionOptionId::new("o1"),
            overrode_tally: true,
            adopted_without_user: false,
            adjudicator: None,
            rationale: Some("用户理由".into()),
        }),
        Event::PlanEditedByUser(PlanEditedByUser {
            previous_version: 1,
            version: 2,
            sha256: digest('a'),
            markdown: "# 修改后".into(),
        }),
        Event::PlanVoided(PlanVoided {
            version: 1,
            reason: PlanVoidReason::UserAbandoned,
        }),
        Event::PlanFinalized(PlanFinalized {
            version: 2,
            sha256: digest('a'),
            edited_by_user_after_audit: true,
            baseline_changed: false,
        }),
        Event::PlanConverted(PlanConverted {
            plan_version: 2,
            plan_sha256: digest('a'),
            client_request_id: "request-1".into(),
            task_thread_id: "thread-2".into(),
        }),
        Event::CallActivity(CallActivity {
            call_id: GroupCallId::new("call-1"),
            activity: GroupWorkActivity::Preparing,
            plan: vec![],
            step: 0,
            caption: None,
            direct_answer: None,
            instruction_sequence: None,
        }),
        Event::CallStarted(CallStarted {
            call_id: GroupCallId::new("call-1"),
            member_id: member("m1"),
            purpose: GroupCallPurpose::Ballot { ballot_revision: 1 },
            snapshot: snapshot(GroupPhase::Voting),
            model_selection: profile("m1", "Member A").model_selection,
            retry_of: Some(GroupCallId::new("call-0")),
        }),
    ];
    events.extend(
        all_submissions()
            .into_iter()
            .map(|(purpose, submission)| Event::CallSettled(settled(purpose, submission))),
    );
    events
}

fn revision_ref() -> DecisionRevisionRef {
    DecisionRevisionRef {
        decision_id: DecisionId::new("d1"),
        option_revision: 2,
    }
}

pub(super) fn all_events() -> Vec<GroupEvent> {
    let mut events = pre_reveal_events();
    events.push(GroupEvent::BallotsRevealed(reveal()));
    events
}

pub(super) fn envelope_json(kind: &str, payload: Value) -> Value {
    json!({"schemaVersion": 1, "sequence": 7, "atMs": 1000, "kind": kind, "payload": payload})
}

pub(super) fn event_json(event: GroupEvent) -> Value {
    serde_json::to_value(GroupEventEnvelope::new(7, 1000, event).unwrap()).unwrap()
}

pub(super) fn settled_json(submission_index: usize) -> Value {
    let (purpose, submission) = all_submissions().remove(submission_index);
    event_json(GroupEvent::CallSettled(settled(purpose, submission)))
}

pub(super) const MESSAGE_SUBMISSION: usize = 2;
pub(super) const BALLOT_SUBMISSION: usize = 6;
