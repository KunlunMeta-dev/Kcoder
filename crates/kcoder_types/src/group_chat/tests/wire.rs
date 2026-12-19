//! Real serde round-trips and the exact schema-v1 wire names.
use super::fixtures::*;
use crate::group_chat::*;
use serde::Serialize;
use serde_json::{Value, json};

fn round_trip(event: GroupEvent) -> GroupEventEnvelope {
    let original = GroupEventEnvelope::new(7, 1000, event).unwrap();
    let text = serde_json::to_string(&original).unwrap();
    let decoded: GroupEventEnvelope = serde_json::from_str(&text).unwrap();
    assert_eq!(decoded, original);
    assert_eq!(serde_json::to_string(&decoded).unwrap(), text);
    decoded
}

fn label<T: Serialize>(value: T) -> String {
    serde_json::to_value(value)
        .unwrap()
        .as_str()
        .unwrap()
        .to_owned()
}

#[test]
fn every_event_kind_has_a_sample_and_round_trips() {
    let events = all_events();
    for kind in GroupEventKind::ALL {
        assert!(
            events.iter().any(|event| event.kind() == *kind),
            "no sample for {}",
            kind.as_str()
        );
        assert_eq!(GroupEventKind::parse(kind.as_str()), Some(*kind));
    }
    for event in events {
        let kind = event.kind();
        let decoded = round_trip(event);
        assert_eq!(decoded.kind(), kind.as_str());
        assert_eq!(decoded.compatibility(), GroupEventCompatibility::Known);
    }
}

#[test]
fn every_submission_variant_round_trips_inside_its_settlement() {
    let submissions = all_submissions();
    let labels: Vec<_> = submissions
        .iter()
        .map(|(_, submission)| {
            serde_json::to_value(submission).unwrap()["type"]
                .as_str()
                .unwrap()
                .to_owned()
        })
        .collect();
    assert_eq!(
        labels,
        [
            "floor_requested",
            "turn_passed",
            "member_message",
            "proposal",
            "review",
            "decisions_proposed",
            "ballots_sealed",
            "plan_submitted",
            "plan_audited",
            "summary_created",
            "consult_answered",
            "message_summarized",
            "minutes_updated",
            "decisions_arbitrated",
            "convergence_judged",
        ]
    );
    for (purpose, submission) in submissions {
        let decoded = round_trip(GroupEvent::CallSettled(settled(
            purpose,
            submission.clone(),
        )));
        let Some(GroupEvent::CallSettled(settled)) = decoded.known_event() else {
            panic!("settlement did not decode as a known event");
        };
        assert_eq!(settled.submission.as_ref(), Some(&submission));
    }
}

#[test]
fn envelope_and_room_use_the_schema_v1_field_names() {
    let json = event_json(GroupEvent::RoomCreated(room()));
    let mut keys: Vec<_> = json.as_object().unwrap().keys().cloned().collect();
    keys.sort();
    assert_eq!(
        keys,
        ["atMs", "kind", "payload", "schemaVersion", "sequence"]
    );
    assert_eq!(json["schemaVersion"], 1);
    assert_eq!(json["sequence"], 7);
    assert_eq!(json["atMs"], 1000);
    assert_eq!(json["kind"], "RoomCreated");

    let payload = &json["payload"];
    assert_eq!(payload["roomId"], "room-1");
    assert_eq!(payload["charterRevision"], 1);
    assert_eq!(
        payload["charter"]["attachments"][0]["contentSha256"],
        digest('a')
    );
    assert_eq!(payload["author"], "m1");
    assert_eq!(payload["webEnabled"], false);
    assert_eq!(payload["budget"]["discussionMessages"], 15);
    assert_eq!(payload["budget"]["totalTokens"], 2_000_000);
    assert_eq!(payload["budget"]["closingReservePercent"], 20);
    assert_eq!(payload["policy"]["bidWindowMs"], 20_000);
    assert_eq!(payload["baseline"]["kind"], "git");
    assert_eq!(payload["baseline"]["dirtyFileCount"], 0);

    let expert = &payload["members"][1];
    assert_eq!(expert["workMode"], "kcoder");
    assert_eq!(expert["role"], "devils_advocate");
    assert_eq!(
        expert["modelSelection"],
        json!({"provider": "provider-a", "model": "model-1"})
    );
    assert_eq!(expert["expert"]["definition"]["id"], "personal.review");
    assert_eq!(
        expert["expert"]["definition"]["definitionSha256"],
        digest('b')
    );
    assert_eq!(expert["expert"]["effectiveDefinitionSha256"], digest('c'));
    assert_eq!(expert["expert"]["personalizationRevision"], 3);
    assert_eq!(expert["expert"]["owner"]["accountId"], "account");
}

