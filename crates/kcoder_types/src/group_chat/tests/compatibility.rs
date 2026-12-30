//! Unknown records stay readable and intact; a known record never degrades into one.
use super::fixtures::*;
use crate::group_chat::*;
use serde_json::{Value, json};

fn decode(value: Value) -> Result<GroupEventEnvelope, GroupEventDecodeError> {
    GroupEventEnvelope::from_value(value)
}

#[test]
fn legacy_resolution_sources_round_trip_without_becoming_user_choices() {
    for (legacy, expected) in [
        (json!({"adoptedWithoutUser": true}), ResolutionSource::Tally),
        (
            json!({"adjudicator": "m2", "rationale": "A historical model choice"}),
            ResolutionSource::Arbiter,
        ),
    ] {
        let mut payload = json!({"decisionId":"d1", "optionRevision":1,
            "chosen":"o1", "overrodeTally":false});
        payload
            .as_object_mut()
            .unwrap()
            .extend(legacy.as_object().unwrap().clone());
        let value = envelope_json("DecisionResolved", payload);
        let restored = decode(value.clone()).unwrap();
        let Some(GroupEvent::DecisionResolved(resolution)) = restored.known_event() else {
            panic!("a historical resolution must remain a known event");
        };
        assert_eq!(resolution.effective_source(), expected);
        assert_eq!(serde_json::to_value(restored).unwrap(), value);
    }
}

#[test]
fn a_legacy_recorder_author_remains_readable_with_its_original_bytes_and_gates() {
    let mut value = event_json(GroupEvent::RoomCreated(room()));
    let payload = value["payload"].as_object_mut().unwrap();
    let mut recorder = profile("rec", "Recorder");
    recorder.role = Some(GroupRole::Recorder);
    payload["members"]
        .as_array_mut()
        .unwrap()
        .push(json!(recorder));
    payload.insert("author".into(), json!("rec"));
    payload["policy"]
        .as_object_mut()
        .unwrap()
        .remove("decisionPolicyVersion");
    payload["policy"]["autoAdoptDecisions"] = json!(true);
    let restored = decode(value.clone()).unwrap();
    let Some(GroupEvent::RoomCreated(configuration)) = restored.known_event() else {
        panic!("a legacy room must remain a known event");
    };
    assert_eq!(configuration.policy.decision_policy_version, 1);
    assert!(!configuration.policy.model_auto_arbitration());
    assert_eq!(serde_json::to_value(&restored).unwrap(), value);
    value["payload"]["policy"]["displaySummaries"] = json!(true);
    assert!(
        decode(value).is_err(),
        "summary meetings require a deliberating author"
    );
}

#[test]
fn the_earlier_windows_summary_flag_preserves_its_explicit_model_arbitration_policy() {
    for enabled in [false, true] {
        let mut value = event_json(GroupEvent::RoomCreated(room()));
        let policy = value["payload"]["policy"].as_object_mut().unwrap();
        policy.remove("decisionPolicyVersion");
        policy.insert("autoAdoptDecisions".into(), json!(true));
        policy.insert("displaySummaries".into(), json!(enabled));
        let restored = decode(value.clone()).unwrap();
        let Some(GroupEvent::RoomCreated(configuration)) = restored.known_event() else {
            panic!("a historical policy must remain a known event");
        };
        assert_eq!(configuration.policy.legacy_display_summaries, Some(enabled));
        assert_eq!(configuration.policy.model_auto_arbitration(), enabled);
        assert_eq!(serde_json::to_value(&restored).unwrap(), value);
    }
}

#[test]
fn legacy_recorder_answers_keep_their_names_and_remain_side_work() {
    let purpose = GroupCallPurpose::RecorderAnswer {
        question_sequence: 2,
    };
    assert!(purpose.is_side_work());
    let submission = AcceptedSubmission::RecorderAnswered(AcceptedRecorderAnswer {
        markdown: "A historical side answer".into(),
        display_summary: Some(DisplaySummary {
            source_sequence: 1,
            direction: "Keep the rollback path".into(),
            consensus: vec!["Validate before rollout".into()],
            unresolved: vec![],
        }),
        adjudication: None,
    });
    let value = event_json(GroupEvent::CallSettled(settled(purpose, submission)));
    assert_eq!(value["payload"]["purpose"]["type"], "recorder_answer");
    assert_eq!(value["payload"]["submission"]["type"], "recorder_answered");
    let decoded = decode(value.clone()).unwrap();
    assert_eq!(serde_json::to_value(decoded).unwrap(), value);
}

