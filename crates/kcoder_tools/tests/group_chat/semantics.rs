//! Semantic acceptance and rejection for every tool, through the real `Tool::call`.
use super::support::*;
use kcoder_tools::group_chat::{GroupProposedContent, GroupSubmissionToolName};
use kcoder_types::group_chat::{BallotChoice, BidTag, DecisionOptionId, GroupMemberId};
use serde_json::{Value, json};

async fn accept(kind: &str, name: &str, input: Value) -> GroupProposedContent {
    let fork = Fork::new();
    let tools = tools_for(&fork, kind);
    let output = call(&tools, name, input, &fork).await.unwrap();
    let ack = text(&output);
    assert!(ack.contains("private in-memory slot"), "{ack}");
    assert!(ack.contains("not published or saved"), "{ack}");
    let result = submitted(&tools);
    assert_eq!(result.tool().as_str(), name);
    assert_eq!(result.tool_use_id(), Some("tool-use-1"));
    assert_eq!(result.binding().call_id().as_str(), format!("call-{kind}"));
    result.into_content()
}

async fn reject(kind: &str, name: &str, input: Value) -> String {
    let fork = Fork::new();
    let tools = tools_for(&fork, kind);
    invalid_text(call(&tools, name, input, &fork).await)
}

#[tokio::test]
async fn every_tool_accepts_its_canonical_valid_input() {
    for name in GroupSubmissionToolName::ALL {
        let (kind, input) = valid_case(name.as_str());
        accept(kind, name.as_str(), input).await;
    }
}

#[tokio::test]
async fn request_floor_and_pass_turn() {
    let GroupProposedContent::FloorRequest(bid) = accept(
        "floor",
        "RequestFloor",
        json!({"tag": "object", "importance": 5, "reason": "Data loss risk."}),
    )
    .await
    else {
        panic!("floor request")
    };
    assert_eq!((bid.tag, bid.importance), (BidTag::Object, 5));
    let message = reject(
        "floor",
        "RequestFloor",
        json!({"tag": "add", "importance": 1, "reason": "  "}),
    )
    .await;
    assert!(
        message.contains("`reason` must not be empty or blank"),
        "{message}"
    );

    for (kind, input, expected) in [
        ("floor", json!({}), None),
        ("speak", json!({"reason": "   "}), None),
        ("speak", json!({"reason": null}), None),
        ("floor", json!({"reason": "covered"}), Some("covered")),
    ] {
        let GroupProposedContent::Pass(pass) = accept(kind, "PassTurn", input).await else {
            panic!("pass")
        };
        assert_eq!(pass.reason.as_deref(), expected);
    }
}

