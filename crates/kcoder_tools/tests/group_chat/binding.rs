use super::support::*;
use kcoder_tools::group_chat::{
    GroupCallScope, GroupCallTools, GroupSubmissionToolName, GroupToolBindingError,
    GroupVisibleLabel,
};
use kcoder_tools::{
    SubmitMoaPlanTool, Tool, ToolRegistry, core_registry, default_registry, nano_registry,
};
use kcoder_types::group_chat::{
    DecisionId, GroupCallId, GroupCallPurpose, GroupMemberId, GroupPhase, GroupRoomId,
};
use serde_json::json;
use std::sync::Arc;

const KINDS: [(&str, &[&str]); 10] = [
    ("floor", &["RequestFloor", "PassTurn"]),
    ("speak", &["PostMessage", "PassTurn"]),
    ("proposal", &["SubmitProposal"]),
    ("review", &["SubmitReview"]),
    ("decisions", &["ProposeDecisions"]),
    ("ballot", &["SubmitBallot"]),
    ("plan", &["SubmitPlan"]),
    ("audit", &["SubmitAudit"]),
    ("arbitrate", &["SubmitArbitration"]),
    ("converge", &["SubmitConvergence"]),
];

#[test]
fn each_purpose_offers_exactly_its_named_tools_with_fail_closed_flags() {
    let fork = Fork::new();
    let mut seen = Vec::new();
    for (kind, expected) in KINDS {
        let tools = tools_for(&fork, kind);
        assert_eq!(tools.names(), *expected, "{kind}");
        let registry = tools.registry();
        let mut sorted = expected.to_vec();
        sorted.sort_unstable();
        assert_eq!(registry.names(), sorted, "{kind}");
        for tool in tools.tools() {
            assert!(!tool.is_read_only(), "{}", tool.name());
            assert!(!tool.is_concurrency_safe(&json!({})), "{}", tool.name());
            assert!(tool.input_schema_is_stable(), "{}", tool.name());
            assert_eq!(tool.input_schema(), tool.input_schema());
            assert!(tool.description().contains("Only one submission"));
            seen.push(tool.name());
        }
    }
    seen.sort();
    seen.dedup();
    let mut all: Vec<_> = GroupSubmissionToolName::ALL
        .iter()
        .map(|name| name.as_str().to_string())
        .collect();
    all.sort();
    assert_eq!(seen, all);
    assert!(
        GroupSubmissionToolName::for_purpose(&GroupCallPurpose::Summary {}).is_empty(),
        "Summary is not part of this batch"
    );
}

#[test]
fn builtin_registries_are_unchanged_and_never_contain_group_tools() {
    let counts = [
        default_registry().names().len(),
        core_registry().names().len(),
        nano_registry().names().len(),
    ];
    // Matches docs/reference/tool-profiles.md (generated from source) on UnixLike and
    // Windows alike: one platform Shell each.
    assert_eq!(counts, [66, 28, 11]);
    for registry in [default_registry(), core_registry(), nano_registry()] {
        for name in GroupSubmissionToolName::ALL {
            assert!(registry.get(name.as_str()).is_none(), "{name}");
        }
    }
}

#[test]
fn extend_registry_composes_per_call_and_reports_collisions_without_partial_result() {
    let fork = Fork::new();
    let tools = tools_for(&fork, "floor");
    let base = ToolRegistry::new().register(kcoder_tools::FileReadTool);
    let extended = tools.extend_registry(&base).unwrap();
    assert_eq!(extended.names(), ["PassTurn", "RequestFloor", "read"]);
    assert_eq!(base.names(), ["read"], "the base registry is not mutated");

    let other = tools_for(&Fork::new(), "speak");
    let colliding = other.registry();
    let error = tools.extend_registry(&colliding).unwrap_err();
    assert_eq!(error.len(), 1);
    assert_eq!(error[0].name, "PassTurn");

    // Two calls compose independently: each registry holds its own call's tool objects.
    let first = tools.registry().get("PassTurn").unwrap();
    let second = colliding.get("PassTurn").unwrap();
    assert!(!Arc::ptr_eq(&first, &second));
}

fn assert_rejected(
    request: kcoder_tools::group_chat::GroupCallToolsRequest,
    expected: GroupToolBindingError,
) {
    let error = GroupCallTools::new(request).unwrap_err();
    assert_eq!(error, expected);
    assert!(!error.to_string().is_empty());
}

