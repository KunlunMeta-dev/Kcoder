//! Sealed ballots, evidence provenance and diagnostics.
use super::fixtures::*;
use crate::group_chat::*;
use serde_json::{Value, json};

fn keys_of(value: &Value, found: &mut Vec<String>) {
    match value {
        Value::Object(map) => {
            for (key, nested) in map {
                found.push(key.clone());
                keys_of(nested, found);
            }
        }
        Value::Array(items) => items.iter().for_each(|item| keys_of(item, found)),
        _ => {}
    }
}

#[test]
fn no_pre_reveal_event_can_contain_ballot_content() {
    // A settlement's receipt comes from a real sealed record holding the secrets.
    let record = sealed_record();
    assert_eq!(record.ballot.reason, SECRET_REASON);
    for event in pre_reveal_events() {
        let envelope = GroupEventEnvelope::new(7, 1000, event).unwrap();
        for json in [
            serde_json::to_string(&envelope).unwrap(),
            serde_json::to_string(&envelope.to_public()).unwrap(),
        ] {
            assert!(!json.contains(SECRET_CHOICE), "{}", envelope.kind());
            assert!(!json.contains(SECRET_REASON), "{}", envelope.kind());
        }
    }
}

#[test]
fn sealed_settlement_has_only_receipt_fields_before_reveal() {
    let json = settled_json(BALLOT_SUBMISSION);
    let submission = &json["payload"]["submission"];
    assert_eq!(submission["type"], "ballots_sealed");
    assert_eq!(
        submission["receipts"],
        json!([{
            "ballotRef": "ballot-1",
            "decisionId": "d1",
            "memberId": "m1",
            "optionRevision": 2,
            "ballotRevision": 1
        }])
    );
    let mut keys = Vec::new();
    keys_of(&json, &mut keys);
    for forbidden in ["choice", "ranking", "reason", "ballot", "ballots", "sha256"] {
        assert!(!keys.iter().any(|key| key == forbidden), "{forbidden}");
    }
}

#[test]
fn a_public_receipt_cannot_carry_choice_or_reason() {
    for (field, value) in [
        ("choice", json!({"kind": "abstain"})),
        ("ranking", json!(["o1"])),
        ("reason", json!(SECRET_REASON)),
        ("ballot", json!({})),
        ("contentSha256", json!(digest('a'))),
    ] {
        let mut json = settled_json(BALLOT_SUBMISSION);
        json["payload"]["submission"]["receipts"][0][field] = value;
        assert_eq!(
            GroupEventEnvelope::from_value(json),
            Err(GroupEventDecodeError::MalformedKnownPayload {
                kind: GroupEventKind::CallSettled,
                sequence: 7,
            }),
            "{field}"
        );
    }
}

#[test]
fn only_ballots_revealed_exposes_ballot_content() {
    let json = event_json(GroupEvent::BallotsRevealed(reveal()));
    let text = json.to_string();
    assert!(text.contains(SECRET_CHOICE) && text.contains(SECRET_REASON));
    let first = &json["payload"]["decisions"][0]["ballots"][0];
    assert_eq!(first["ballot"]["reason"], SECRET_REASON);
    assert_eq!(first["ballot"]["choice"]["kind"], "ranked");
    assert_eq!(
        json["payload"]["decisions"][0]["ballots"][1]["ballot"]["choice"]["kind"],
        "abstain"
    );
    assert_eq!(json["payload"]["decisions"][0]["tally"]["noResponse"], 1);
    assert_eq!(
        json["payload"]["eligibleMembers"],
        json!(["m1", "m2", "m3"])
    );
}

#[test]
fn private_ballot_rows_round_trip_as_a_separate_type() {
    let record = sealed_record();
    record.validate_shape().unwrap();
    let json = serde_json::to_value(&record).unwrap();
    assert_eq!(json["schemaVersion"], GROUP_CHAT_SCHEMA_VERSION);
    assert_eq!(json["ballotRef"], "ballot-1");
    assert_eq!(json["callId"], "call-ballot");
    assert_eq!(json["ballot"]["choice"]["kind"], "ranked");
    let decoded: PrivateBallotRecord = serde_json::from_value(json.clone()).unwrap();
    assert_eq!(decoded, record);

    let future: PrivateBallotRecord = serde_json::from_value(json!({
        "schemaVersion": 2,
        "ballotRef": "ballot-1",
        "callId": "call-ballot",
        "ballot": json["ballot"]
    }))
    .unwrap();
    assert!(future.validate_shape().is_err());

    // A private row must not be accepted as an event.
    assert!(GroupEventEnvelope::from_value(json).is_err());
}

#[test]
fn model_evidence_cannot_carry_an_excerpt_digest_or_verified_flag() {
    for extra in [
        json!({"excerpt": "forged"}),
        json!({"excerptSha256": digest('a')}),
        json!({"verified": true}),
        json!({"status": "verified"}),
    ] {
        let mut value = json!({"path": "crates/x.rs", "startLine": 10, "endLine": 12});
        for (key, field) in extra.as_object().unwrap() {
            value[key] = field.clone();
        }
        assert!(
            serde_json::from_value::<UnverifiedEvidenceRef>(value.clone()).is_err(),
            "{value}"
        );
        let mut json = settled_json(MESSAGE_SUBMISSION);
        json["payload"]["submission"]["evidence"][0] = value;
        assert!(GroupEventEnvelope::from_value(json).is_err());
    }
}