#[tokio::test]
async fn post_message_resolves_aliases_and_bounds_unicode_content() {
    let GroupProposedContent::Message(message) = accept(
        "speak",
        "PostMessage",
        json!({"content": "界".repeat(10), "mentions": ["Member C", "Member B"]}),
    )
    .await
    else {
        panic!("message")
    };
    assert_eq!(message.content.chars().count(), 10);
    assert_eq!(
        message.mentions,
        [
            GroupMemberId::new("member-c"),
            GroupMemberId::new("member-b")
        ]
    );
    assert!(!message.question_for_user);
    assert!(message.evidence.is_empty() && message.stance_change.is_none());

    // Ten scalars pass; eleven do not, whatever their byte length.
    let over = reject("speak", "PostMessage", json!({"content": "😀".repeat(11)})).await;
    assert!(
        over.contains("`content` has 11 characters; shorten it to at most 10"),
        "{over}"
    );
    // Evidence is not part of the content limit.
    accept(
        "speak",
        "PostMessage",
        json!({"content": "0123456789", "evidence": [
            {"path": "a.rs", "startLine": 1, "endLine": 1},
            {"path": "b.rs", "startLine": 2, "endLine": 41},
            {"path": "c.rs", "startLine": 1, "endLine": 1},
            {"path": "d.rs", "startLine": 1, "endLine": 1},
            {"path": "e.rs", "startLine": 1, "endLine": 1}
        ]}),
    )
    .await;

    for (input, expected) in [
        (
            json!({"content": " \n "}),
            "`content` must not be empty or blank",
        ),
        (
            json!({"content": "x", "mentions": ["member b"]}),
            "`mentions[0]` is not an exact member alias; use one of: Member B, Member C",
        ),
        (
            json!({"content": "x", "mentions": ["Claude Opus"]}),
            "`mentions[0]` is not an exact member alias",
        ),
        (
            json!({"content": "x", "mentions": ["Member B", "Member B"]}),
            "`mentions[1]` repeats an earlier mention",
        ),
        (
            json!({"content": "x", "stanceChange": {"from": "a", "to": "b", "evidence": " "}}),
            "`stanceChange.evidence` must not be empty or blank",
        ),
        (
            json!({"content": "x", "stanceChange": {"from": "", "to": "b", "evidence": "e"}}),
            "`stanceChange.from` must not be empty or blank",
        ),
        (
            json!({"content": "x", "evidence": [{"path": "a", "startLine": 5, "endLine": 4}]}),
            "`evidence[0].endLine` must be greater than or equal to startLine",
        ),
        (
            json!({"content": "x", "evidence": [{"path": "a", "startLine": 1, "endLine": 41}]}),
            "`evidence[0].endLine` covers more than 40 lines",
        ),
        (
            json!({"content": "x", "evidence": [{"path": " ", "startLine": 1, "endLine": 1}]}),
            "`evidence[0].path` must be a non-empty single-line workspace path",
        ),
        (
            json!({"content": "x", "evidence": [{"path": "a\nb", "startLine": 1, "endLine": 1}]}),
            "`evidence[0].path` must be a non-empty single-line workspace path",
        ),
    ] {
        let message = reject("speak", "PostMessage", input).await;
        assert!(message.contains(expected), "{message}");
        assert!(!message.contains("Claude Opus"), "{message}");
    }

    // With no mentionable alias, every mention is refused.
    let fork = Fork::new();
    let mut request = request_for(&fork, "speak");
    request.scope = kcoder_tools::group_chat::GroupCallScope::Speak {
        mentionable: Vec::new(),
    };
    let tools = kcoder_tools::group_chat::GroupCallTools::new(request).unwrap();
    let message = invalid_text(
        call(
            &tools,
            "PostMessage",
            json!({"content": "x", "mentions": ["Member B"]}),
            &fork,
        )
        .await,
    );
    assert!(
        message.contains("send an empty mentions array"),
        "{message}"
    );
}

#[tokio::test]
async fn submit_proposal_checks_text_and_policy_limit() {
    let GroupProposedContent::Proposal(proposal) = accept(
        "proposal",
        "SubmitProposal",
        json!({"title": "T", "summary": "S", "markdown": "é".repeat(12), "assumptions": [], "risks": ["r"]}),
    )
    .await
    else {
        panic!("proposal")
    };
    assert_eq!(proposal.risks, ["r"]);
    for (input, expected) in [
        (
            json!({"title": " ", "summary": "", "markdown": "m", "assumptions": [], "risks": []}),
            "`title` must not be empty",
        ),
        (
            json!({"title": "t", "summary": "", "markdown": "\t", "assumptions": [], "risks": []}),
            "`markdown` must not be empty",
        ),
        (
            json!({"title": "t", "summary": "", "markdown": "é".repeat(13), "assumptions": [], "risks": []}),
            "`markdown` has 13 characters; shorten it to at most 12",
        ),
        (
            json!({"title": "t", "summary": "", "markdown": "m", "assumptions": ["ok", ""], "risks": []}),
            "`assumptions[1]` must not be empty",
        ),
        (
            json!({"title": "x".repeat(8_001), "summary": "", "markdown": "m", "assumptions": [], "risks": []}),
            "`title` has 8001 characters; shorten it to at most 8000",
        ),
    ] {
        let message = reject("proposal", "SubmitProposal", input).await;
        assert!(message.contains(expected), "{message}");
    }
}