#[test]
fn constructor_rejects_invalid_identity_purpose_phase_and_scope() {
    use GroupToolBindingError as Fault;
    let fork = Fork::new();

    let mut request = request_for(&fork, "floor");
    request.fork_session_id = String::new();
    assert_rejected(request, Fault::InvalidIdentity);
    let mut request = request_for(&fork, "floor");
    request.fork_session_id = " padded".into();
    assert_rejected(request, Fault::InvalidIdentity);
    let mut request = request_for(&fork, "floor");
    request.call_id = GroupCallId::new("");
    assert_rejected(request, Fault::InvalidIdentity);
    let mut request = request_for(&fork, "floor");
    request.member_id = GroupMemberId::new("bad\nid");
    assert_rejected(request, Fault::InvalidIdentity);
    let mut request = request_for(&fork, "floor");
    request.room_id = GroupRoomId::new("");
    assert_rejected(request, Fault::InvalidIdentity);

    let mut request = request_for(&fork, "floor");
    request.purpose = GroupCallPurpose::FloorBid {
        round_sequence: 0,
        bid_generation: 1,
    };
    assert_rejected(request, Fault::InvalidPurpose);
    let mut request = request_for(&fork, "floor");
    request.snapshot.phase_generation = 0;
    assert_rejected(request, Fault::InvalidPurpose);
    let mut request = request_for(&fork, "floor");
    request.policy.max_speech_chars = 0;
    assert_rejected(request, Fault::InvalidPolicy);

    let mut request = request_for(&fork, "floor");
    request.purpose = GroupCallPurpose::Summary {};
    assert_rejected(request, Fault::UnsupportedPurpose);

    let mut request = request_for(&fork, "proposal");
    request.snapshot = snapshot(GroupPhase::Discussing);
    assert_rejected(request, Fault::PhaseMismatch);
    let mut request = request_for(&fork, "floor");
    request.snapshot = snapshot(GroupPhase::Voting);
    assert_rejected(request, Fault::PhaseMismatch);

    let mut request = request_for(&fork, "proposal");
    request.scope = GroupCallScope::FloorBid;
    assert_rejected(request, Fault::ScopeMismatch);
    let mut request = request_for(&fork, "ballot");
    request.scope = purpose_and_scope("plan").2;
    assert_rejected(request, Fault::ScopeMismatch);
}

#[test]
fn author_only_tools_require_the_exact_expected_author() {
    let fork = Fork::new();
    for kind in ["decisions", "plan", "arbitrate", "converge"] {
        let mut request = request_for(&fork, kind);
        request.member_id = GroupMemberId::new("member-b");
        assert_rejected(request, GroupToolBindingError::NotExpectedAuthor);
        let mut request = request_for(&fork, kind);
        match &mut request.scope {
            GroupCallScope::ListDecisions { expected_author }
            | GroupCallScope::Draft {
                expected_author, ..
            }
            | GroupCallScope::Arbitrate {
                expected_author, ..
            }
            | GroupCallScope::Converge { expected_author } => {
                *expected_author = GroupMemberId::new("")
            }
            _ => unreachable!(),
        }
        assert!(matches!(
            GroupCallTools::new(request),
            Err(GroupToolBindingError::InvalidScope(_))
        ));
    }
}

