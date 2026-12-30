//! Exercise model context against validated State folds, with no Provider call.
use GroupCallPurpose as Purpose;
use GroupEvent as Event;
use kcoder_engine::group_chat::context::{GroupContextError, project_member_context};
use kcoder_state::group_chat::*;
use kcoder_types::group_chat::*;
use kcoder_types::{ContentBlock, Message, StudioWorkMode};

#[path = "../../kcoder_state/src/group_chat/projection/tests/fixtures.rs"]
mod fixtures;
use fixtures::*;

fn input(script: &Script, id: &str) -> GroupProjection {
    let watermark = script
        .projection
        .call(&call(id))
        .unwrap()
        .start
        .snapshot
        .input_event_watermark;
    GroupProjection::replay(room_id(), script.rows.iter().take(watermark as usize)).unwrap()
}

fn messages(script: &Script, id: &str) -> Vec<Message> {
    project_member_context(&script.projection, &input(script, id), &call(id), 1_000_000).unwrap()
}

fn text(message: &Message) -> &str {
    let content = match message {
        Message::User { content, .. } | Message::Assistant { content, .. } => content,
    };
    let [ContentBlock::Text { text }] = content.as_slice() else {
        panic!("expected one text block");
    };
    text
}

#[test]
fn parallel_calls_read_the_same_frozen_transcript() {
    let mut script = Script::new();
    script.ok(Event::UserMessage(user_message("before", "initial note")));
    script.phase(GroupPhase::Proposing);
    script.start("first", "m1", Purpose::Proposal {});
    let AcceptedSubmission::Proposal(mut peer_proposal) = proposal() else {
        unreachable!();
    };
    peer_proposal.markdown = "peer-proposal-private-until-review".into();
    script.submit("first", AcceptedSubmission::Proposal(peer_proposal));
    script.ok(Event::UserMessage(user_message(
        "late",
        "late private note",
    )));
    script.start("second", "m2", Purpose::Proposal {});
    let first = messages(&script, "first");
    let second = messages(&script, "second");
    assert_eq!(&first[..first.len() - 1], &second[..second.len() - 1]);
    let rows = second.iter().map(text).collect::<Vec<_>>().join("\n");
    assert!(rows.contains("initial note"));
    assert!(!rows.contains("late private note"));
    assert!(!rows.contains("peer-proposal-private-until-review"));
    assert!(rows.contains("Alias m2"));
    assert!(!rows.contains("Name m2"));
    assert!(!rows.contains("model-m2"));
    assert!(!rows.contains("provider-a"));
    script.end("second", GroupCallOutcome::NoSubmission);
    script.phase(GroupPhase::Reviewing);
    script.start("review", "m2", Purpose::Review {});
    assert!(messages(&script, "review").iter().any(|row| {
        text(row).contains("peer-proposal-private-until-review") && text(row).contains("Alias m1")
    }));
}

#[test]
fn stale_or_foreign_projections_are_refused() {
    let script = full_history();
    let frozen = input(&script, "ballot-1");
    assert_eq!(
        project_member_context(
            &script.projection,
            &script.projection,
            &call("ballot-1"),
            usize::MAX
        ),
        Err(GroupContextError::InputMismatch)
    );
    assert_eq!(
        project_member_context(&script.projection, &frozen, &call("unknown"), usize::MAX),
        Err(GroupContextError::CallMissing)
    );
    let foreign = GroupProjection::new(GroupRoomId::new("foreign"));
    assert_eq!(
        project_member_context(&script.projection, &foreign, &call("ballot-1"), usize::MAX),
        Err(GroupContextError::Incomplete)
    );
}

