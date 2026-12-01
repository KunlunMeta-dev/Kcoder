//! Offline fixtures: owned AppState/ToolContext per call and host binding builders.
use kcoder_state::AppState;
use kcoder_tools::group_chat::{
    GroupCallScope, GroupCallTools, GroupCallToolsRequest, GroupProposedSubmission,
    GroupSlotClosed, GroupVisibleLabel,
};
use kcoder_tools::{Tool, ToolContext, ToolError, ToolOutput};
use kcoder_types::ContentBlock;
use kcoder_types::group_chat::{
    DecisionDraft, DecisionId, DecisionOption, DecisionOptionId, FloorToken, GroupCallId,
    GroupCallPurpose, GroupMemberId, GroupPhase, GroupPhaseSnapshot, GroupRoomId, GroupRoomPolicy,
};
use serde_json::Value;
use std::sync::Arc;
use tempfile::TempDir;

pub const ME: &str = "member-a";
pub const PLAN_SHA: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

/// An owned fork session: its own temp workspace and AppState.
pub struct Fork {
    _dir: TempDir,
    pub ctx: ToolContext,
}

impl Fork {
    pub fn new() -> Self {
        let dir = TempDir::new().unwrap();
        let ctx = ToolContext::new(AppState::new(dir.path())).with_tool_call_id("tool-use-1");
        Self { _dir: dir, ctx }
    }

    pub fn session_id(&self) -> String {
        self.ctx.state.session_id()
    }
}

pub fn policy() -> GroupRoomPolicy {
    GroupRoomPolicy {
        auto_adopt_decisions: false,
        decision_policy_version: 2,
        automatic_workflow: false,
        legacy_display_summaries: None,
        max_plan_revisions: 2,
        bid_window_ms: 1,
        speak_timeout_ms: 1,
        proposal_timeout_ms: 1,
        review_timeout_ms: 1,
        ballot_timeout_ms: 1,
        draft_timeout_ms: 1,
        audit_timeout_ms: 1,
        quiet_countdown_ms: 1,
        user_merge_window_ms: 1,
        max_speech_chars: 10,
        max_proposal_chars: 12,
        max_charter_chars: 100,
        max_workers_per_provider: 1,
        offline_after_missed: 2,
        summary_trigger_percent: 50,
    }
}

pub fn snapshot(phase: GroupPhase) -> GroupPhaseSnapshot {
    GroupPhaseSnapshot {
        phase,
        charter_revision: 1,
        phase_generation: 1,
        input_event_watermark: 7,
    }
}

pub fn draft(decision: &str, options: &[&str]) -> DecisionDraft {
    DecisionDraft {
        decision_id: DecisionId::new(decision),
        option_revision: 3,
        question: format!("question {decision}"),
        options: options
            .iter()
            .map(|option| DecisionOption {
                option_id: DecisionOptionId::new(*option),
                label: format!("label {option}"),
                detail: String::new(),
            })
            .collect(),
    }
}

pub fn decisions(ids: &[&str]) -> Vec<DecisionId> {
    ids.iter().map(|id| DecisionId::new(*id)).collect()
}

/// The canonical valid scope and phase for each purpose kind.
pub fn purpose_and_scope(kind: &str) -> (GroupCallPurpose, GroupPhase, GroupCallScope) {
    match kind {
        "floor" => (
            GroupCallPurpose::FloorBid {
                round_sequence: 4,
                bid_generation: 2,
            },
            GroupPhase::Discussing,
            GroupCallScope::FloorBid,
        ),
        "speak" => (
            GroupCallPurpose::Speak {
                floor_token: FloorToken::new("token-1"),
            },
            GroupPhase::Discussing,
            GroupCallScope::Speak {
                mentionable: vec![
                    GroupVisibleLabel::new("Member B", GroupMemberId::new("member-b")),
                    GroupVisibleLabel::new("Member C", GroupMemberId::new("member-c")),
                ],
            },
        ),
        "proposal" => (
            GroupCallPurpose::Proposal {},
            GroupPhase::Proposing,
            GroupCallScope::Proposal,
        ),
        "review" => (
            GroupCallPurpose::Review {},
            GroupPhase::Reviewing,
            GroupCallScope::Review {
                eligible: vec![
                    GroupVisibleLabel::new("Proposal 2", GroupCallId::new("call-p2")),
                    GroupVisibleLabel::new("Proposal 3", GroupCallId::new("call-p3")),
                ],
                own: Some(GroupVisibleLabel::new(
                    "Proposal 1",
                    GroupCallId::new("call-p1"),
                )),
            },
        ),
        "decisions" => (
            GroupCallPurpose::ListDecisions {},
            GroupPhase::ListingDecisions,
            GroupCallScope::ListDecisions {
                expected_author: GroupMemberId::new(ME),
            },
        ),
        "ballot" => (
            GroupCallPurpose::Ballot { ballot_revision: 5 },
            GroupPhase::Voting,
            GroupCallScope::Ballot {
                decisions: vec![draft("d1", &["o1", "o2"]), draft("d2", &["o3", "o4", "o5"])],
            },
        ),
        "plan" => (
            GroupCallPurpose::Draft { plan_version: 2 },
            GroupPhase::Drafting,
            GroupCallScope::Draft {
                expected_author: GroupMemberId::new(ME),
                resolved_decisions: decisions(&["d1", "d2"]),
            },
        ),
        "audit" => (
            GroupCallPurpose::Audit { plan_version: 2 },
            GroupPhase::Auditing,
            GroupCallScope::Audit {
                plan_sha256: PLAN_SHA.to_string(),
                known_decisions: decisions(&["d1", "d2"]),
            },
        ),
        "arbitrate" => (
            GroupCallPurpose::Arbitrate {},
            GroupPhase::UserResolving,
            GroupCallScope::Arbitrate {
                expected_author: GroupMemberId::new(ME),
                open_decisions: vec![draft("d1", &["o1", "o2"]), draft("d2", &["o3", "o4", "o5"])],
            },
        ),
        "converge" => (
            GroupCallPurpose::Converge { after_messages: 6 },
            GroupPhase::Discussing,
            GroupCallScope::Converge {
                expected_author: GroupMemberId::new(ME),
            },
        ),
        other => panic!("unknown kind {other}"),
    }
}