fn assert_preserved(value: Value, expected: GroupEventCompatibility) {
    let decoded = decode(value.clone()).unwrap();
    assert_eq!(decoded.compatibility(), expected);
    assert!(!decoded.compatibility().allows_mutation());
    assert!(decoded.known_event().is_none());
    assert_eq!(
        decoded.unknown_event().unwrap().record(),
        value.as_object().unwrap()
    );
    assert_eq!(serde_json::to_value(&decoded).unwrap(), value);

    let reparsed: GroupEventEnvelope =
        serde_json::from_str(&serde_json::to_string(&decoded).unwrap()).unwrap();
    assert_eq!(reparsed, decoded);
}

#[test]
fn unknown_kind_round_trips_with_all_of_its_data() {
    let value = json!({
        "schemaVersion": 1,
        "sequence": 9,
        "atMs": 1000,
        "kind": "MemberHandRaised",
        "payload": {"nested": {"未来": ["字段", 1, null, true, 1.5]}, "big": u64::MAX},
        "futureFrameField": {"trace": "t-1"}
    });
    assert_preserved(value.clone(), GroupEventCompatibility::UnknownKind);
    let decoded = decode(value).unwrap();
    assert_eq!(decoded.sequence(), 9);
    assert_eq!(decoded.at_ms(), 1000);
    assert_eq!(decoded.schema_version(), 1);
    assert_eq!(decoded.kind(), "MemberHandRaised");
}

#[test]
fn future_version_of_a_known_kind_is_preserved_without_being_parsed() {
    let value = json!({
        "schemaVersion": 2,
        "sequence": 9,
        "atMs": 1000,
        "kind": "CallSettled",
        "payload": {"redesigned": true}
    });
    assert_preserved(value, GroupEventCompatibility::FutureSchemaVersion);
}

#[test]
fn future_version_of_an_unknown_kind_and_non_object_payloads_are_preserved() {
    for payload in [json!(null), json!("text"), json!(3), json!([1, 2])] {
        let value = json!({
            "schemaVersion": 3,
            "sequence": 9,
            "atMs": 1000,
            "kind": "Later",
            "payload": payload
        });
        assert_preserved(value, GroupEventCompatibility::FutureSchemaVersion);
    }
    let no_payload = json!({"schemaVersion": 1, "sequence": 9, "atMs": 1000, "kind": "Later"});
    assert_preserved(no_payload, GroupEventCompatibility::UnknownKind);
}

#[test]
fn preservation_is_json_value_level_and_does_not_claim_original_bytes() {
    let text =
        r#"{ "sequence":9,  "schemaVersion":1,"atMs":1,"kind":"Later","payload":{"b":1,"a":2} }"#;
    let decoded: GroupEventEnvelope = serde_json::from_str(text).unwrap();
    let rewritten = serde_json::to_string(&decoded).unwrap();
    assert_ne!(rewritten, text, "whitespace and key order are not retained");
    assert_eq!(
        serde_json::from_str::<Value>(&rewritten).unwrap(),
        serde_json::from_str::<Value>(text).unwrap()
    );
}

#[test]
fn unknown_and_future_records_never_reach_the_public_form() {
    let secret = "future-private-payload";
    for (version, kind, class) in [
        (1, "Later", "unknown_kind"),
        (2, "UserMessage", "future_schema_version"),
    ] {
        let value = json!({
            "schemaVersion": version,
            "sequence": 9,
            "atMs": 1000,
            "kind": kind,
            "payload": {"text": secret},
            "extra": secret
        });
        let public = decode(value).unwrap().to_public();
        assert!(public.is_withheld());
        assert_eq!(public.sequence(), 9);
        assert_eq!(
            serde_json::to_value(&public).unwrap(),
            json!({"sequence": 9, "atMs": 1000, "withheld": class})
        );
    }
}

#[test]
fn known_events_keep_their_exact_form_in_the_public_projection() {
    for event in all_events() {
        let envelope = GroupEventEnvelope::new(7, 1000, event).unwrap();
        let public = envelope.to_public();
        assert!(!public.is_withheld());
        assert_eq!(
            serde_json::to_value(&public).unwrap(),
            serde_json::to_value(&envelope).unwrap()
        );
    }
}

fn assert_malformed(value: Value, kind: GroupEventKind) {
    assert_eq!(
        decode(value),
        Err(GroupEventDecodeError::MalformedKnownPayload { kind, sequence: 7 })
    );
}

