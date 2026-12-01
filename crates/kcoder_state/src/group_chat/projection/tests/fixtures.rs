//! Fixtures shared by the projection module tests and `tests/group_chat_projection.rs`, which
//! loads this file by path. Each crate uses a part of it, hence `dead_code`.
#![allow(dead_code)]

use super::*;

pub(super) const SECRET: &str = "secret-room-text-机密";
pub(super) const ROOM: &str = "room-1";

pub(super) fn room_id() -> GroupRoomId {
    GroupRoomId::new(ROOM)
}

pub(super) fn member(id: &str) -> GroupMemberId {
    GroupMemberId::new(id)
}

pub(super) fn call(id: &str) -> GroupCallId {
    GroupCallId::new(id)
}

pub(super) fn decision_id(id: &str) -> DecisionId {
    DecisionId::new(id)
}

pub(super) fn option_id(id: &str) -> DecisionOptionId {
    DecisionOptionId::new(id)
}

pub(super) fn token(id: &str) -> FloorToken {
    FloorToken::new(id)
}

pub(super) fn digest(fill: char) -> String {
    fill.to_string().repeat(64)
}

pub(super) fn model(id: &str) -> GroupModelSelection {
    GroupModelSelection {
        provider: "provider-a".into(),
        model: format!("model-{id}"),
    }
}

pub(super) fn profile(id: &str) -> GroupMemberProfile {
    GroupMemberProfile {
        member_id: member(id),
        display_name: format!("Name {id}"),
        system_prompt: None,
        alias: format!("Alias {id}"),
        work_mode: StudioWorkMode::Kcoder,
        expert: None,
        model_selection: model(id),
        role: None,
    }
}

pub(super) fn charter(topic: &str) -> Charter {
    Charter {
        corrections: Vec::new(),
        source: None,
        topic: topic.into(),
        goal: "goal".into(),
        background: String::new(),
        attachments: Vec::new(),
    }
}

pub(super) fn baseline(head: &str) -> WorkspaceBaseline {
    WorkspaceBaseline::Git {
        head: Some(head.into()),
        branch: None,
        dirty_file_count: 0,
        dirty_diff_sha256: None,
    }
}

pub(super) fn budget() -> GroupBudget {
    GroupBudget {
        discussion_messages: Some(15),
        total_tokens: Some(2_000_000),
        closing_reserve_percent: 20,
    }
}

pub(super) fn configuration(room: &str) -> GroupRoomConfiguration {
    GroupRoomConfiguration {
        room_id: GroupRoomId::new(room),
        charter: charter(SECRET),
        charter_revision: 1,
        members: ["m1", "m2", "m3"].map(profile).into(),
        author: member("m1"),
        baseline: baseline("abc"),
        budget: budget(),
        policy: GroupRoomPolicy {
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
        },
        web_enabled: false,
        language: "zh-CN".into(),
    }
}

pub(super) fn measured(total_tokens: u64) -> GroupCallUsage {
    GroupCallUsage::Measured(MeasuredTokenUsage {
        total_tokens,
        input_tokens: 0,
        output_tokens: 0,
        cache_creation_input_tokens: None,
        cache_read_input_tokens: None,
    })
}

pub(super) fn proposal() -> AcceptedSubmission {
    AcceptedSubmission::Proposal(AcceptedProposal {
        title: "title".into(),
        summary: "summary".into(),
        markdown: SECRET.into(),
        assumptions: Vec::new(),
        risks: Vec::new(),
    })
}

pub(super) fn review(targets: &[&str]) -> AcceptedSubmission {
    AcceptedSubmission::Review(AcceptedReview {
        reviews: targets
            .iter()
            .map(|target| ProposalReview {
                proposal_call_id: call(target),
                strengths: vec![SECRET.into()],
                problems: Vec::new(),
                questions: Vec::new(),
            })
            .collect(),
    })
}