#[test]
fn constructor_rejects_invalid_scope_contents() {
    let fork = Fork::new();
    let invalid = |kind: &str, scope: GroupCallScope| {
        let mut request = request_for(&fork, kind);
        request.scope = scope;
        matches!(
            GroupCallTools::new(request),
            Err(GroupToolBindingError::InvalidScope(_))
        )
    };
    let member = |label: &str, id: &str| GroupVisibleLabel::new(label, GroupMemberId::new(id));
    let proposal = |label: &str, id: &str| GroupVisibleLabel::new(label, GroupCallId::new(id));

    assert!(invalid(
        "speak",
        GroupCallScope::Speak {
            mentionable: vec![member("Member B", "b"), member("Member B", "c")]
        }
    ));
    assert!(invalid(
        "speak",
        GroupCallScope::Speak {
            mentionable: vec![member("Member B", "b"), member("Member C", "b")]
        }
    ));
    assert!(invalid(
        "speak",
        GroupCallScope::Speak {
            mentionable: vec![member(" Member B", "b")]
        }
    ));
    assert!(invalid(
        "review",
        GroupCallScope::Review {
            eligible: Vec::new(),
            own: None
        }
    ));
    assert!(invalid(
        "review",
        GroupCallScope::Review {
            eligible: vec![proposal("Proposal 1", "p1")],
            own: Some(proposal("Proposal 1", "own"))
        }
    ));
    assert!(invalid(
        "review",
        GroupCallScope::Review {
            eligible: vec![proposal("Proposal 2", "p1")],
            own: Some(proposal("Proposal 1", "p1"))
        }
    ));
    assert!(invalid(
        "ballot",
        GroupCallScope::Ballot {
            decisions: Vec::new()
        }
    ));
    assert!(invalid(
        "ballot",
        GroupCallScope::Ballot {
            decisions: vec![draft("d1", &["o1"])]
        }
    ));
    assert!(invalid(
        "ballot",
        GroupCallScope::Ballot {
            decisions: vec![draft("d1", &["o1", "o2"]), draft("d1", &["o3", "o4"])]
        }
    ));
    assert!(invalid(
        "plan",
        GroupCallScope::Draft {
            expected_author: GroupMemberId::new(ME),
            resolved_decisions: vec![DecisionId::new("d1"), DecisionId::new("d1")]
        }
    ));
    assert!(invalid(
        "audit",
        GroupCallScope::Audit {
            plan_sha256: "ABC".into(),
            known_decisions: Vec::new()
        }
    ));
    // An empty mention map and an empty resolved set are valid scopes.
    let mut request = request_for(&fork, "speak");
    request.scope = GroupCallScope::Speak {
        mentionable: Vec::new(),
    };
    assert!(GroupCallTools::new(request).is_ok());
}

fn option_ids(count: usize) -> Vec<String> {
    (0..count).map(|index| format!("o{index}")).collect()
}

fn wide_draft(decision: &str, options: usize) -> kcoder_types::group_chat::DecisionDraft {
    let ids = option_ids(options);
    let refs: Vec<&str> = ids.iter().map(String::as_str).collect();
    draft(decision, &refs)
}

fn with_scope(
    fork: &Fork,
    kind: &str,
    scope: GroupCallScope,
) -> Result<GroupCallTools, GroupToolBindingError> {
    let mut request = request_for(fork, kind);
    request.scope = scope;
    GroupCallTools::new(request)
}

fn too_large(result: Result<GroupCallTools, GroupToolBindingError>) {
    let error = result.unwrap_err();
    assert!(
        matches!(error, GroupToolBindingError::ScopeTooLarge(_)),
        "{error:?}"
    );
    assert!(error.to_string().contains("at most 64"), "{error}");
}

#[tokio::test]
async fn ballot_scopes_up_to_the_list_limit_admit_a_complete_ballot() {
    let fork = Fork::new();
    // 64 decisions: every one must be voted, and 64 votes fit `votes`.
    let drafts: Vec<_> = (0..64).map(|i| wide_draft(&format!("d{i}"), 2)).collect();
    assert!(drafts.iter().all(|draft| draft.validate_shape().is_ok()));
    let tools = with_scope(
        &fork,
        "ballot",
        GroupCallScope::Ballot {
            decisions: drafts.clone(),
        },
    )
    .unwrap();
    let votes: Vec<_> = (0..64)
        .map(|i| json!({"decision": format!("d{i}"), "ranking": ["o1", "o0"], "abstain": false, "reason": "r"}))
        .collect();
    call(&tools, "SubmitBallot", json!({"votes": votes}), &fork)
        .await
        .unwrap();
    let mut over = drafts;
    over.push(wide_draft("d64", 2));
    assert!(
        over.iter().all(|draft| draft.validate_shape().is_ok()),
        "Types-valid host data"
    );
    too_large(with_scope(
        &fork,
        "ballot",
        GroupCallScope::Ballot { decisions: over },
    ));

    // 64 options: a complete ranking (not only abstention) fits `ranking`.
    let tools = with_scope(
        &fork,
        "ballot",
        GroupCallScope::Ballot {
            decisions: vec![wide_draft("d1", 64)],
        },
    )
    .unwrap();
    let mut ranking = option_ids(64);
    ranking.reverse();
    call(
        &tools,
        "SubmitBallot",
        json!({"votes": [{"decision": "d1", "ranking": ranking, "abstain": false, "reason": "r"}]}),
        &fork,
    )
    .await
    .unwrap();
    let wide = wide_draft("d1", 65);
    assert!(wide.validate_shape().is_ok(), "Types-valid host data");
    too_large(with_scope(
        &fork,
        "ballot",
        GroupCallScope::Ballot {
            decisions: vec![wide],
        },
    ));
}