#[test]
fn phase_snapshot_and_voting_keep_their_identity_fields() {
    let json = event_json(GroupEvent::VotingOpened(VotingOpened {
        snapshot: snapshot(GroupPhase::Voting),
        ballot_revision: 1,
        eligible_members: vec![member("m1"), member("m2")],
        decisions: vec![DecisionRevisionRef {
            decision_id: DecisionId::new("d1"),
            option_revision: 2,
        }],
    }));
    assert_eq!(
        json["payload"],
        json!({
            "snapshot": {
                "phase": "voting",
                "charterRevision": 1,
                "phaseGeneration": 4,
                "inputEventWatermark": 9
            },
            "ballotRevision": 1,
            "eligibleMembers": ["m1", "m2"],
            "decisions": [{"decisionId": "d1", "optionRevision": 2}]
        })
    );
}

#[test]
fn call_started_and_settled_share_a_stable_call_identity() {
    let started = event_json(GroupEvent::CallStarted(CallStarted {
        call_id: GroupCallId::new("call-1"),
        member_id: member("m1"),
        purpose: GroupCallPurpose::FloorBid {
            round_sequence: 8,
            bid_generation: 2,
        },
        snapshot: snapshot(GroupPhase::Discussing),
        model_selection: profile("m1", "Member A").model_selection,
        retry_of: None,
    }));
    assert_eq!(
        started["payload"]["purpose"],
        json!({"type": "floor_bid", "roundSequence": 8, "bidGeneration": 2})
    );
    assert_eq!(started["payload"]["snapshot"]["phase"], "discussing");
    assert!(started["payload"].get("retryOf").is_none());

    let settled = settled_json(MESSAGE_SUBMISSION);
    assert_eq!(settled["payload"]["callId"], started["payload"]["callId"]);
    assert_eq!(
        settled["payload"]["memberId"],
        started["payload"]["memberId"]
    );
    assert_eq!(settled["payload"]["outcome"], "submitted");
    assert_eq!(settled["payload"]["submission"]["type"], "member_message");
    assert_eq!(settled["payload"]["submission"]["questionForUser"], true);
    assert_eq!(settled["payload"]["durationMs"], 1_500);
}

#[test]
fn all_planned_phases_pauses_and_statuses_have_stable_labels() {
    use GroupPhase as Phase;
    let phases = [
        (Phase::Configuring, "configuring"),
        (Phase::Proposing, "proposing"),
        (Phase::Reviewing, "reviewing"),
        (Phase::Discussing, "discussing"),
        (Phase::ListingDecisions, "listing_decisions"),
        (Phase::Voting, "voting"),
        (Phase::UserResolving, "user_resolving"),
        (Phase::Drafting, "drafting"),
        (Phase::Auditing, "auditing"),
        (Phase::AwaitingFinal, "awaiting_final"),
        (Phase::Finalized, "finalized"),
        (Phase::Closed, "closed"),
    ];
    for (phase, expected) in phases {
        assert_eq!(label(phase), expected);
    }
    let pauses = [
        (PauseReason::User, "user"),
        (PauseReason::ClientDetached, "client_detached"),
        (PauseReason::HostRestarted, "host_restarted"),
        (PauseReason::AllOffline, "all_offline"),
        (PauseReason::TooFewMembers, "too_few_members"),
        (PauseReason::BudgetReached, "budget_reached"),
        (PauseReason::SystemSuspended, "system_suspended"),
        (PauseReason::InsufficientResults, "insufficient_results"),
        (PauseReason::AuthorUnavailable, "author_unavailable"),
        (PauseReason::RecorderUnavailable, "recorder_unavailable"),
    ];
    for (pause, expected) in pauses {
        assert_eq!(label(pause), expected);
    }
    assert_eq!(
        serde_json::to_value(MemberStatus::Offline {
            reason: OfflineReason::ExpertUnavailable
        })
        .unwrap(),
        json!({"state": "offline", "reason": "expert_unavailable"})
    );
    assert_eq!(
        serde_json::to_value(MemberStatus::Removed {}).unwrap(),
        json!({"state": "removed"})
    );
}