pub(super) fn bid_request() -> AcceptedSubmission {
    AcceptedSubmission::FloorRequested(AcceptedFloorRequest {
        tag: BidTag::Challenge,
        importance: 3,
        reason: SECRET.into(),
    })
}

pub(super) fn pass() -> AcceptedSubmission {
    AcceptedSubmission::TurnPassed(AcceptedPass { reason: None })
}

pub(super) fn speech(question_for_user: bool, mentions: &[&str]) -> AcceptedMemberMessage {
    AcceptedMemberMessage {
        content: SECRET.into(),
        mentions: mentions.iter().copied().map(member).collect(),
        question_for_user,
        stance_change: None,
        evidence: Vec::new(),
    }
}

pub(super) fn message() -> AcceptedSubmission {
    AcceptedSubmission::MemberMessage(speech(false, &[]))
}

pub(super) fn user_message(id: &str, content: &str) -> UserMessage {
    UserMessage {
        client_message_id: ClientMessageId::new(id),
        content: content.into(),
        mentions: Vec::new(),
        interrupt: false,
    }
}

pub(super) fn draft(id: &str, revision: u32, options: &[&str]) -> DecisionDraft {
    DecisionDraft {
        decision_id: decision_id(id),
        option_revision: revision,
        question: SECRET.into(),
        options: options
            .iter()
            .map(|option| DecisionOption {
                option_id: option_id(option),
                label: format!("label {option}"),
                detail: String::new(),
            })
            .collect(),
    }
}

pub(super) fn decision_list(drafts: Vec<DecisionDraft>) -> AcceptedSubmission {
    AcceptedSubmission::DecisionsProposed(AcceptedDecisionList {
        decisions: drafts,
        agreed: vec!["agreed".into()],
    })
}

pub(super) fn revision_ref(id: &str, option_revision: u32) -> DecisionRevisionRef {
    DecisionRevisionRef {
        decision_id: decision_id(id),
        option_revision,
    }
}

pub(super) fn receipt(
    reference: &str,
    decision: &str,
    who: &str,
    option_revision: u32,
    ballot_revision: u32,
) -> SealedBallotReceipt {
    SealedBallotReceipt {
        ballot_ref: SealedBallotRef::new(reference),
        decision_id: decision_id(decision),
        member_id: member(who),
        option_revision,
        ballot_revision,
    }
}

pub(super) fn sealed(receipts: Vec<SealedBallotReceipt>) -> AcceptedSubmission {
    AcceptedSubmission::BallotsSealed(AcceptedSealedBallots { receipts })
}

pub(super) fn revealed(
    reference: &str,
    decision: &str,
    who: &str,
    (option_revision, ballot_revision): (u32, u32),
    ranking: &[&str],
) -> RevealedBallot {
    RevealedBallot {
        ballot_ref: SealedBallotRef::new(reference),
        ballot: Ballot {
            decision_id: decision_id(decision),
            member_id: member(who),
            option_revision,
            ballot_revision,
            choice: if ranking.is_empty() {
                BallotChoice::Abstain {}
            } else {
                BallotChoice::Ranked {
                    ranking: ranking.iter().copied().map(option_id).collect(),
                }
            },
            reason: if ranking.is_empty() {
                String::new()
            } else {
                SECRET.into()
            },
        },
    }
}

pub(super) fn tally(options: &[&str], ballots: &[RevealedBallot], roster: usize) -> Tally {
    let abstained = ballots
        .iter()
        .filter(|item| matches!(item.ballot.choice, BallotChoice::Abstain {}))
        .count();
    Tally {
        method: if options.len() == 2 {
            TallyMethod::SimpleMajority
        } else {
            TallyMethod::Borda
        },
        scores: options
            .iter()
            .map(|option| OptionScore {
                option_id: option_id(option),
                score: 0,
            })
            .collect(),
        valid_ballots: (ballots.len() - abstained) as u32,
        abstained: abstained as u32,
        no_response: (roster - ballots.len()) as u32,
        distinct_models: 1,
        suggested: None,
    }
}