#[tokio::test]
async fn plan_review_and_mention_scopes_are_bounded_by_complete_coverage() {
    let fork = Fork::new();
    let ids: Vec<_> = (0..65).map(|i| format!("d{i}")).collect();
    let resolved = |count: usize| {
        ids[..count]
            .iter()
            .map(|id| DecisionId::new(id.clone()))
            .collect::<Vec<_>>()
    };
    let draft_scope = |count: usize| GroupCallScope::Draft {
        expected_author: GroupMemberId::new(ME),
        resolved_decisions: resolved(count),
    };
    let tools = with_scope(&fork, "plan", draft_scope(64)).unwrap();
    let coverage: Vec<_> = ids[..64]
        .iter()
        .map(|id| json!({"decision": id, "section": "S"}))
        .collect();
    call(
        &tools,
        "SubmitPlan",
        json!({"conclusion": "c", "actions": [{"step": "s", "verification": "v"}], "markdown": "m", "decisionCoverage": coverage}),
        &fork,
    )
    .await
    .unwrap();
    too_large(with_scope(&fork, "plan", draft_scope(65)));

    let eligible = |count: usize| {
        (0..count)
            .map(|i| {
                GroupVisibleLabel::new(format!("Proposal {i}"), GroupCallId::new(format!("p{i}")))
            })
            .collect::<Vec<_>>()
    };
    let tools = with_scope(
        &fork,
        "review",
        GroupCallScope::Review {
            eligible: eligible(64),
            own: None,
        },
    )
    .unwrap();
    let reviews: Vec<_> = (0..64)
        .map(|i| json!({"proposal": format!("Proposal {i}")}))
        .collect();
    call(&tools, "SubmitReview", json!({"reviews": reviews}), &fork)
        .await
        .unwrap();
    too_large(with_scope(
        &fork,
        "review",
        GroupCallScope::Review {
            eligible: eligible(65),
            own: None,
        },
    ));

    let mentionable: Vec<_> = (0..65)
        .map(|i| GroupVisibleLabel::new(format!("Member {i}"), GroupMemberId::new(format!("m{i}"))))
        .collect();
    too_large(with_scope(
        &fork,
        "speak",
        GroupCallScope::Speak { mentionable },
    ));

    // An audit names only the decisions it has issues with, so its known set is not capped.
    let tools = with_scope(
        &fork,
        "audit",
        GroupCallScope::Audit {
            plan_sha256: PLAN_SHA.to_string(),
            known_decisions: (0..200).map(|i| DecisionId::new(format!("d{i}"))).collect(),
        },
    )
    .unwrap();
    call(
        &tools,
        "SubmitAudit",
        json!({"faithful": false, "issues": [{"decision": "d199", "problem": "p"}]}),
        &fork,
    )
    .await
    .unwrap();
}

#[test]
fn binding_exposes_fixed_identity_and_debug_is_redacted() {
    let fork = Fork::new();
    let tools = tools_for(&fork, "review");
    let binding = tools.handle().binding();
    assert_eq!(binding.fork_session_id(), fork.session_id());
    assert_eq!(binding.call_id().as_str(), "call-review");
    assert_eq!(binding.member_id().as_str(), ME);
    assert_eq!(binding.room_id().as_str(), "room-1");
    assert_eq!(binding.purpose(), &GroupCallPurpose::Review {});
    assert_eq!(binding.snapshot().phase, GroupPhase::Reviewing);
    let debug = format!("{tools:?} {:?} {binding:?}", tools.handle());
    for private in ["Proposal 2", "call-p2", &fork.session_id()] {
        assert!(!debug.contains(private), "{debug}");
    }
}

#[test]
fn ordinary_moa_submission_semantics_are_unchanged() {
    let (draft, slot) = SubmitMoaPlanTool::draft();
    assert_eq!(draft.name(), "SubmitMoaDraft");
    assert!(!slot.is_submitted());
    let (final_plan, _) = SubmitMoaPlanTool::final_plan();
    assert_eq!(final_plan.name(), "SubmitMoaFinal");
}