#[tokio::test]
async fn submit_review_requires_every_other_listed_proposal_exactly_once() {
    let GroupProposedContent::Review(review) =
        accept("review", "SubmitReview", valid_case("SubmitReview").1).await
    else {
        panic!("review")
    };
    let targets: Vec<_> = review
        .reviews
        .iter()
        .map(|item| item.proposal_call_id.as_str())
        .collect();
    assert_eq!(targets, ["call-p3", "call-p2"]);
    assert!(review.reviews[1].strengths.is_empty());

    for (input, expected) in [
        (
            json!({"reviews": [{"proposal": "Proposal 1"}, {"proposal": "Proposal 3"}]}),
            "`reviews[0].proposal` must be one of: Proposal 2, Proposal 3",
        ),
        (
            json!({"reviews": [{"proposal": "proposal 2"}, {"proposal": "Proposal 3"}]}),
            "`reviews[0].proposal` must be one of: Proposal 2, Proposal 3",
        ),
        (
            json!({"reviews": [{"proposal": "Proposal 2"}, {"proposal": "Proposal 2"}]}),
            "`reviews[1].proposal` repeats a proposal",
        ),
        (
            json!({"reviews": [{"proposal": "Proposal 2"}]}),
            "`reviews` must contain at least 2 items",
        ),
        (json!({"reviews": []}), "must contain at least 2 items"),
        (
            json!({"reviews": [{"proposal": "Proposal 2", "problems": [" "]}, {"proposal": "Proposal 3"}]}),
            "`reviews[0].problems[0]` must not be empty",
        ),
    ] {
        let message = reject("review", "SubmitReview", input).await;
        assert!(message.contains(expected), "{message}");
    }
}

#[tokio::test]
async fn propose_decisions_has_no_model_identities_and_allows_full_agreement() {
    let GroupProposedContent::Decisions(list) = accept(
        "decisions",
        "ProposeDecisions",
        valid_case("ProposeDecisions").1,
    )
    .await
    else {
        panic!("decisions")
    };
    assert_eq!(list.decisions[0].options[1].detail, "");
    assert_eq!(list.agreed, ["shared"]);
    let GroupProposedContent::Decisions(agreed) =
        accept("decisions", "ProposeDecisions", json!({"decisions": []})).await
    else {
        panic!("agreement")
    };
    assert!(agreed.decisions.is_empty() && agreed.agreed.is_empty());

    let option = |label: &str| json!({"label": label});
    for (input, expected) in [
        (
            json!({"decisions": [{"question": " ", "options": [option("a"), option("b")]}]}),
            "`decisions[0].question` must not be empty",
        ),
        (
            json!({"decisions": [{"question": "q", "options": [option("a"), option(" ")]}]}),
            "`decisions[0].options[1].label` must not be empty",
        ),
        (
            json!({"decisions": [{"question": "q", "options": [option("Same"), option(" Same ")]}]}),
            "`decisions[0].options[1].label` repeats another option label",
        ),
        (
            json!({"decisions": [], "agreed": [""]}),
            "`agreed[0]` must not be empty",
        ),
    ] {
        let message = reject("decisions", "ProposeDecisions", input).await;
        assert!(message.contains(expected), "{message}");
    }
}

fn vote(decision: &str, ranking: &[&str], abstain: bool, reason: &str) -> Value {
    json!({"decision": decision, "ranking": ranking, "abstain": abstain, "reason": reason})
}

#[tokio::test]
async fn submit_ballot_accepts_every_full_permutation_in_frozen_order() {
    let options = ["o3", "o4", "o5"];
    let permutations = [
        [0, 1, 2],
        [0, 2, 1],
        [1, 0, 2],
        [1, 2, 0],
        [2, 0, 1],
        [2, 1, 0],
    ];
    for order in permutations {
        let ranking: Vec<_> = order.iter().map(|index| options[*index]).collect();
        let GroupProposedContent::Ballots(ballots) = accept(
            "ballot",
            "SubmitBallot",
            json!({"votes": [vote("d2", &ranking, false, "why"), vote("d1", &["o2", "o1"], false, "because")]}),
        )
        .await
        else {
            panic!("ballot")
        };
        let ballots = ballots.ballots;
        assert_eq!(ballots.len(), 2);
        assert_eq!(ballots[0].decision_id.as_str(), "d1", "frozen order");
        assert_eq!(ballots[1].decision_id.as_str(), "d2");
        for ballot in &ballots {
            assert_eq!(ballot.member_id.as_str(), ME);
            assert_eq!((ballot.option_revision, ballot.ballot_revision), (3, 5));
            assert!(ballot.validate_shape().is_ok());
        }
        let expected: Vec<_> = ranking
            .iter()
            .map(|id| DecisionOptionId::new(*id))
            .collect();
        assert!(ballots[1].choice == BallotChoice::Ranked { ranking: expected });
    }
    let GroupProposedContent::Ballots(abstained) = accept(
        "ballot",
        "SubmitBallot",
        json!({"votes": [vote("d1", &[], true, ""), vote("d2", &[], true, "unsure")]}),
    )
    .await
    else {
        panic!("abstain")
    };
    assert!(
        abstained
            .ballots
            .iter()
            .all(|ballot| ballot.choice == BallotChoice::Abstain {})
    );
    assert_eq!(abstained.ballots[1].reason, "unsure");
}