/// Regression: serde ignores extra fields on unit variants of tagged enums, which
/// dropped a ranking beside an abstention and a token count on unknown usage.
#[test]
fn tagged_variants_without_data_reject_extra_fields() {
    fn strict<T: serde::de::DeserializeOwned>(tagged: Value) {
        assert!(
            serde_json::from_value::<T>(tagged.clone()).is_ok(),
            "{tagged}"
        );
        let mut extended = tagged;
        extended["extra"] = json!(0);
        assert!(
            serde_json::from_value::<T>(extended.clone()).is_err(),
            "{extended}"
        );
    }
    strict::<BallotChoice>(json!({"kind": "abstain"}));
    strict::<GroupCallUsage>(json!({"accuracy": "unknown"}));
    strict::<MemberStatus>(json!({"state": "online"}));
    strict::<MemberStatus>(json!({"state": "removed"}));
    strict::<WorkspaceBaseline>(json!({"kind": "no_repository"}));
    for purpose in ["proposal", "review", "list_decisions", "summary"] {
        strict::<GroupCallPurpose>(json!({"type": purpose}));
    }
}

#[test]
fn six_call_outcomes_stay_distinct_on_the_wire() {
    use GroupCallOutcome as Outcome;
    let outcomes = [
        (Outcome::Submitted, "submitted"),
        (Outcome::NoSubmission, "no_submission"),
        (Outcome::Timeout, "timeout"),
        (Outcome::RateLimited, "rate_limited"),
        (Outcome::ProviderError, "provider_error"),
        (Outcome::Cancelled, "cancelled"),
    ];
    for (outcome, expected) in outcomes {
        assert_eq!(label(outcome), expected);
    }
    for (outcome, expected) in &outcomes[1..] {
        let json = event_json(GroupEvent::CallSettled(failed(*outcome)));
        assert_eq!(json["payload"]["outcome"], *expected);
        assert!(json["payload"].get("submission").is_none());
        let decoded = GroupEventEnvelope::from_value(json).unwrap();
        assert_eq!(decoded.compatibility(), GroupEventCompatibility::Known);
    }
}

#[test]
fn response_effects_have_stable_labels_inside_the_settlement_row() {
    use GroupResponseEffect as Effect;
    for (effect, expected) in [
        (Effect::Responded, "responded"),
        (Effect::Missed, "missed"),
        (Effect::NotCounted, "not_counted"),
    ] {
        assert_eq!(label(effect), expected);
    }
    let json = event_json(GroupEvent::CallSettled(failed(GroupCallOutcome::Timeout)));
    assert_eq!(json["payload"]["responseEffect"], "missed");
    assert!(json["payload"].get("response_effect").is_none());
    let decoded = GroupEventEnvelope::from_value(json.clone()).unwrap();
    assert_eq!(serde_json::to_value(&decoded).unwrap(), json);

    let mut unknown = json.clone();
    unknown["payload"]["responseEffect"] = json!("skipped");
    assert!(GroupEventEnvelope::from_value(unknown).is_err());
    let mut mismatched = json;
    mismatched["payload"]["responseEffect"] = json!("responded");
    assert!(matches!(
        GroupEventEnvelope::from_value(mismatched),
        Err(GroupEventDecodeError::InvalidKnownPayload { .. })
    ));
}