#[test]
fn ballots_enter_member_context_only_after_reveal() {
    let script = full_history();
    let ballot = messages(&script, "ballot-2");
    assert!(
        ballot
            .iter()
            .any(|row| text(row).contains("\"kind\":\"decision\""))
    );
    assert!(
        !ballot
            .iter()
            .any(|row| text(row).contains("ballots_revealed") || text(row).contains("ref-1"))
    );
    let draft = messages(&script, "draft-1");
    let reveal = draft
        .iter()
        .find(|row| text(row).contains("ballots_revealed"))
        .unwrap();
    assert!(text(reveal).contains("Alias m1"));
    assert!(!text(reveal).contains("ref-1"));
    assert!(!text(reveal).contains("memberId"));
}

#[test]
fn speakers_use_the_correct_role_and_auditors_see_the_pinned_plan() {
    let script = full_history();
    let audit = messages(&script, "audit-1");
    assert!(
        audit
            .iter()
            .any(|row| matches!(row, Message::Assistant { .. })
                && text(row).contains("\"kind\":\"discussion\""))
    );
    assert!(audit.iter().any(|row| text(row).contains("plan_to_audit")));
    let draft = messages(&script, "draft-1");
    assert!(
        draft.iter().any(|row| matches!(row, Message::User { .. })
            && text(row).contains("\"kind\":\"discussion\""))
    );
}

#[test]
fn drafters_and_auditors_check_required_deliverables_and_literal_json() {
    let script = full_history();
    for id in ["draft-1", "audit-1"] {
        let rows = messages(&script, id);
        let requirements = rows
            .iter()
            .map(|message| serde_json::from_str::<serde_json::Value>(text(message)).unwrap())
            .find(|value| value["kind"] == "plan_deliverables")
            .expect("drafting and audit both receive the deliverable requirements");
        let instruction = requirements["instruction"].as_str().unwrap();
        assert!(instruction.contains("valid JSON"));
        assert!(instruction.contains("outer tool arguments"));
        assert!(instruction.contains("missing or malformed deliverables"));
        assert!(instruction.contains("scope of both markdown and actions"));
        assert!(instruction.contains("unrequested operational steps"));
        let scope = requirements["decisionScope"].as_str().unwrap();
        assert!(scope.contains("stated inputs"));
        assert!(scope.contains("stop condition once"));
        assert!(scope.contains("recomputation in the answer"));
        let contract = rows
            .iter()
            .map(|message| serde_json::from_str::<serde_json::Value>(text(message)).unwrap())
            .find(|value| value["kind"] == "plan_decision_contract")
            .unwrap();
        assert!(
            contract["executionGuidance"]
                .as_str()
                .unwrap()
                .starts_with("Only for requested implementation")
        );
        assert!(scope.contains("user or an adopted decision"));
        assert!(scope.contains("same assumptions"));
        let constraints = requirements["constraintCheck"].as_str().unwrap();
        assert!(constraints.contains("obligation, prohibition and authorization"));
        assert!(constraints.contains("creates no restriction"));
        assert!(constraints.contains("report any unsupported rule"));
    }
    assert!(
        messages(&script, "ballot-1")
            .iter()
            .all(|message| !text(message).contains("plan_deliverables"))
    );
}

fn returned_plan() -> Script {
    let mut script = rejected_plan();
    script.ok(Event::PlanVoided(PlanVoided {
        version: 1,
        reason: PlanVoidReason::AuditReturned,
    }));
    let mut next = script.next_phase(GroupPhase::Drafting);
    next.reason = PhaseChangeReason::PlanReturned;
    script.ok(Event::PhaseChanged(next));
    script
}

fn rejected_plan() -> Script {
    let mut script = Script::new();
    script.phase(GroupPhase::UserResolving);
    script.phase(GroupPhase::Drafting);
    script.call(
        "plan-1",
        "m1",
        Purpose::Draft { plan_version: 1 },
        plan_submission(1, 'a'),
    );
    script.phase(GroupPhase::Auditing);
    let mut report = audit_report(1, 'a');
    let AcceptedSubmission::PlanAudited(audit) = &mut report else {
        unreachable!()
    };
    audit.faithful = false;
    audit.issues = vec![PlanAuditIssue {
        decision_id: None,
        problem: "Verify the rollback threshold.".into(),
    }];
    script.call(
        "objection-1",
        "m2",
        Purpose::Audit { plan_version: 1 },
        report,
    );
    script
}