#[tokio::test]
async fn submit_ballot_rejects_partial_implicit_or_unknown_votes_without_leaking_them() {
    const REASON: &str = "my-private-reason";
    let full_d2 = vote("d2", &["o3", "o4", "o5"], false, REASON);
    for (votes, expected) in [
        (
            json!([full_d2.clone()]),
            "`votes` must contain one vote for every decision (abstain explicitly if unsure); add: d1",
        ),
        (json!([]), "add: d1, d2"),
        (
            json!([vote("d9", &[], true, ""), full_d2.clone()]),
            "`votes[0].decision` is not a decision on this ballot; use one of: d1, d2",
        ),
        (
            json!([
                vote("d1", &[], true, ""),
                vote("d1", &[], true, ""),
                full_d2.clone()
            ]),
            "`votes[1].decision` repeats a decision",
        ),
        (
            json!([vote("d1", &["o1"], true, ""), full_d2.clone()]),
            "`votes[0].ranking` must be an empty array when abstain is true",
        ),
        (
            json!([vote("d1", &[], false, REASON), full_d2.clone()]),
            "`votes[0].ranking` must rank every option of this decision exactly once: o1, o2",
        ),
        (
            json!([vote("d1", &["o2"], false, REASON), full_d2.clone()]),
            "`votes[0].ranking` must rank every option of this decision exactly once: o1, o2",
        ),
        (
            json!([vote("d1", &["o2", "o2"], false, REASON), full_d2.clone()]),
            "`votes[0].ranking` must rank every option",
        ),
        (
            json!([
                vote("d1", &["o2", "o1", "o1"], false, REASON),
                full_d2.clone()
            ]),
            "`votes[0].ranking` must rank every option",
        ),
        (
            json!([vote("d1", &["o2", "o3"], false, REASON), full_d2.clone()]),
            "`votes[0].ranking[1]` is not an option of this decision; options: o1, o2",
        ),
        (
            json!([vote("d1", &["o2", "o1"], false, "  "), full_d2.clone()]),
            "`votes[0].reason` must not be empty or blank",
        ),
    ] {
        let fork = Fork::new();
        let tools = tools_for(&fork, "ballot");
        let result = call(&tools, "SubmitBallot", json!({"votes": votes}), &fork).await;
        let message = invalid_text(result);
        assert!(message.contains(expected), "{message}");
        assert!(!message.contains(REASON), "{message}");
        let debug = format!("{:?} {:?}", tools.handle(), tools.handle().status());
        assert!(!debug.contains(REASON) && !debug.contains("o3"), "{debug}");
    }
}

#[tokio::test]
async fn ballot_results_never_show_choices_or_reasons_in_debug_or_acknowledgement() {
    let fork = Fork::new();
    let tools = tools_for(&fork, "ballot");
    let input = json!({"votes": [
        vote("d1", &["o2", "o1"], false, "secret-reason-1"),
        vote("d2", &["o5", "o4", "o3"], false, "secret-reason-2")
    ]});
    let output = call(&tools, "SubmitBallot", input, &fork).await.unwrap();
    let ack = text(&output);
    let result = submitted(&tools);
    let debug = format!("{result:?} {:?} {:?}", result.content(), result.binding());
    for private in ["secret-reason", "o5", "o2", "Ranked"] {
        assert!(!ack.contains(private), "{ack}");
        assert!(!debug.contains(private), "{debug}");
    }
}