pub(super) fn decision_reveal(
    id: &str,
    option_revision: u32,
    options: &[&str],
    ballots: Vec<RevealedBallot>,
    roster: usize,
) -> DecisionReveal {
    DecisionReveal {
        decision_id: decision_id(id),
        option_revision,
        tally: tally(options, &ballots, roster),
        ballots,
    }
}

pub(super) fn reveal(revision: u32, roster: &[&str], decisions: Vec<DecisionReveal>) -> Event {
    Event::BallotsRevealed(BallotsRevealed {
        ballot_revision: revision,
        eligible_members: roster.iter().copied().map(member).collect(),
        decisions,
    })
}

pub(super) fn plan_submission(version: u32, fill: char) -> AcceptedSubmission {
    AcceptedSubmission::PlanSubmitted(AcceptedPlan {
        version,
        sha256: digest(fill),
        markdown: SECRET.into(),
        decision_coverage: Vec::new(),
        conclusion: PLAN_CONCLUSION.into(),
        actions: vec![kcoder_types::group_chat::PlanAction {
            step: "Restore the checkpoint".into(),
            verification: "The health check passes".into(),
        }],
    })
}

pub(super) const PLAN_CONCLUSION: &str = "Restore from the checkpoint.";

pub(super) fn audit_report(version: u32, fill: char) -> AcceptedSubmission {
    AcceptedSubmission::PlanAudited(PlanAuditReport {
        plan_version: version,
        plan_sha256: digest(fill),
        faithful: true,
        issues: Vec::new(),
    })
}

pub(super) fn plan_edit(previous_version: u32, version: u32, fill: char) -> Event {
    Event::PlanEditedByUser(PlanEditedByUser {
        previous_version,
        version,
        sha256: digest(fill),
        markdown: SECRET.into(),
    })
}

pub(super) fn plan_final(version: u32, fill: char, edited: bool) -> Event {
    Event::PlanFinalized(PlanFinalized {
        version,
        sha256: digest(fill),
        edited_by_user_after_audit: edited,
        baseline_changed: false,
    })
}

pub(super) fn converted(version: u32, fill: char, request: &str, task: &str) -> Event {
    Event::PlanConverted(PlanConverted {
        plan_version: version,
        plan_sha256: digest(fill),
        client_request_id: request.into(),
        task_thread_id: task.into(),
    })
}

pub(super) fn revoke(token_id: &str, who: &str) -> Event {
    Event::FloorRevoked(FloorRevoked {
        token: token(token_id),
        member_id: member(who),
        reason: FloorRevokeReason::Timeout,
    })
}

pub(super) fn offline(who: &str) -> Event {
    Event::MemberOffline(MemberOffline {
        member_id: member(who),
        reason: OfflineReason::MissedResponses,
    })
}

pub(super) fn clear_bids(bid_generation: u64) -> Event {
    Event::BidsCleared(BidsCleared {
        bid_generation,
        reason: BidsClearReason::UserMessage,
    })
}

pub(super) fn unknown_row(sequence: u64) -> Vec<u8> {
    format!(
        "{{\"schemaVersion\":1,\"sequence\":{sequence},\"atMs\":5,\"kind\":\"FutureThing\",\
         \"payload\":{{\"text\":\"{SECRET}\"}}}}"
    )
    .into_bytes()
}

pub(super) fn future_row(sequence: u64) -> Vec<u8> {
    format!(
        "{{\"schemaVersion\":2,\"sequence\":{sequence},\"atMs\":5,\"kind\":\"Paused\",\
         \"payload\":{{\"text\":\"{SECRET}\"}}}}"
    )
    .into_bytes()
}

pub(super) fn decoded(row: &[u8]) -> GroupEventEnvelope {
    serde_json::from_slice(row).unwrap()
}

/// A history built one validated row at a time. `ok` proves a row folds and that the room
/// stays well formed; `refuse` proves a row is rejected and that nothing moved.
pub(super) struct Script {
    pub(super) projection: GroupProjection,
    pub(super) rows: Vec<GroupEventEnvelope>,
}