#[test]
fn a_settlement_without_accounting_stays_readable_as_unrecorded() {
    let mut rows = vec![settled_json(MESSAGE_SUBMISSION)];
    rows.extend(
        [
            GroupCallOutcome::NoSubmission,
            GroupCallOutcome::Timeout,
            GroupCallOutcome::RateLimited,
            GroupCallOutcome::ProviderError,
            GroupCallOutcome::Cancelled,
        ]
        .map(|outcome| event_json(GroupEvent::CallSettled(failed(outcome)))),
    );
    for mut row in rows {
        let payload = row["payload"].as_object_mut().unwrap();
        assert!(payload.remove("responseEffect").is_some());
        let bytes = serde_json::to_vec(&row).unwrap();
        let decoded: GroupEventEnvelope = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(decoded.compatibility(), GroupEventCompatibility::Known);
        let Some(GroupEvent::CallSettled(settled)) = decoded.known_event() else {
            panic!("not a settlement");
        };
        assert_eq!(settled.response_effect, None);
        assert_eq!(
            serde_json::to_value(&decoded).unwrap(),
            row,
            "no field appears"
        );
    }
}

#[test]
fn cancellation_is_not_a_provider_failure_or_a_missing_submission() {
    let cancelled = failed(GroupCallOutcome::Cancelled);
    let json = event_json(GroupEvent::CallSettled(cancelled.clone()));
    assert_eq!(json["payload"]["cancelReason"], "host_restarted");
    assert!(json["payload"].get("providerFailure").is_none());

    let provider_error = CallSettled {
        provider_failure: Some(crate::ProviderFailureCategory::AuthenticationError),
        response_effect: Some(GroupResponseEffect::NotCounted),
        ..failed(GroupCallOutcome::ProviderError)
    };
    let json = event_json(GroupEvent::CallSettled(provider_error.clone()));
    assert_eq!(json["payload"]["providerFailure"], "authentication_error");
    assert!(json["payload"].get("cancelReason").is_none());

    assert_ne!(cancelled.outcome, provider_error.outcome);
    assert_ne!(cancelled, failed(GroupCallOutcome::NoSubmission));
}

#[test]
fn measured_estimated_and_unknown_usage_are_distinguishable() {
    let measured = GroupCallUsage::Measured(MeasuredTokenUsage {
        total_tokens: 150,
        input_tokens: 100,
        output_tokens: 20,
        cache_creation_input_tokens: None,
        cache_read_input_tokens: Some(30),
    });
    let estimated = GroupCallUsage::Estimated {
        total_tokens: 120,
        input_tokens: 100,
        output_tokens: 20,
        method: UsageEstimateMethod::Characters,
    };
    assert_eq!(
        serde_json::to_value(measured).unwrap(),
        json!({
            "accuracy": "measured",
            "totalTokens": 150,
            "inputTokens": 100,
            "outputTokens": 20,
            "cacheReadInputTokens": 30
        })
    );
    assert_eq!(
        serde_json::to_value(estimated).unwrap(),
        json!({
            "accuracy": "estimated",
            "totalTokens": 120,
            "inputTokens": 100,
            "outputTokens": 20,
            "method": "characters"
        })
    );
    assert_eq!(
        serde_json::to_value(GroupCallUsage::Unknown {}).unwrap(),
        json!({"accuracy": "unknown"})
    );

    assert_eq!(measured.budget_tokens(), Some(150));
    assert_eq!(estimated.budget_tokens(), Some(120));
    assert_eq!(GroupCallUsage::Unknown {}.budget_tokens(), None);
    assert_ne!(measured, estimated);

    for usage in [measured, estimated, GroupCallUsage::Unknown {}] {
        let decoded: GroupCallUsage =
            serde_json::from_value(serde_json::to_value(usage).unwrap()).unwrap();
        assert_eq!(decoded, usage);
    }
    let invented: Result<GroupCallUsage, _> =
        serde_json::from_value(json!({"accuracy": "unknown", "inputTokens": 0}));
    assert!(
        invented.is_err(),
        "unknown usage cannot carry a token count"
    );
}