#[test]
fn owner_requested_revision_receives_the_rejected_version_and_anonymous_issues() {
    let mut script = rejected_plan();
    script.phase(GroupPhase::AwaitingFinal);
    let mut next = script.next_phase(GroupPhase::Drafting);
    next.reason = PhaseChangeReason::UserAdvanced;
    script.ok(Event::PhaseChanged(next));
    script.start("owner-retry", "m1", Purpose::Draft { plan_version: 2 });
    let block = messages(&script, "owner-retry")
        .iter()
        .map(|row| serde_json::from_str::<serde_json::Value>(text(row)).unwrap())
        .find(|row| row["kind"] == "plan_revision")
        .unwrap();
    assert_eq!(block["previousVersion"], 1);
    assert_eq!(block["requestedGoal"], script.room().charter.goal);
    assert_eq!(block["decisionCoverage"], serde_json::json!([]));
    assert_eq!(block["conclusion"], PLAN_CONCLUSION);
    assert_eq!(block["audits"][0]["speaker"], "Alias m2");
    assert_eq!(
        block["audits"][0]["report"]["issues"][0]["problem"],
        "Verify the rollback threshold."
    );
    assert!(!block.to_string().contains("objection-1"));
}

#[test]
fn a_plan_revision_receives_the_returned_plan_and_anonymous_audit_at_its_watermark() {
    let mut script = returned_plan();
    script.start("revision", "m1", Purpose::Draft { plan_version: 2 });
    let rows = messages(&script, "revision");
    let block = rows
        .iter()
        .map(|row| serde_json::from_str::<serde_json::Value>(text(row)).unwrap())
        .find(|value| value["kind"] == "plan_revision")
        .expect("a returned plan carries its audit to the host");
    assert_eq!(block["previousVersion"], 1);
    assert_eq!(block["requestedGoal"], script.room().charter.goal);
    assert!(rows.iter().any(|row| {
        let data: serde_json::Value = serde_json::from_str(text(row)).unwrap();
        data["kind"] == "plan_decision_contract" && data["workspaceHostOS"] == std::env::consts::OS
    }));
    assert_eq!(
        rows.iter()
            .filter(|row| {
                let data: serde_json::Value = serde_json::from_str(text(row)).unwrap();
                data["plan"] == SECRET
            })
            .count(),
        1,
        "the next author receives the prior plan only once"
    );
    assert_eq!(block["plan"], SECRET);
    assert_eq!(block["conclusion"], PLAN_CONCLUSION);
    let instruction = block["instruction"].as_str().unwrap();
    assert!(instruction.contains("preserve correct text, numbers, actions and identifiers"));
    assert!(instruction.contains("remove the recap instead of guessing"));
    assert_eq!(block["returnedRevisions"], 1);
    assert_eq!(block["revisionLimit"], 2);
    assert_eq!(block["finalRevision"], false);
    assert_eq!(block["audits"][0]["speaker"], "Alias m2");
    assert_eq!(block["audits"][0]["faithful"], false);
    assert_eq!(
        block["audits"][0]["issues"][0]["problem"],
        "Verify the rollback threshold."
    );
    let encoded = block.to_string();
    for private in [
        "memberId",
        "callId",
        "Name m2",
        "provider-a",
        "model-m2",
        "objection-1",
    ] {
        assert!(
            !encoded.contains(private),
            "the revision must retain anonymous identities"
        );
    }
    script.submit("revision", plan_submission(2, 'b'));
    script.phase(GroupPhase::Auditing);
    let mut later = audit_report(2, 'b');
    let AcceptedSubmission::PlanAudited(audit) = &mut later else {
        unreachable!()
    };
    audit.faithful = false;
    audit.issues = vec![PlanAuditIssue {
        decision_id: None,
        problem: "Future audit outside the frozen input.".into(),
    }];
    script.call(
        "later-objection",
        "m2",
        Purpose::Audit { plan_version: 2 },
        later,
    );
    assert_eq!(
        messages(&script, "revision"),
        rows,
        "late audits do not rewrite a call's context"
    );
}