#[test]
fn a_model_shaped_submission_has_no_way_to_express_a_verified_excerpt() {
    let submission = AcceptedSubmission::MemberMessage(message());
    let json = serde_json::to_value(&submission).unwrap();
    let mut keys = Vec::new();
    keys_of(&json, &mut keys);
    for forbidden in ["excerpt", "excerptSha256", "status", "evidenceChecks"] {
        assert!(!keys.iter().any(|key| key == forbidden), "{forbidden}");
    }
    let mut forged = json;
    forged["evidenceChecks"] = json!([{"status": "verified"}]);
    assert!(serde_json::from_value::<AcceptedSubmission>(forged).is_err());
}

#[test]
fn verified_and_unverifiable_checks_survive_the_durable_envelope() {
    let json = settled_json(MESSAGE_SUBMISSION);
    let checks = &json["payload"]["evidenceChecks"];
    assert_eq!(checks[0]["status"], "verified");
    assert_eq!(checks[0]["excerptSha256"], digest('e'));
    assert_eq!(checks[1]["status"], "unverifiable");
    assert_eq!(checks[1]["reason"], "outside_workspace");

    let decoded = GroupEventEnvelope::from_value(json).unwrap();
    let Some(GroupEvent::CallSettled(settled)) = decoded.known_event() else {
        panic!("settlement did not decode");
    };
    assert!(settled.evidence_checks[0].is_verified());
    assert!(!settled.evidence_checks[1].is_verified());
    assert_eq!(settled.evidence_checks[0].reference(), &reference());
}

#[test]
fn durable_evidence_is_rechecked_on_decode() {
    let mut json = settled_json(MESSAGE_SUBMISSION);
    json["payload"]["evidenceChecks"][0]["excerptSha256"] = json!("forged");
    assert!(matches!(
        GroupEventEnvelope::from_value(json),
        Err(GroupEventDecodeError::InvalidKnownPayload { .. })
    ));
    let mut json = settled_json(MESSAGE_SUBMISSION);
    json["payload"]["evidenceChecks"][0]["reference"]["path"] = json!("other.rs");
    assert!(matches!(
        GroupEventEnvelope::from_value(json),
        Err(GroupEventDecodeError::InvalidKnownPayload {
            problem: "evidence checks do not match the submitted references",
            ..
        })
    ));
    let mut json = settled_json(MESSAGE_SUBMISSION);
    json["payload"]["evidenceChecks"][0]["verified"] = json!(true);
    assert!(GroupEventEnvelope::from_value(json).is_err());
}

#[test]
fn excerpts_stay_within_the_coordinator_limits() {
    let long = UnverifiedEvidenceRef {
        end_line: 10 + GROUP_MAX_EVIDENCE_EXCERPT_LINES,
        ..reference()
    };
    let build = |reference, text: &str| {
        VerifiedEvidenceExcerpt::from_coordinator_read(reference, text.into(), digest('a'))
    };
    assert!(build(long, "x").is_err());
    assert!(build(reference(), "").is_err());
    assert!(build(reference(), "1\n2\n3\n4\n").is_err());
    assert!(build(reference(), "1\n2\n3\n").is_ok());
}

#[test]
fn debug_output_never_contains_private_text() {
    let private = [
        SECRET_CHOICE,
        SECRET_REASON,
        MESSAGE_TEXT,
        CHARTER_TEXT,
        "确定存储方案",
        "fn verified",
        "遗漏少数意见",
        "摘要内容",
        "# 最终方案",
    ];
    let mut outputs = vec![
        format!("{:?}", charter()),
        format!("{:?}", room()),
        format!("{:?}", sealed_record()),
        format!("{:?}", sealed_record().ballot),
        format!("{:?}", secret_ranking()),
        format!("{:?}", reveal()),
        format!("{:?}", verified_check()),
        format!("{:?}", draft()),
    ];
    for (purpose, submission) in all_submissions() {
        outputs.push(format!("{submission:?}"));
        outputs.push(format!("{:?}", settled(purpose, submission)));
    }
    for event in all_events() {
        outputs.push(format!("{event:?}"));
        let envelope = GroupEventEnvelope::new(7, 1000, event).unwrap();
        outputs.push(format!("{envelope:?}"));
        outputs.push(format!("{:?}", envelope.to_public()));
    }
    let unknown = GroupEventEnvelope::from_value(json!({
        "schemaVersion": 2, "sequence": 7, "atMs": 1, "kind": "Later",
        "payload": {"text": MESSAGE_TEXT}
    }))
    .unwrap();
    outputs.push(format!("{unknown:?}"));
    outputs.push(format!("{:?}", unknown.unknown_event().unwrap()));
    for output in outputs {
        for text in private {
            assert!(!output.contains(text), "{output} exposes {text}");
        }
    }
}

#[test]
fn redaction_does_not_touch_normal_serialization() {
    let json = event_json(GroupEvent::RoomCreated(room())).to_string();
    assert!(json.contains(CHARTER_TEXT));
    assert!(
        settled_json(MESSAGE_SUBMISSION)
            .to_string()
            .contains(MESSAGE_TEXT)
    );
}