/// Input with the cache outside `input_tokens` and iteration counters to fold in, as
/// `UsageAccumulator` reports it: 5825 + 10 input, 1518 + 5 output, 33792 cached.
fn separate_cache_usage() -> MeasuredTokenUsage {
    MeasuredTokenUsage {
        total_tokens: 41_150,
        input_tokens: 5_835,
        output_tokens: 1_523,
        cache_creation_input_tokens: Some(0),
        cache_read_input_tokens: Some(33_792),
    }
}

#[test]
fn the_charge_is_stored_so_cache_and_iterations_are_counted_exactly_once() {
    let separate = GroupCallUsage::Measured(separate_cache_usage());
    assert_eq!(separate.budget_tokens(), Some(41_150));

    // The provider total already includes the cached input here. Adding the cache
    // breakdown again would charge 1_500.
    let included = GroupCallUsage::Measured(MeasuredTokenUsage {
        total_tokens: 1_100,
        input_tokens: 1_000,
        output_tokens: 100,
        cache_creation_input_tokens: None,
        cache_read_input_tokens: Some(400),
    });
    assert_eq!(included.budget_tokens(), Some(1_100));

    for usage in [separate, included] {
        usage.validate_shape().unwrap();
        let decoded: GroupCallUsage =
            serde_json::from_value(serde_json::to_value(usage).unwrap()).unwrap();
        assert_eq!(decoded, usage);
    }
}

#[test]
fn undercounted_iterations_or_cache_are_rejected() {
    let dropped_iterations = MeasuredTokenUsage {
        total_tokens: 7_343,
        cache_read_input_tokens: None,
        ..separate_cache_usage()
    };
    let dropped_cache = MeasuredTokenUsage {
        total_tokens: 7_358,
        ..separate_cache_usage()
    };
    for usage in [dropped_iterations, dropped_cache] {
        assert!(usage.validate_shape().is_err());
    }
    let estimated = GroupCallUsage::Estimated {
        total_tokens: 119,
        input_tokens: 100,
        output_tokens: 20,
        method: UsageEstimateMethod::Characters,
    };
    assert!(estimated.validate_shape().is_err());

    let mut value = settled_json(0);
    value["payload"]["usage"]["totalTokens"] = json!(1);
    assert!(matches!(
        GroupEventEnvelope::from_value(value),
        Err(GroupEventDecodeError::InvalidKnownPayload {
            problem: "total tokens must cover input and output",
            ..
        })
    ));
}

fn measured(input: u64, output: u64, creation: Option<u64>, read: Option<u64>) -> GroupCallUsage {
    GroupCallUsage::Measured(MeasuredTokenUsage {
        total_tokens: u64::MAX,
        input_tokens: input,
        output_tokens: output,
        cache_creation_input_tokens: creation,
        cache_read_input_tokens: read,
    })
}

fn estimated(input: u64, output: u64) -> GroupCallUsage {
    GroupCallUsage::Estimated {
        total_tokens: u64::MAX,
        input_tokens: input,
        output_tokens: output,
        method: UsageEstimateMethod::Characters,
    }
}

fn decode_with_usage(usage: GroupCallUsage) -> Result<GroupEventEnvelope, GroupEventDecodeError> {
    let mut value = settled_json(0);
    value["payload"]["usage"] = serde_json::to_value(usage).unwrap();
    let text = value.to_string();
    assert_eq!(
        serde_json::from_str::<GroupEventEnvelope>(&text).is_ok(),
        GroupEventEnvelope::from_value(value.clone()).is_ok()
    );
    GroupEventEnvelope::from_value(value)
}