impl Script {
    pub(super) fn new() -> Self {
        let mut script = Self {
            projection: GroupProjection::new(room_id()),
            rows: Vec::new(),
        };
        script.ok(Event::RoomCreated(configuration(ROOM)));
        script
    }

    pub(super) fn last(&self) -> u64 {
        self.projection.observed_through()
    }

    pub(super) fn next(&self) -> u64 {
        self.last() + 1
    }

    pub(super) fn room(&self) -> &GroupRoomState {
        self.projection.room().unwrap()
    }

    pub(super) fn envelope(&self, event: Event) -> GroupEventEnvelope {
        GroupEventEnvelope::new(self.next(), 1_000 + self.next(), event).unwrap()
    }

    pub(super) fn ok(&mut self, event: Event) -> u64 {
        let envelope = self.envelope(event);
        let step = self.projection.apply(&envelope).unwrap();
        assert_eq!(step, GroupProjectionStep::Applied);
        self.room().validate_shape().unwrap();
        assert_eq!(self.room().last_sequence, envelope.sequence());
        self.rows.push(envelope);
        self.last()
    }

    pub(super) fn attempt(&self, event: Event) -> GroupProjectionError {
        let mut attempt = self.projection.clone();
        let error = attempt.apply(&self.envelope(event)).unwrap_err();
        assert!(attempt == self.projection, "a failed apply changed state");
        error
    }