#[test]
fn a_final_plan_revision_is_explicit_and_a_new_draft_lineage_does_not_reuse_it() {
    let mut script = returned_plan();
    script.call(
        "revision-1",
        "m1",
        Purpose::Draft { plan_version: 2 },
        plan_submission(2, 'b'),
    );
    script.phase(GroupPhase::Auditing);
    let mut report = audit_report(2, 'b');
    let AcceptedSubmission::PlanAudited(audit) = &mut report else {
        unreachable!()
    };
    audit.faithful = false;
    audit.issues = vec![PlanAuditIssue {
        decision_id: None,
        problem: "Verify the rollback threshold.".into(),
    }];
    script.call("audit-2", "m2", Purpose::Audit { plan_version: 2 }, report);
    script.ok(Event::PlanVoided(PlanVoided {
        version: 2,
        reason: PlanVoidReason::AuditReturned,
    }));
    let mut next = script.next_phase(GroupPhase::Drafting);
    next.reason = PhaseChangeReason::PlanReturned;
    script.ok(Event::PhaseChanged(next));
    script.start("last-revision", "m1", Purpose::Draft { plan_version: 3 });
    let rows = messages(&script, "last-revision");
    let block = rows
        .iter()
        .map(|row| serde_json::from_str::<serde_json::Value>(text(row)).unwrap())
        .find(|value| value["kind"] == "plan_revision")
        .unwrap();
    assert_eq!(block["previousVersion"], 2);
    assert_eq!(block["returnedRevisions"], 2);
    assert_eq!(block["finalRevision"], true);
    assert!(
        block["instruction"]
            .as_str()
            .unwrap()
            .contains("unresolved")
    );
    script.end("last-revision", GroupCallOutcome::Cancelled);
    script.phase(GroupPhase::UserResolving);
    script.phase(GroupPhase::Drafting);
    script.start("new-lineage", "m1", Purpose::Draft { plan_version: 3 });
    assert!(
        messages(&script, "new-lineage")
            .iter()
            .all(|row| !text(row).contains("plan_revision"))
    );
}

#[test]
fn a_correction_does_not_restore_the_superseded_plan_or_its_audits() {
    let mut script = returned_plan();
    let room = script.room();
    let mut charter = room.charter.clone();
    charter
        .corrections
        .push("Use the revised recovery objective.".into());
    let revision = room.charter_revision + 1;
    let discussion = GroupPhaseSnapshot {
        phase: GroupPhase::Discussing,
        charter_revision: revision,
        phase_generation: room.phase_generation + 1,
        input_event_watermark: room.last_sequence,
    };
    script.ok(Event::CharterUpdated(CharterUpdated {
        from: GroupPhase::Drafting,
        revised: CharterRevised { revision, charter },
        discussion: Some(discussion),
        voided_ballot_revision: None,
        voided_plan_version: None,
        released_floor: None,
    }));
    script.phase(GroupPhase::UserResolving);
    script.phase(GroupPhase::Drafting);
    script.start("corrected-draft", "m1", Purpose::Draft { plan_version: 2 });
    let rows = messages(&script, "corrected-draft");
    let joined = rows.iter().map(text).collect::<Vec<_>>().join("\n");
    assert!(joined.contains("Use the revised recovery objective."));
    assert!(!joined.contains("plan_revision"));
    assert!(!joined.contains("Verify the rollback threshold."));
}