#[test]
fn token_sums_that_overflow_u64_are_rejected_directly_and_on_decode() {
    for (usage, problem) in [
        (
            measured(u64::MAX, 1, None, None),
            "total tokens must cover input and output",
        ),
        (
            measured(1, u64::MAX, None, None),
            "total tokens must cover input and output",
        ),
        (
            measured(0, 0, Some(u64::MAX), Some(1)),
            "total tokens must cover cached input",
        ),
        (
            measured(0, 0, Some(1), Some(u64::MAX)),
            "total tokens must cover cached input",
        ),
        (
            estimated(u64::MAX, 1),
            "total tokens must cover input and output",
        ),
        (
            estimated(1, u64::MAX),
            "total tokens must cover input and output",
        ),
    ] {
        assert_eq!(usage.validate_shape(), Err(problem), "{usage:?}");
        assert_eq!(
            decode_with_usage(usage),
            Err(GroupEventDecodeError::InvalidKnownPayload {
                kind: GroupEventKind::CallSettled,
                sequence: 7,
                problem,
            })
        );
    }
}

#[test]
fn token_sums_of_exactly_u64_max_stay_valid() {
    for usage in [
        measured(u64::MAX - 1, 1, None, None),
        measured(u64::MAX, 0, None, None),
        measured(0, 0, Some(u64::MAX - 1), Some(1)),
        measured(0, 0, Some(u64::MAX), None),
        measured(0, 0, None, Some(u64::MAX)),
        estimated(u64::MAX - 1, 1),
        estimated(0, u64::MAX),
    ] {
        usage.validate_shape().unwrap();
        assert_eq!(usage.budget_tokens(), Some(u64::MAX));
        let decoded = decode_with_usage(usage).unwrap();
        let Some(GroupEvent::CallSettled(settled)) = decoded.known_event() else {
            panic!("settlement did not decode");
        };
        assert_eq!(settled.usage, usage);
    }
    assert_eq!(GroupCallUsage::Unknown {}.validate_shape(), Ok(()));
    assert_eq!(GroupCallUsage::Unknown {}.budget_tokens(), None);
}

#[test]
fn unknown_usage_is_not_a_measured_zero() {
    let zero = GroupCallUsage::Measured(MeasuredTokenUsage {
        total_tokens: 0,
        input_tokens: 0,
        output_tokens: 0,
        cache_creation_input_tokens: None,
        cache_read_input_tokens: None,
    });
    zero.validate_shape().unwrap();
    assert_eq!(zero.budget_tokens(), Some(0));
    assert_ne!(zero, GroupCallUsage::Unknown {});
    assert_eq!(GroupCallUsage::Unknown {}.budget_tokens(), None);

    for missing in ["totalTokens", "inputTokens", "outputTokens"] {
        let mut value = json!({
            "accuracy": "measured",
            "totalTokens": 3,
            "inputTokens": 1,
            "outputTokens": 2
        });
        value.as_object_mut().unwrap().remove(missing);
        assert!(serde_json::from_value::<GroupCallUsage>(value).is_err());
    }
    let mut value =
        json!({"accuracy": "measured", "totalTokens": 3, "inputTokens": 1, "outputTokens": 2});
    value["iterations"] = json!([]);
    assert!(serde_json::from_value::<GroupCallUsage>(value).is_err());
}

#[test]
fn unicode_content_survives_a_full_round_trip() {
    let decoded = round_trip(GroupEvent::UserMessage(UserMessage {
        client_message_id: ClientMessageId::new("客户端-1"),
        content: "混合 🚀 e\u{301} \u{202e}文本\n第二行".into(),
        mentions: vec![member("成员甲")],
        interrupt: false,
    }));
    let Some(GroupEvent::UserMessage(message)) = decoded.known_event() else {
        panic!("user message did not decode");
    };
    assert_eq!(message.content, "混合 🚀 e\u{301} \u{202e}文本\n第二行");
    assert_eq!(message.mentions[0].as_str(), "成员甲");
    assert!(room().validate_shape().is_ok());
}