    pub(super) fn refuse(&self, event: Event) -> &'static str {
        match self.attempt(event) {
            GroupProjectionError::Causal { problem, .. } => problem,
            other => panic!("expected a causal rejection, got {other:?}"),
        }
    }

    pub(super) fn snapshot(&self) -> GroupPhaseSnapshot {
        GroupPhaseSnapshot {
            phase: self.room().phase,
            charter_revision: self.room().charter_revision,
            phase_generation: self.room().phase_generation,
            input_event_watermark: self.last(),
        }
    }

    pub(super) fn next_phase(&self, phase: GroupPhase) -> PhaseChanged {
        PhaseChanged {
            from: self.room().phase,
            snapshot: GroupPhaseSnapshot {
                phase,
                phase_generation: self.room().phase_generation + 1,
                ..self.snapshot()
            },
            reason: PhaseChangeReason::Completed,
        }
    }

    pub(super) fn phase(&mut self, phase: GroupPhase) -> u64 {
        self.ok(Event::PhaseChanged(self.next_phase(phase)))
    }

    /// What a coordinator hands a new call: the frozen phase input in a parallel phase, and
    /// the latest input elsewhere and for a summary.
    pub(super) fn call_input(&self, purpose: &Purpose) -> GroupPhaseSnapshot {
        let frozen = matches!(
            self.room().phase,
            GroupPhase::Proposing
                | GroupPhase::Reviewing
                | GroupPhase::Voting
                | GroupPhase::Auditing
        ) && !matches!(purpose, Purpose::Summary {});
        match self.projection.phase_snapshot() {
            Some(input) if frozen => *input,
            _ => self.snapshot(),
        }
    }

    pub(super) fn started(&self, id: &str, who: &str, purpose: Purpose) -> CallStarted {
        CallStarted {
            call_id: call(id),
            member_id: member(who),
            snapshot: self.call_input(&purpose),
            purpose,
            model_selection: model(who),
            retry_of: None,
        }
    }

    pub(super) fn start(&mut self, id: &str, who: &str, purpose: Purpose) -> u64 {
        self.ok(Event::CallStarted(self.started(id, who, purpose)))
    }

    pub(super) fn ended(&self, id: &str, outcome: GroupCallOutcome) -> CallSettled {
        let start = &self.projection.call(&call(id)).unwrap().start;
        CallSettled {
            call_id: start.call_id.clone(),
            member_id: start.member_id.clone(),
            purpose: start.purpose.clone(),
            outcome,
            submission: None,
            evidence_checks: Vec::new(),
            cancel_reason: (outcome == GroupCallOutcome::Cancelled)
                .then_some(GroupCallCancelReason::HostRestarted),
            provider_failure: None,
            // A failure with a retry to come counts only once the retries run out, so a bare
            // `NoSubmission` here is the first attempt.
            response_effect: Some(match outcome {
                GroupCallOutcome::Submitted => GroupResponseEffect::Responded,
                GroupCallOutcome::Timeout | GroupCallOutcome::ProviderError => {
                    GroupResponseEffect::Missed
                }
                GroupCallOutcome::NoSubmission
                | GroupCallOutcome::RateLimited
                | GroupCallOutcome::Cancelled => GroupResponseEffect::NotCounted,
            }),
            usage: GroupCallUsage::Unknown {},
            duration_ms: None,
        }
    }

    pub(super) fn end_as(
        &mut self,
        id: &str,
        outcome: GroupCallOutcome,
        effect: GroupResponseEffect,
    ) -> u64 {
        self.ok(Event::CallSettled(CallSettled {
            response_effect: Some(effect),
            ..self.ended(id, outcome)
        }))
    }

    pub(super) fn missed(&self, who: &str) -> u32 {
        self.member_state(who).missed_responses
    }

    pub(super) fn submitted(&self, id: &str, submission: AcceptedSubmission) -> CallSettled {
        CallSettled {
            submission: Some(submission),
            usage: measured(100),
            duration_ms: Some(5),
            ..self.ended(id, GroupCallOutcome::Submitted)
        }
    }

    pub(super) fn end(&mut self, id: &str, outcome: GroupCallOutcome) -> u64 {
        self.ok(Event::CallSettled(self.ended(id, outcome)))
    }

    pub(super) fn submit(&mut self, id: &str, submission: AcceptedSubmission) -> u64 {
        self.ok(Event::CallSettled(self.submitted(id, submission)))
    }

    pub(super) fn refuse_submission(
        &self,
        id: &str,
        submission: AcceptedSubmission,
    ) -> &'static str {
        self.refuse(Event::CallSettled(self.submitted(id, submission)))
    }

    pub(super) fn call(
        &mut self,
        id: &str,
        who: &str,
        purpose: Purpose,
        submission: AcceptedSubmission,
    ) -> u64 {
        self.start(id, who, purpose);
        self.submit(id, submission)
    }

    pub(super) fn bid(&self) -> Purpose {
        Purpose::FloorBid {
            round_sequence: self.room().floor.round_sequence,
            bid_generation: self.room().floor.bid_generation,
        }
    }

    pub(super) fn grant_event(&self, token_id: &str, who: &str) -> Event {
        Event::FloorGranted(FloorGrant {
            token: token(token_id),
            member_id: member(who),
            granted_at_sequence: self.next(),
            forced_by_user: false,
        })
    }

    pub(super) fn grant(&mut self, token_id: &str, who: &str) -> u64 {
        self.ok(self.grant_event(token_id, who))
    }

    pub(super) fn speak(&mut self, id: &str, token_id: &str, who: &str) -> u64 {
        self.grant(token_id, who);
        let purpose = Purpose::Speak {
            floor_token: token(token_id),
        };
        self.call(id, who, purpose, message())
    }

    pub(super) fn voting_open(
        &self,
        revision: u32,
        roster: &[&str],
        decisions: &[(&str, u32)],
    ) -> Event {
        Event::VotingOpened(VotingOpened {
            snapshot: *self.projection.phase_snapshot().unwrap(),
            ballot_revision: revision,
            eligible_members: roster.iter().copied().map(member).collect(),
            decisions: decisions
                .iter()
                .map(|(id, option_revision)| revision_ref(id, *option_revision))
                .collect(),
        })
    }

    pub(super) fn user_says(&mut self, id: &str) -> u64 {
        self.ok(Event::UserMessage(user_message(id, SECRET)))
    }

    pub(super) fn bid_generation(&self) -> u64 {
        self.room().floor.bid_generation
    }

    pub(super) fn member_state(&self, id: &str) -> &GroupMember {
        self.room()
            .members
            .iter()
            .find(|item| item.profile.member_id == member(id))
            .unwrap()
    }
}