#[test]
fn limits_fail_without_returning_partial_context() {
    let script = full_history();
    let frozen = input(&script, "draft-1");
    let rows = messages(&script, "draft-1");
    let bytes = rows.iter().map(|row| text(row).len()).sum::<usize>();
    assert_eq!(
        project_member_context(&script.projection, &frozen, &call("draft-1"), bytes),
        Ok(rows)
    );
    assert_eq!(
        project_member_context(&script.projection, &frozen, &call("draft-1"), bytes - 1),
        Err(GroupContextError::InputTooLarge)
    );
    assert_eq!(
        project_member_context(
            &script.projection,
            &input(&script, "summary-1"),
            &call("summary-1"),
            bytes
        ),
        Err(GroupContextError::SharedSummary)
    );
}

#[test]
fn budget_notice_uses_confirmed_aggregate_usage_at_the_call_watermark() {
    let mut script = Script::new();
    script.phase(GroupPhase::Proposing);
    script.start("used", "m1", Purpose::Proposal {});
    let mut settled = script.submitted("used", proposal());
    settled.usage = measured(1_600_000);
    script.ok(Event::CallSettled(settled));
    script.start("frozen-peer", "m2", Purpose::Proposal {});
    assert!(
        messages(&script, "frozen-peer")
            .iter()
            .all(|row| !text(row).contains("budget_warning"))
    );

    script.phase(GroupPhase::Reviewing);
    script.start("new-input", "m2", Purpose::Review {});
    let rows = messages(&script, "new-input");
    let notice = rows
        .iter()
        .map(text)
        .find(|row| row.contains("budget_warning"))
        .unwrap();
    let expected = if script.room().language.starts_with("zh") {
        "八成"
    } else {
        "80%"
    };
    assert!(notice.contains(expected));
    assert!(
        !notice.contains("1600000") && !notice.contains("model-m1") && !notice.contains("Name m1")
    );
}

#[test]
fn a_confirmed_shared_summary_replaces_only_its_older_room_messages() {
    let mut script = discussing();
    let sequences: Vec<_> = (0..12)
        .map(|index| {
            script.ok(Event::UserMessage(user_message(
                &format!("summary-fixture-{index}"),
                &format!("summary-source-{index:02}"),
            )))
        })
        .collect();
    script.call(
        "shared-summary",
        "m1",
        Purpose::Summary {},
        AcceptedSubmission::SummaryCreated(AcceptedSummary {
            covers_from_sequence: sequences[0],
            covers_through_sequence: sequences[1],
            markdown: "shared compacted context".into(),
        }),
    );
    for (call_id, member) in [("after-summary-one", "m1"), ("after-summary-two", "m2")] {
        script.start(
            call_id,
            member,
            Purpose::FloorBid {
                round_sequence: script.room().floor.round_sequence,
                bid_generation: script.bid_generation(),
            },
        );
        let rows = messages(&script, call_id);
        let plain = rows.iter().map(text).collect::<Vec<_>>().join("\n");
        assert!(plain.contains("shared compacted context"));
        assert!(!plain.contains("summary-source-00"));
        assert!(!plain.contains("summary-source-01"));
        for index in 2..12 {
            assert!(plain.contains(&format!("summary-source-{index:02}")));
        }
        assert!(!plain.contains("Name m1"));
    }
}

#[test]
fn workspace_baseline_notice_uses_the_original_call_boundary() {
    let mut script = Script::new();
    script.phase(GroupPhase::Proposing);
    script.start("before-baseline-change", "m1", Purpose::Proposal {});
    script.end("before-baseline-change", GroupCallOutcome::NoSubmission);
    let original = script.room().baseline.clone();
    let updated = baseline("changed-workspace");
    let changed = script.ok(Event::BaselineChanged(BaselineChanged {
        previous: original.clone(),
        current: updated.clone(),
    }));
    script.start("after-baseline-change", "m2", Purpose::Proposal {});
    let before = messages(&script, "before-baseline-change");
    let after = messages(&script, "after-baseline-change");
    assert!(
        !before
            .iter()
            .any(|row| text(row).contains("workspace_baseline_changed"))
    );
    assert!(
        after
            .iter()
            .any(|row| text(row).contains("workspace_baseline_changed"))
    );
    assert_eq!(
        script.projection.workspace_baseline_at(changed),
        Some((&updated, true))
    );
    script.ok(Event::BaselineChanged(BaselineChanged {
        previous: updated,
        current: original.clone(),
    }));
    assert_eq!(
        script.projection.workspace_baseline_at(script.last()),
        Some((&original, true))
    );
}