#[test]
fn room_state_projection_round_trips_and_has_no_deadline_or_ballot_field() {
    let state = GroupRoomState {
        room_id: GroupRoomId::new("room-1"),
        charter: charter(),
        charter_revision: 1,
        members: vec![GroupMember {
            profile: profile("m1", "Member A"),
            status: MemberStatus::Online {},
            speak_count: 2,
            last_spoke_sequence: Some(12),
            missed_responses: 0,
        }],
        author: member("m1"),
        phase: GroupPhase::Discussing,
        phase_generation: 4,
        paused: Some(PauseReason::User),
        last_sequence: 20,
        budget: budget(),
        usage: GroupBudgetUsage {
            discussion_messages: 3,
            measured_tokens: 100,
            estimated_tokens: 20,
            unknown_usage_calls: 1,
        },
        policy: policy(),
        baseline: clean_baseline(),
        web_enabled: true,
        language: "zh-CN".into(),
        floor: FloorState {
            round_sequence: 19,
            bid_generation: 2,
            queued: vec![FloorBid {
                member_id: member("m1"),
                bid_sequence: 20,
                round_sequence: 19,
                bid_generation: 2,
                tag: BidTag::Object,
                importance: 3,
            }],
            passed: [member("m2")].into(),
            awaiting: [member("m3")].into(),
            holder: None,
            quiet: Some(QuietCountdown {
                started_at_sequence: 20,
                duration_ms: 10_000,
            }),
        },
        decisions: vec![Decision {
            draft: draft(),
            state: DecisionState::Draft,
            tally: None,
            resolution: None,
        }],
        plan: Some(PlanVersion {
            version: 1,
            sha256: digest('a'),
            markdown: "# 方案".into(),
            conclusion: String::new(),
            actions: vec![],
            audits: vec![],
            edited_by_user_after_audit: false,
        }),
    };
    state.validate_shape().unwrap();
    let value = serde_json::to_value(&state).unwrap();
    assert_eq!(value["floor"]["bidGeneration"], 2);
    assert_eq!(value["floor"]["quiet"]["durationMs"], 10_000);
    assert_eq!(value["usage"]["unknownUsageCalls"], 1);
    let decoded: GroupRoomState = serde_json::from_value(value.clone()).unwrap();
    assert_eq!(decoded, state);

    let text = value.to_string().to_lowercase();
    for forbidden in ["deadline", "monotonic", "ballots", "choice", "ranking"] {
        assert!(!text.contains(forbidden), "state exposes {forbidden}");
    }
    let quiet = event_json(GroupEvent::QuietStarted(QuietStarted {
        round_sequence: 14,
        duration_ms: 10_000,
    }));
    assert_eq!(
        quiet["payload"],
        json!({"roundSequence": 14, "durationMs": 10_000})
    );
    assert!(matches!(value["floor"]["queued"], Value::Array(_)));
}

#[test]
fn group_chat_unlimited_budget_omits_limits_and_stored_limits_keep_their_bytes() {
    let unlimited = GroupBudget {
        discussion_messages: None,
        total_tokens: None,
        closing_reserve_percent: 20,
    };
    unlimited.validate_shape().unwrap();
    assert_eq!(
        serde_json::to_value(unlimited).unwrap(),
        json!({"closingReservePercent": 20})
    );
    assert!(!unlimited.discussion_limit_reached(u32::MAX));
    assert_eq!(unlimited.closing_reserve_tokens(), None);

    // A room created before limits became optional decodes and re-encodes unchanged,
    // so its creation receipt digest still matches.
    let stored = r#"{"discussionMessages":15,"totalTokens":2000000,"closingReservePercent":20}"#;
    let limited: GroupBudget = serde_json::from_str(stored).unwrap();
    assert_eq!(limited, budget());
    assert_eq!(serde_json::to_string(&limited).unwrap(), stored);
    assert!(limited.discussion_limit_reached(15));
    assert!(!limited.discussion_limit_reached(14));
    assert_eq!(limited.closing_reserve_tokens(), Some(400_000));
}