#[test]
fn known_kinds_with_malformed_payloads_never_become_unknown() {
    let kind = GroupEventKind::UserMessage;
    assert_malformed(envelope_json("UserMessage", json!("not an object")), kind);
    assert_malformed(envelope_json("UserMessage", json!({"content": "x"})), kind);
    assert_malformed(
        json!({"schemaVersion": 1, "sequence": 7, "atMs": 1, "kind": "UserMessage"}),
        kind,
    );
    assert_malformed(envelope_json("Resumed", json!({})), GroupEventKind::Resumed);
    assert_malformed(
        envelope_json("Paused", json!({"reason": "future_reason"})),
        GroupEventKind::Paused,
    );

    let mut extended = event_json(pre_reveal_events().remove(0));
    extended["payload"]["futureField"] = json!(true);
    assert_malformed(extended, GroupEventKind::RoomCreated);

    let mut unlabelled = settled_json(MESSAGE_SUBMISSION);
    unlabelled["payload"]["submission"]["type"] = json!("future_submission");
    assert_malformed(unlabelled, GroupEventKind::CallSettled);
}

#[test]
fn every_known_kind_rejects_a_non_object_payload() {
    for kind in GroupEventKind::ALL {
        assert_malformed(envelope_json(kind.as_str(), json!(17)), *kind);
    }
}

#[test]
fn structurally_invalid_known_payloads_are_rejected_on_decode() {
    let mut bad_importance = settled_json(0);
    bad_importance["payload"]["submission"]["importance"] = json!(6);
    let error = decode(bad_importance).unwrap_err();
    assert_eq!(
        error,
        GroupEventDecodeError::InvalidKnownPayload {
            kind: GroupEventKind::CallSettled,
            sequence: 7,
            problem: "bid importance is out of range",
        }
    );
    let mut empty_room = event_json(GroupEvent::RoomCreated(room()));
    empty_room["payload"]["roomId"] = json!("");
    assert!(matches!(
        decode(empty_room),
        Err(GroupEventDecodeError::InvalidKnownPayload { .. })
    ));
}

#[test]
fn a_current_frame_cannot_smuggle_extra_fields_onto_a_known_event() {
    let mut value = event_json(GroupEvent::Paused(Paused {
        reason: PauseReason::User,
    }));
    value["ballots"] = json!(["hidden"]);
    assert_eq!(
        decode(value),
        Err(GroupEventDecodeError::UnexpectedFrameField {
            kind: GroupEventKind::Paused,
            sequence: 7,
        })
    );
}

#[test]
fn invalid_frames_are_errors_at_every_version() {
    let valid =
        json!({"schemaVersion": 1, "sequence": 7, "atMs": 1, "kind": "Later", "payload": {}});
    assert!(decode(valid.clone()).is_ok());
    for (field, bad, expected) in [
        ("schemaVersion", json!(0), "schemaVersion"),
        ("schemaVersion", json!("1"), "schemaVersion"),
        ("schemaVersion", json!(u64::MAX), "schemaVersion"),
        ("sequence", json!(0), "sequence"),
        ("sequence", json!(-1), "sequence"),
        ("atMs", json!(1.5), "atMs"),
        ("kind", json!(""), "kind"),
        ("kind", json!(" Later"), "kind"),
        ("kind", json!(4), "kind"),
    ] {
        let mut value = valid.clone();
        value[field] = bad;
        assert_eq!(
            decode(value),
            Err(GroupEventDecodeError::InvalidFrame { field: expected })
        );
    }
    for field in ["schemaVersion", "sequence", "atMs", "kind"] {
        let mut value = valid.clone();
        value.as_object_mut().unwrap().remove(field);
        assert_eq!(
            decode(value),
            Err(GroupEventDecodeError::InvalidFrame { field })
        );
    }
    assert_eq!(decode(json!([1])), Err(GroupEventDecodeError::NotAnObject));
}

fn assert_repeated_key(text: &str) {
    let error = serde_json::from_str::<GroupEventEnvelope>(text).unwrap_err();
    let message = error.to_string();
    assert!(message.contains("repeated JSON object key"), "{message}");
    for content in ["secret-value", "memberId", "\"kind\"", "nested"] {
        assert!(!message.contains(content), "{message}");
    }
    assert!(serde_json::from_slice::<GroupEventEnvelope>(text.as_bytes()).is_err());
}

#[test]
fn repeated_frame_keys_are_refused_while_the_syntax_is_visible() {
    for text in [
        r#"{"schemaVersion":1,"sequence":7,"atMs":1,"kind":"Paused","kind":"Resumed","payload":{"reason":"user"}}"#,
        r#"{"schemaVersion":1,"sequence":7,"sequence":8,"atMs":1,"kind":"Paused","payload":{"reason":"user"}}"#,
        r#"{"schemaVersion":1,"schemaVersion":2,"sequence":7,"atMs":1,"kind":"Paused","payload":{"reason":"user"}}"#,
        r#"{"schemaVersion":1,"sequence":7,"atMs":1,"atMs":2,"kind":"Paused","payload":{"reason":"user"}}"#,
        r#"{"schemaVersion":1,"sequence":7,"atMs":1,"kind":"Paused","payload":{"reason":"user"},"payload":{"reason":"secret-value"}}"#,
        r#"{"schemaVersion":1,"sequence":7,"atMs":1,"kind":"Paused","kind":"Resumed","payload":{"reason":"user"}}"#,
    ] {
        assert_repeated_key(text);
    }
}