#[tokio::test]
async fn submit_plan_requires_exact_coverage_of_resolved_decisions() {
    let GroupProposedContent::Plan(plan) =
        accept("plan", "SubmitPlan", valid_case("SubmitPlan").1).await
    else {
        panic!("plan")
    };
    let covered: Vec<_> = plan
        .decision_coverage
        .iter()
        .map(|item| item.decision_id.as_str())
        .collect();
    assert_eq!(covered, ["d2", "d1"]);
    assert_eq!(plan.conclusion, "c");
    assert_eq!(plan.actions.len(), 1);
    assert_eq!(plan.actions[0].verification, "v");

    let entry = |decision: &str| json!({"decision": decision, "section": "S"});
    for (input, expected) in [
        (
            json!({"conclusion": "c", "actions": [{"step": "s", "verification": "v"}], "markdown": " ", "decisionCoverage": [entry("d1"), entry("d2")]}),
            "`markdown` must not be empty",
        ),
        (
            json!({"conclusion": "c", "actions": [{"step": "s", "verification": "v"}], "markdown": "m", "decisionCoverage": [entry("d1")]}),
            "`decisionCoverage` must cover every resolved decision once; add: d2",
        ),
        (
            json!({"conclusion": "c", "actions": [{"step": "s", "verification": "v"}], "markdown": "m", "decisionCoverage": []}),
            "add: d1, d2",
        ),
        (
            json!({"conclusion": "c", "actions": [{"step": "s", "verification": "v"}], "markdown": "m", "decisionCoverage": [entry("d1"), entry("d1"), entry("d2")]}),
            "`decisionCoverage[1].decision` repeats a decision",
        ),
        (
            json!({"conclusion": "c", "actions": [{"step": "s", "verification": "v"}], "markdown": "m", "decisionCoverage": [entry("d3"), entry("d1"), entry("d2")]}),
            "`decisionCoverage[0].decision` is not a resolved decision; use one of: d1, d2",
        ),
        (
            json!({"conclusion": "c", "actions": [{"step": "s", "verification": "v"}], "markdown": "m", "decisionCoverage": [{"decision": "d1", "section": ""}, entry("d2")]}),
            "`decisionCoverage[0].section` must not be empty",
        ),
        (
            json!({"conclusion": "c", "actions": [{"step": "s", "verification": "v"}], "markdown": "x".repeat(131_073), "decisionCoverage": [entry("d1"), entry("d2")]}),
            "`markdown` has 131073 characters; shorten it to at most 131072",
        ),
        // The host must conclude and give at least one verifiable step.
        (
            json!({"conclusion": " ", "actions": [{"step": "s", "verification": "v"}], "markdown": "m", "decisionCoverage": [entry("d1"), entry("d2")]}),
            "`conclusion` must not be empty",
        ),
        (
            json!({"conclusion": "c", "actions": [{"step": "s", "verification": ""}], "markdown": "m", "decisionCoverage": [entry("d1"), entry("d2")]}),
            "`actions[0].verification` must not be empty",
        ),
    ] {
        let message = reject("plan", "SubmitPlan", input).await;
        assert!(message.contains(expected), "{message}");
    }
    // The plan limit is its own: far above the speech and proposal limits.
    accept(
        "plan",
        "SubmitPlan",
        json!({"conclusion": "c", "actions": [{"step": "s", "verification": "v"}], "markdown": "x".repeat(131_072), "decisionCoverage": [entry("d1"), entry("d2")]}),
    )
    .await;

    // No resolved decision: only empty coverage is valid.
    let fork = Fork::new();
    let mut request = request_for(&fork, "plan");
    request.scope = kcoder_tools::group_chat::GroupCallScope::Draft {
        expected_author: GroupMemberId::new(ME),
        resolved_decisions: Vec::new(),
    };
    let tools = kcoder_tools::group_chat::GroupCallTools::new(request).unwrap();
    let message = invalid_text(
        call(
            &tools,
            "SubmitPlan",
            json!({"conclusion": "c", "actions": [{"step": "s", "verification": "v"}], "markdown": "m", "decisionCoverage": [entry("d1")]}),
            &fork,
        )
        .await,
    );
    assert!(
        message.contains("none is resolved, so send an empty decisionCoverage array"),
        "{message}"
    );
    call(
        &tools,
        "SubmitPlan",
        json!({"conclusion": "An observed record is not a theoretical maximum.", "actions": [], "markdown": "The cited record answers the question. The upper limit remains uncertain.", "decisionCoverage": []}),
        &fork,
    )
    .await
    .unwrap();
}