/// A room in `Discussing`, with a round opened by the phase change.
pub(super) fn discussing() -> Script {
    let mut script = Script::new();
    script.phase(GroupPhase::Discussing);
    script
}

/// Two decisions listed and open for voting at ballot revision 1, with a roster of three.
pub(super) fn voting() -> Script {
    let mut script = Script::new();
    script.phase(GroupPhase::ListingDecisions);
    script.call(
        "list",
        "m1",
        Purpose::ListDecisions {},
        decision_list(vec![
            draft("d1", 1, &["a", "b"]),
            draft("d2", 1, &["x", "y", "z"]),
        ]),
    );
    script.phase(GroupPhase::Voting);
    script.ok(script.voting_open(1, &["m1", "m2", "m3"], &[("d1", 1), ("d2", 1)]));
    script
}

pub(super) fn ballot_call(script: &mut Script, id: &str, who: &str) {
    script.start(id, who, Purpose::Ballot { ballot_revision: 1 });
}

/// A plan v1 with digest `a`, audited by `m2`.
pub(super) fn planned() -> Script {
    let mut script = Script::new();
    script.phase(GroupPhase::Drafting);
    script.call(
        "draft-1",
        "m1",
        Purpose::Draft { plan_version: 1 },
        plan_submission(1, 'a'),
    );
    script.phase(GroupPhase::Auditing);
    script.call(
        "audit-1",
        "m2",
        Purpose::Audit { plan_version: 1 },
        audit_report(1, 'a'),
    );
    script
}