/// The purpose kind that offers a tool, and a valid input for it under that kind.
pub fn valid_case(name: &str) -> (&'static str, Value) {
    use serde_json::json;
    match name {
        "RequestFloor" => (
            "floor",
            json!({"tag": "challenge", "importance": 3, "reason": "The cache key is wrong."}),
        ),
        "PassTurn" => ("floor", json!({"reason": "Nothing new."})),
        "PostMessage" => (
            "speak",
            json!({
                "content": "Use a lock",
                "mentions": ["Member C"],
                "questionForUser": true,
                "stanceChange": {"from": "A", "to": "B", "evidence": "tests"},
                "evidence": [{"path": "src/lib.rs", "startLine": 1, "endLine": 40}]
            }),
        ),
        "SubmitProposal" => (
            "proposal",
            json!({"title": "T", "summary": "", "markdown": "# Plan", "assumptions": ["a"], "risks": []}),
        ),
        "SubmitReview" => (
            "review",
            json!({"reviews": [
                {"proposal": "Proposal 3", "strengths": ["s"], "problems": [], "questions": []},
                {"proposal": "Proposal 2"}
            ]}),
        ),
        "ProposeDecisions" => (
            "decisions",
            json!({"decisions": [{"question": "Q?", "options": [
                {"label": "A", "detail": "first"}, {"label": "B"}
            ]}], "agreed": ["shared"]}),
        ),
        "SubmitBallot" => (
            "ballot",
            json!({"votes": [
                {"decision": "d2", "ranking": ["o5", "o3", "o4"], "abstain": false, "reason": "r2"},
                {"decision": "d1", "ranking": [], "abstain": true, "reason": ""}
            ]}),
        ),
        "SubmitPlan" => (
            "plan",
            json!({"conclusion": "c", "actions": [{"step": "s", "verification": "v"}], "markdown": "# Plan", "decisionCoverage": [
                {"decision": "d2", "section": "Decisions"}, {"decision": "d1", "section": "Scope"}
            ]}),
        ),
        "SubmitAudit" => (
            "audit",
            json!({"faithful": false, "issues": [
                {"decision": "d1", "problem": "Minority view dropped."},
                {"problem": "Baseline not mentioned."}
            ]}),
        ),
        "SubmitConvergence" => (
            "converge",
            json!({"close": true, "reason": "Positions are clear; the vote can settle the rest."}),
        ),
        "SubmitArbitration" => (
            "arbitrate",
            json!({"resolutions": [
                {"decision": "d2", "chosen": "o4", "rationale": "Safer rollback."},
                {"decision": "d1", "chosen": "o1", "rationale": "Matches the correction."}
            ]}),
        ),
        other => panic!("unknown tool {other}"),
    }
}

pub fn request_for(fork: &Fork, kind: &str) -> GroupCallToolsRequest {
    let (purpose, phase, scope) = purpose_and_scope(kind);
    GroupCallToolsRequest {
        fork_session_id: fork.session_id(),
        room_id: GroupRoomId::new("room-1"),
        call_id: GroupCallId::new(format!("call-{kind}")),
        member_id: GroupMemberId::new(ME),
        purpose,
        snapshot: snapshot(phase),
        policy: policy(),
        scope,
    }
}

pub fn tools_for(fork: &Fork, kind: &str) -> GroupCallTools {
    GroupCallTools::new(request_for(fork, kind)).unwrap()
}

pub fn tool(tools: &GroupCallTools, name: &str) -> Arc<dyn Tool> {
    tools
        .tools()
        .iter()
        .find(|tool| tool.name() == name)
        .cloned()
        .unwrap_or_else(|| panic!("{name} is not offered"))
}

pub async fn call(
    tools: &GroupCallTools,
    name: &str,
    input: Value,
    fork: &Fork,
) -> Result<ToolOutput, ToolError> {
    tool(tools, name).call(input, &fork.ctx).await
}

pub fn text(output: &ToolOutput) -> String {
    output
        .content
        .iter()
        .filter_map(|block| match block {
            ContentBlock::Text { text } => Some(text.as_str()),
            _ => None,
        })
        .collect()
}

pub fn invalid_text(result: Result<ToolOutput, ToolError>) -> String {
    match result {
        Err(ToolError::InvalidInput(message)) => message,
        Err(other) => panic!("expected InvalidInput, got {other}"),
        Ok(output) => panic!("expected an error, got {:?}", text(&output)),
    }
}

pub fn submitted(tools: &GroupCallTools) -> GroupProposedSubmission {
    match tools.handle().close_and_take().unwrap() {
        GroupSlotClosed::Submitted(result) => result,
        other => panic!("expected a submission, got {other:?}"),
    }
}