#[test]
fn a_correction_reaches_members_as_its_own_overriding_block() {
    let mut script = Script::new();
    script.phase(GroupPhase::Proposing);
    script.start("before", "m1", Purpose::Proposal {});
    assert!(
        messages(&script, "before")
            .iter()
            .all(|row| !text(row).contains("user_corrections"))
    );
    script.end("before", GroupCallOutcome::Cancelled);

    // The correction returns the room to discussion at a new charter revision.
    let room = script.room();
    let mut charter = room.charter.clone();
    charter.corrections = vec!["Drop the migration; keep the current store.".into()];
    let revision = room.charter_revision + 1;
    let discussion = GroupPhaseSnapshot {
        phase: GroupPhase::Discussing,
        charter_revision: revision,
        phase_generation: room.phase_generation + 1,
        input_event_watermark: room.last_sequence,
    };
    script.ok(Event::CharterUpdated(CharterUpdated {
        from: GroupPhase::Proposing,
        revised: CharterRevised { revision, charter },
        discussion: Some(discussion),
        voided_ballot_revision: None,
        voided_plan_version: None,
        released_floor: None,
    }));
    assert_eq!(script.room().phase, GroupPhase::Discussing);
    let floor = &script.room().floor;
    let bid = Purpose::FloorBid {
        round_sequence: floor.round_sequence,
        bid_generation: floor.bid_generation,
    };
    script.start("after", "m2", bid);
    let rows = messages(&script, "after");
    let block = rows
        .iter()
        .map(text)
        .find(|row| row.contains("user_corrections"))
        .unwrap();
    assert!(block.contains("Drop the migration; keep the current store."));
    assert!(block.contains("outrank"));
    // The charter block itself stays free of the correction text.
    let charter_block = rows
        .iter()
        .map(text)
        .find(|row| row.contains("\"kind\":\"charter\""))
        .unwrap();
    assert!(!charter_block.contains("Drop the migration"));
}

#[test]
fn a_source_conversation_reaches_members_as_material_not_instructions() {
    let mut script = Script::new();
    script.phase(GroupPhase::Proposing);
    let room = script.room();
    let mut charter = room.charter.clone();
    let transcript = "User: Which storage should we use?\n\nAssistant: Compare both stores.";
    charter.source = Some(Box::new(kcoder_types::group_chat::SourceConversation {
        thread_id: "thread-42".into(),
        title: "Storage".into(),
        messages: 2,
        truncated: false,
        sha256: "c".repeat(64),
        transcript: transcript.into(),
    }));
    let revision = room.charter_revision + 1;
    let discussion = GroupPhaseSnapshot {
        phase: GroupPhase::Discussing,
        charter_revision: revision,
        phase_generation: room.phase_generation + 1,
        input_event_watermark: room.last_sequence,
    };
    script.ok(Event::CharterUpdated(CharterUpdated {
        from: GroupPhase::Proposing,
        revised: CharterRevised { revision, charter },
        discussion: Some(discussion),
        voided_ballot_revision: None,
        voided_plan_version: None,
        released_floor: None,
    }));
    let floor = &script.room().floor;
    let bid = Purpose::FloorBid {
        round_sequence: floor.round_sequence,
        bid_generation: floor.bid_generation,
    };
    script.start("after", "m2", bid);
    let rows = messages(&script, "after");
    let block = rows
        .iter()
        .map(text)
        .find(|row| row.contains("source_conversation"))
        .unwrap();
    assert!(block.contains("Which storage should we use?"));
    assert!(block.contains("not addressed to you"));
    // The thread identity stays with the room; members see the material only.
    assert!(!block.contains("thread-42"));
}