/// One coherent run through every event, submission and outcome.
pub(super) fn full_history() -> Script {
    let mut s = Script::new();

    s.phase(GroupPhase::Proposing);
    s.call("proposal-1", "m1", Purpose::Proposal {}, proposal());
    s.call("proposal-2", "m2", Purpose::Proposal {}, proposal());
    for (index, outcome) in [
        GroupCallOutcome::NoSubmission,
        GroupCallOutcome::Timeout,
        GroupCallOutcome::RateLimited,
        GroupCallOutcome::ProviderError,
        GroupCallOutcome::Cancelled,
    ]
    .into_iter()
    .enumerate()
    {
        let id = format!("proposal-3-{index}");
        let mut started = s.started(&id, "m3", Purpose::Proposal {});
        started.retry_of = (index > 0).then(|| call(&format!("proposal-3-{}", index - 1)));
        s.ok(Event::CallStarted(started));
        s.end(&id, outcome);
    }

    s.phase(GroupPhase::Reviewing);
    s.call(
        "review-1",
        "m1",
        Purpose::Review {},
        review(&["proposal-2"]),
    );

    s.phase(GroupPhase::Discussing);
    let bid = s.bid();
    s.start("bid-1", "m1", bid.clone());
    s.start("bid-2", "m2", bid);
    s.submit("bid-1", bid_request());
    s.submit("bid-2", pass());
    s.grant("token-1", "m1");
    s.start(
        "speak-1",
        "m1",
        Purpose::Speak {
            floor_token: token("token-1"),
        },
    );
    let reference = UnverifiedEvidenceRef {
        path: "crates/x.rs".into(),
        start_line: 1,
        end_line: 2,
    };
    let verified = VerifiedEvidenceExcerpt::from_coordinator_read(
        reference.clone(),
        SECRET.into(),
        digest('e'),
    )
    .unwrap();
    let mut settled = s.submitted(
        "speak-1",
        AcceptedSubmission::MemberMessage(AcceptedMemberMessage {
            evidence: vec![reference.clone(), reference.clone()],
            ..speech(true, &["m2"])
        }),
    );
    settled.evidence_checks = vec![
        GroupEvidenceCheck::Verified(verified),
        GroupEvidenceCheck::Unverifiable(UnverifiableEvidence {
            reference,
            reason: EvidenceFailureReason::NotFound,
        }),
    ];
    let question = s.ok(Event::CallSettled(settled));
    s.ok(Event::QuestionSkipped(QuestionSkipped {
        message_sequence: question,
    }));

    s.user_says("client-1");
    s.ok(clear_bids(2));
    s.ok(Event::MemberAdded(MemberAdded {
        member: profile("m4"),
    }));
    s.ok(offline("m3"));
    s.ok(Event::MemberRestored(MemberRestored {
        member_id: member("m3"),
    }));
    s.ok(Event::AuthorChanged(AuthorChanged {
        member_id: member("m2"),
        reason: AuthorChangeReason::UserSelected,
    }));
    s.ok(Event::MemberRemoved(MemberRemoved {
        member_id: member("m4"),
    }));
    s.grant("token-2", "m2");
    s.ok(revoke("token-2", "m2"));
    let round = s.room().floor.round_sequence;
    s.ok(Event::QuietStarted(QuietStarted {
        round_sequence: round,
        duration_ms: 10_000,
    }));
    s.ok(Event::QuietCancelled(QuietCancelled {
        round_sequence: round,
        reason: QuietCancelReason::UserAction,
    }));
    s.ok(Event::Paused(Paused {
        reason: PauseReason::User,
    }));
    s.ok(Event::Resumed(Resumed {
        reason: PauseReason::User,
    }));
    s.ok(Event::BudgetExtended(BudgetExtended {
        budget: GroupBudget {
            discussion_messages: Some(20),
            ..budget()
        },
        reason: BudgetChangeReason::UserExtended,
    }));
    s.ok(Event::BaselineChanged(BaselineChanged {
        previous: baseline("abc"),
        current: baseline("def"),
    }));
    s.ok(Event::CharterRevised(CharterRevised {
        revision: 2,
        charter: charter("second"),
    }));
    let through = s.last();
    s.call(
        "summary-1",
        "m1",
        Purpose::Summary {},
        AcceptedSubmission::SummaryCreated(AcceptedSummary {
            covers_from_sequence: 2,
            covers_through_sequence: through,
            markdown: SECRET.into(),
        }),
    );

    s.phase(GroupPhase::ListingDecisions);
    s.call(
        "list-1",
        "m2",
        Purpose::ListDecisions {},
        decision_list(vec![
            draft("d1", 1, &["a", "b", "c"]),
            draft("d2", 1, &["x", "y", "z"]),
            draft("d3", 1, &["p", "q"]),
        ]),
    );
    s.ok(Event::DecisionEdited(DecisionEdited {
        draft: draft("d1", 2, &["a", "b"]),
    }));
    s.ok(Event::DecisionRemoved(DecisionRemoved {
        decision_id: decision_id("d3"),
    }));
    s.ok(Event::DecisionsConfirmed(DecisionsConfirmed {
        decisions: vec![revision_ref("d1", 2), revision_ref("d2", 1)],
    }));

    s.phase(GroupPhase::Voting);
    let roster = ["m1", "m2", "m3"];
    s.ok(s.voting_open(1, &roster, &[("d1", 2), ("d2", 1)]));
    s.call(
        "ballot-void",
        "m1",
        Purpose::Ballot { ballot_revision: 1 },
        sealed(vec![receipt("ref-void", "d1", "m1", 2, 1)]),
    );
    s.ok(Event::VotingVoided(VotingVoided {
        ballot_revision: 1,
        reason: VotingVoidReason::UserAbandoned,
    }));
    s.ok(s.voting_open(2, &roster, &[("d1", 2), ("d2", 1)]));
    s.call(
        "ballot-1",
        "m1",
        Purpose::Ballot { ballot_revision: 2 },
        sealed(vec![
            receipt("ref-1", "d1", "m1", 2, 2),
            receipt("ref-2", "d2", "m1", 1, 2),
        ]),
    );
    s.call(
        "ballot-2",
        "m2",
        Purpose::Ballot { ballot_revision: 2 },
        sealed(vec![receipt("ref-3", "d1", "m2", 2, 2)]),
    );
    s.ok(reveal(
        2,
        &roster,
        vec![
            decision_reveal(
                "d1",
                2,
                &["a", "b"],
                vec![
                    revealed("ref-1", "d1", "m1", (2, 2), &["a", "b"]),
                    revealed("ref-3", "d1", "m2", (2, 2), &[]),
                ],
                3,
            ),
            decision_reveal(
                "d2",
                1,
                &["x", "y", "z"],
                vec![revealed("ref-2", "d2", "m1", (1, 2), &["x", "y", "z"])],
                3,
            ),
        ],
    ));

    s.phase(GroupPhase::UserResolving);
    s.ok(Event::DecisionResolved(UserResolution {
        source: Default::default(),
        decision_id: decision_id("d1"),
        option_revision: 2,
        chosen: option_id("b"),
        overrode_tally: true,
        adopted_without_user: false,
        adjudicator: None,
        rationale: Some(SECRET.into()),
    }));

    s.phase(GroupPhase::Drafting);
    s.call(
        "draft-1",
        "m2",
        Purpose::Draft { plan_version: 1 },
        plan_submission(1, 'a'),
    );
    s.phase(GroupPhase::Auditing);
    s.call(
        "audit-1",
        "m1",
        Purpose::Audit { plan_version: 1 },
        audit_report(1, 'a'),
    );
    s.ok(Event::PlanVoided(PlanVoided {
        version: 1,
        reason: PlanVoidReason::AuditReturned,
    }));
    s.phase(GroupPhase::Drafting);
    s.call(
        "draft-2",
        "m2",
        Purpose::Draft { plan_version: 2 },
        plan_submission(2, 'b'),
    );
    s.phase(GroupPhase::Auditing);
    s.call(
        "audit-2",
        "m1",
        Purpose::Audit { plan_version: 2 },
        audit_report(2, 'b'),
    );
    s.phase(GroupPhase::AwaitingFinal);
    s.ok(plan_edit(2, 3, 'c'));
    s.start("late", "m3", Purpose::Summary {});
    s.ok(plan_final(3, 'c', true));
    s.ok(converted(3, 'c', "request-1", "task-1"));
    s.ok(Event::RoomClosed(RoomClosed {
        closed_from: GroupPhase::Finalized,
    }));
    s.end("late", GroupCallOutcome::Cancelled);
    s
}