#[test]
fn repeated_payload_keys_are_refused_at_any_depth() {
    assert_repeated_key(
        r#"{"schemaVersion":1,"sequence":7,"atMs":1,"kind":"MemberRemoved","payload":{"memberId":"m1","memberId":"m2"}}"#,
    );
    let settled = settled_json(MESSAGE_SUBMISSION).to_string();
    let nested = settled.replacen(r#""content":"#, r#""content":"secret-value","content":"#, 1);
    assert_ne!(nested, settled);
    assert_repeated_key(&nested);
}

#[test]
fn repeated_keys_in_unknown_records_are_refused_rather_than_half_preserved() {
    assert_repeated_key(
        r#"{"schemaVersion":1,"sequence":7,"atMs":1,"kind":"Later","payload":{"nested":[{"a":1,"a":2}]}}"#,
    );
    assert_repeated_key(
        r#"{"schemaVersion":2,"sequence":7,"atMs":1,"kind":"Later","extra":1,"extra":2}"#,
    );
}

#[test]
fn a_parsed_value_has_already_lost_repeated_keys() {
    let text = r#"{"schemaVersion":1,"sequence":7,"atMs":1,"kind":"MemberRemoved","payload":{"memberId":"m1","memberId":"m2"}}"#;
    let erased: Value = serde_json::from_str(text).unwrap();
    assert_eq!(erased["payload"]["memberId"], "m2");
    assert!(
        decode(erased).is_ok(),
        "from_value cannot see erased syntax"
    );
    assert!(serde_json::from_str::<GroupEventEnvelope>(text).is_err());
}

#[test]
fn strict_text_decoding_keeps_every_json_value_kind() {
    let value = json!({
        "schemaVersion": 2,
        "sequence": u64::MAX,
        "atMs": 0,
        "kind": "未来",
        "payload": {
            "null": null, "yes": true, "negative": i64::MIN, "big": u64::MAX,
            "float": 1.5, "text": "e\u{301}\n", "list": [[], {}, [{"a": 1}]]
        }
    });
    let decoded: GroupEventEnvelope = serde_json::from_str(&value.to_string()).unwrap();
    assert_eq!(
        decoded.compatibility(),
        GroupEventCompatibility::FutureSchemaVersion
    );
    assert_eq!(serde_json::to_value(&decoded).unwrap(), value);
    assert_eq!(decoded, decode(value).unwrap());
}

#[test]
fn strict_text_decoding_still_refuses_malformed_known_records() {
    for event in all_events() {
        let text = event_json(event).to_string();
        let decoded: GroupEventEnvelope = serde_json::from_str(&text).unwrap();
        assert_eq!(decoded.compatibility(), GroupEventCompatibility::Known);
    }
    let text = r#"{"schemaVersion":1,"sequence":7,"atMs":1,"kind":"UserMessage","payload":{}}"#;
    let error = serde_json::from_str::<GroupEventEnvelope>(text).unwrap_err();
    assert!(error.to_string().contains("malformed payload"), "{error}");
}

#[test]
fn private_ballot_rows_refuse_repeated_keys_too() {
    let text = serde_json::to_string(&sealed_record()).unwrap();
    let repeated_reason = text.replacen(r#""reason":"#, r#""reason":"x","reason":"#, 1);
    assert!(serde_json::from_str::<PrivateBallotRecord>(&repeated_reason).is_err());
    let repeated_ranking = text.replacen(r#""ranking":"#, r#""ranking":[],"ranking":"#, 1);
    assert!(serde_json::from_str::<PrivateBallotRecord>(&repeated_ranking).is_err());
    assert!(serde_json::from_str::<PrivateBallotRecord>(&text).is_ok());
}

#[test]
fn decode_errors_never_echo_payload_content() {
    let secret = "private-charter-text";
    let value = envelope_json(
        "UserMessage",
        json!({"clientMessageId": 1, "content": secret}),
    );
    let wrong_type = envelope_json("Paused", json!({"reason": secret}));
    for value in [value, wrong_type] {
        let error = serde_json::from_value::<GroupEventEnvelope>(value).unwrap_err();
        assert!(!error.to_string().contains(secret), "{error}");
    }
}