#[tokio::test]
async fn submit_audit_binds_the_host_plan_identity_and_keeps_every_issue() {
    let GroupProposedContent::Audit(report) =
        accept("audit", "SubmitAudit", valid_case("SubmitAudit").1).await
    else {
        panic!("audit")
    };
    assert_eq!(
        (report.plan_version, report.plan_sha256.as_str()),
        (2, PLAN_SHA)
    );
    assert!(!report.faithful);
    assert_eq!(report.issues.len(), 2);
    assert_eq!(
        report.issues[0].decision_id.as_ref().unwrap().as_str(),
        "d1"
    );
    assert!(report.issues[1].decision_id.is_none(), "untied issue");
    assert!(report.validate_shape().is_ok());

    let GroupProposedContent::Audit(faithful) = accept(
        "audit",
        "SubmitAudit",
        json!({"faithful": true, "issues": []}),
    )
    .await
    else {
        panic!("faithful")
    };
    assert!(faithful.faithful && faithful.issues.is_empty());

    for (input, expected) in [
        (
            json!({"faithful": true, "issues": [{"problem": "p"}]}),
            "`faithful` must be false when issues are reported",
        ),
        (
            json!({"faithful": false, "issues": []}),
            "`issues` must list at least one problem",
        ),
        (
            json!({"faithful": false, "issues": [{"problem": " "}]}),
            "`issues[0].problem` must not be empty",
        ),
        (
            json!({"faithful": false, "issues": [{"decision": "d7", "problem": "p"}]}),
            "`issues[0].decision` is not a decision of this plan; use one of: d1, d2, or omit it",
        ),
    ] {
        let message = reject("audit", "SubmitAudit", input).await;
        assert!(message.contains(expected), "{message}");
    }
}

#[tokio::test]
async fn submit_arbitration_settles_every_open_decision_at_its_revision() {
    let (kind, valid) = valid_case("SubmitArbitration");
    let GroupProposedContent::Arbitration(arbitration) =
        accept(kind, "SubmitArbitration", valid).await
    else {
        panic!("arbitration")
    };
    // Frozen order, not submission order; the revision comes from the binding.
    let settled: Vec<_> = arbitration
        .resolutions
        .iter()
        .map(|item| {
            (
                item.decision_id.as_str(),
                item.chosen.as_str(),
                item.option_revision,
            )
        })
        .collect();
    assert_eq!(settled, [("d1", "o1", 3), ("d2", "o4", 3)]);

    let missing = reject(
        kind,
        "SubmitArbitration",
        json!({"resolutions": [{"decision": "d1", "chosen": "o1", "rationale": "r"}]}),
    )
    .await;
    assert!(missing.contains("add: d2"), "{missing}");
    let foreign = reject(
        kind,
        "SubmitArbitration",
        json!({"resolutions": [
            {"decision": "d1", "chosen": "o3", "rationale": "r"},
            {"decision": "d2", "chosen": "o4", "rationale": "r"}
        ]}),
    )
    .await;
    assert!(foreign.contains("resolutions[0].chosen"), "{foreign}");
    let blank = reject(
        kind,
        "SubmitArbitration",
        json!({"resolutions": [
            {"decision": "d1", "chosen": "o1", "rationale": " "},
            {"decision": "d2", "chosen": "o4", "rationale": "r"}
        ]}),
    )
    .await;
    assert!(blank.contains("resolutions[0].rationale"), "{blank}");
}

#[tokio::test]
async fn submit_convergence_needs_a_reason_either_way() {
    let (kind, valid) = valid_case("SubmitConvergence");
    let GroupProposedContent::Convergence(convergence) =
        accept(kind, "SubmitConvergence", valid).await
    else {
        panic!("convergence")
    };
    assert!(convergence.close);
    assert!(convergence.reason.starts_with("Positions are clear"));
    let blank = reject(
        kind,
        "SubmitConvergence",
        json!({"close": false, "reason": "  "}),
    )
    .await;
    assert!(blank.contains("reason"), "{blank}");
}