pub(super) fn submission_name(submission: &AcceptedSubmission) -> &'static str {
    match submission {
        AcceptedSubmission::FloorRequested(_) => "floor_requested",
        AcceptedSubmission::TurnPassed(_) => "turn_passed",
        AcceptedSubmission::MemberMessage(_) => "member_message",
        AcceptedSubmission::Proposal(_) => "proposal",
        AcceptedSubmission::Review(_) => "review",
        AcceptedSubmission::DecisionsProposed(_) => "decisions_proposed",
        AcceptedSubmission::BallotsSealed(_) => "ballots_sealed",
        AcceptedSubmission::PlanSubmitted(_) => "plan_submitted",
        AcceptedSubmission::PlanAudited(_) => "plan_audited",
        AcceptedSubmission::SummaryCreated(_) => "summary_created",
        AcceptedSubmission::ConsultAnswered(_) => "consult_answered",
        AcceptedSubmission::RecorderAnswered(_) => "recorder_answered",
        AcceptedSubmission::MessageSummarized(_) => "message_summarized",
        AcceptedSubmission::MinutesUpdated(_) => "minutes_updated",
        AcceptedSubmission::DecisionsArbitrated(_) => "decisions_arbitrated",
        AcceptedSubmission::ConvergenceJudged(_) => "convergence_judged",
    }
}
