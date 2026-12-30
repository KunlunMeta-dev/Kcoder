//! The optional json-schema feature covers the group-chat contract, and the envelope
//! schema agrees with runtime dispatch. `accepts` is a small test-only evaluator for
//! the draft-07 keywords these schemas use, because Types has no validator dependency.
//! It panics on any other keyword, so nothing is skipped by accident. The only keyword
//! it does not evaluate is `pattern`, which needs a regex engine; the fixture written by
//! `schema_fixture_can_be_exported_for_an_external_validator` covers that one.
use super::fixtures::*;
use crate::group_chat::*;
use schemars::schema_for;
use serde_json::{Value, json};
use std::cmp::Ordering;

const ANNOTATIONS: [&str; 8] = [
    "$schema",
    "title",
    "description",
    "definitions",
    "format",
    "pattern",
    "uniqueItems",
    "x-max-utf8-bytes",
];

fn type_matches(expected: &str, value: &Value) -> bool {
    match expected {
        "null" => value.is_null(),
        "boolean" => value.is_boolean(),
        "object" => value.is_object(),
        "array" => value.is_array(),
        "string" => value.is_string(),
        "number" => value.is_number(),
        "integer" => value.is_u64() || value.is_i64(),
        other => panic!("unsupported schema type {other}"),
    }
}

fn exact_integer(value: &Value) -> Option<i128> {
    value
        .as_u64()
        .map(i128::from)
        .or_else(|| value.as_i64().map(i128::from))
}

/// Integers compare exactly. Floats only reach this for fractions and values beyond
/// `u64`, which `type: integer` decides; the `u64` edge is proved on decimal text by
/// `frame_integer_bounds_are_exact_at_the_u64_edge`.
fn compare(value: &Value, bound: &Value) -> Option<Ordering> {
    if !value.is_number() {
        return None;
    }
    match (exact_integer(value), exact_integer(bound)) {
        (Some(value), Some(bound)) => Some(value.cmp(&bound)),
        _ => value.as_f64()?.partial_cmp(&bound.as_f64()?),
    }
}

fn accepts(root: &Value, schema: &Value, value: &Value) -> bool {
    let Some(rules) = schema.as_object() else {
        return schema.as_bool().expect("schema is an object or boolean");
    };
    let matches = |list: &Value| {
        list.as_array()
            .unwrap()
            .iter()
            .filter(|item| accepts(root, item, value))
            .count()
    };
    rules.iter().all(|(keyword, rule)| match keyword.as_str() {
        "$ref" => {
            let name = rule.as_str().unwrap().rsplit('/').next().unwrap();
            let target = &root["definitions"][name];
            assert!(!target.is_null(), "dangling reference {name}");
            accepts(root, target, value)
        }
        "type" => match rule {
            Value::Array(types) => types
                .iter()
                .any(|item| type_matches(item.as_str().unwrap(), value)),
            _ => type_matches(rule.as_str().unwrap(), value),
        },
        "const" => rule == value,
        "enum" => rule.as_array().unwrap().contains(value),
        "required" => value.as_object().is_none_or(|object| {
            let mut names = rule.as_array().unwrap().iter();
            names.all(|name| object.contains_key(name.as_str().unwrap()))
        }),
        "properties" => value.as_object().is_none_or(|object| {
            rule.as_object().unwrap().iter().all(|(name, property)| {
                object
                    .get(name)
                    .is_none_or(|item| accepts(root, property, item))
            })
        }),
        "additionalProperties" => value.as_object().is_none_or(|object| {
            let declared = rules.get("properties").and_then(Value::as_object);
            object
                .iter()
                .filter(|(name, _)| !declared.is_some_and(|known| known.contains_key(*name)))
                .all(|(_, item)| accepts(root, rule, item))
        }),
        "items" => value
            .as_array()
            .is_none_or(|items| items.iter().all(|item| accepts(root, rule, item))),
        "oneOf" => matches(rule) == 1,
        "anyOf" => matches(rule) >= 1,
        "allOf" => matches(rule) == rule.as_array().unwrap().len(),
        "not" => !accepts(root, rule, value),
        "minimum" => compare(value, rule).is_none_or(Ordering::is_ge),
        "maximum" => compare(value, rule).is_none_or(Ordering::is_le),
        "minLength" => value
            .as_str()
            .is_none_or(|text| text.chars().count() as u64 >= rule.as_u64().unwrap()),
        other if ANNOTATIONS.contains(&other) => true,
        other => panic!("unsupported schema keyword {other}"),
    })
}

fn envelope_schema() -> Value {
    serde_json::to_value(schema_for!(GroupEventEnvelope)).unwrap()
}

fn public_schema() -> Value {
    serde_json::to_value(schema_for!(PublicGroupEvent)).unwrap()
}

fn definition(schema: &Value, name: &str) -> Value {
    schema["definitions"][name].clone()
}

fn branch(schema: &Value, title: &str) -> Value {
    schema["oneOf"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["title"] == title)
        .unwrap_or_else(|| panic!("no {title} branch"))
        .clone()
}

fn branch_titles(schema: &Value, value: &Value) -> Vec<String> {
    schema["oneOf"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|item| accepts(schema, item, value))
        .map(|item| item["title"].as_str().unwrap().to_owned())
        .collect()
}

fn frame(schema_version: Value, kind: &str, payload: Value) -> Value {
    json!({
        "schemaVersion": schema_version,
        "sequence": 7,
        "atMs": 1000,
        "kind": kind,
        "payload": payload
    })
}

/// Records the runtime keeps, with the only schema branch each must match.
fn accepted_cases() -> Vec<(Value, &'static str)> {
    let mut cases: Vec<_> = all_events()
        .into_iter()
        .map(|event| (event_json(event), "known"))
        .collect();
    cases.extend([
        (frame(json!(1), "Later", json!({"any": 1})), "unknown_kind"),
        (
            json!({"schemaVersion": 1, "sequence": 7, "atMs": 0, "kind": "Later", "extra": [1]}),
            "unknown_kind",
        ),
        (
            frame(json!(2), "CallSettled", json!("redesigned")),
            "future_schema_version",
        ),
        (
            json!({"schemaVersion": u32::MAX, "sequence": u64::MAX, "atMs": 0, "kind": "未来"}),
            "future_schema_version",
        ),
    ]);
    for (version, kind, class) in FRAME_CLASSES {
        for (sequence, at_ms) in [(u64::MAX, 0), (1, u64::MAX), (u64::MAX, u64::MAX)] {
            let record = json!({
                "schemaVersion": version,
                "sequence": sequence,
                "atMs": at_ms,
                "kind": kind,
                "payload": {"reason": "user"}
            });
            cases.push((record, class));
        }
    }
    cases
}

/// One record shape for each runtime class, used at the `u64` edge.
const FRAME_CLASSES: [(u32, &str, &str); 3] = [
    (1, "Paused", "known"),
    (1, "Later", "unknown_kind"),
    (2, "Later", "future_schema_version"),
];

const U64_OVERFLOW: &str = "18446744073709551616";

/// Raw JSON text, because `Value` cannot hold an integer above `u64::MAX`.
fn frame_text(version: u32, kind: &str, sequence: &str, at_ms: &str) -> String {
    format!(
        r#"{{"schemaVersion":{version},"sequence":{sequence},"atMs":{at_ms},"kind":"{kind}","payload":{{"reason":"user"}}}}"#
    )
}

fn overflow_frames() -> Vec<String> {
    let max = u64::MAX.to_string();
    FRAME_CLASSES
        .iter()
        .flat_map(|(version, kind, _)| {
            [
                frame_text(*version, kind, U64_OVERFLOW, "0"),
                frame_text(*version, kind, "1", U64_OVERFLOW),
                frame_text(*version, kind, &max, U64_OVERFLOW),
            ]
        })
        .collect()
}

fn overflow_markers() -> Vec<String> {
    [(U64_OVERFLOW, "0"), ("1", U64_OVERFLOW)]
        .map(|(sequence, at_ms)| {
            format!(r#"{{"sequence":{sequence},"atMs":{at_ms},"withheld":"unknown_kind"}}"#)
        })
        .into()
}

/// Compares decimal digits, so no step can round.
fn decimal_at_most(digits: &str, bound: u64) -> bool {
    let bound = bound.to_string();
    (digits.len(), digits) <= (bound.len(), bound.as_str())
}

#[test]
fn frame_integer_bounds_are_exact_at_the_u64_edge() {
    for schema in [envelope_schema(), public_schema()] {
        let text = schema.to_string();
        assert!(text.contains(r#""maximum":18446744073709551615"#), "{text}");
        for (name, minimum) in [("GroupEventSequence", 1), ("GroupEventTimestamp", 0)] {
            let integer = definition(&schema, name);
            assert_eq!(integer["type"], "integer");
            assert_eq!(integer["minimum"].as_u64(), Some(minimum), "{name}");
            let bound = integer["maximum"].as_u64().expect("exact integer bound");
            assert_eq!(bound, u64::MAX, "{name}");
            assert!(decimal_at_most(&u64::MAX.to_string(), bound));
            assert!(!decimal_at_most(U64_OVERFLOW, bound));
            assert!(!decimal_at_most("99999999999999999999", bound));
            assert!(!decimal_at_most("100000000000000000000", bound));
        }
    }
}

#[test]
fn every_frame_branch_uses_the_exact_integer_definitions() {
    let sequence = json!({"$ref": "#/definitions/GroupEventSequence"});
    let timestamp = json!({"$ref": "#/definitions/GroupEventTimestamp"});
    let check = |frame: &Value| {
        assert_eq!(frame["properties"]["sequence"], sequence);
        assert_eq!(frame["properties"]["atMs"], timestamp);
    };
    for schema in [envelope_schema(), public_schema()] {
        branch(&schema, "known")["oneOf"]
            .as_array()
            .unwrap()
            .iter()
            .for_each(check);
    }
    let envelope = envelope_schema();
    check(&branch(&envelope, "unknown_kind"));
    check(&branch(&envelope, "future_schema_version"));
    check(&branch(&public_schema(), "withheld"));
}

#[test]
fn runtime_accepts_the_u64_edge_and_refuses_overflow_in_every_class() {
    let max = u64::MAX.to_string();
    for (version, kind, _) in FRAME_CLASSES {
        let text = frame_text(version, kind, &max, &max);
        let decoded: GroupEventEnvelope = serde_json::from_str(&text).unwrap();
        assert_eq!(decoded.sequence(), u64::MAX);
        assert_eq!(decoded.at_ms(), u64::MAX);
        assert_eq!(
            serde_json::to_value(&decoded).unwrap()["sequence"],
            json!(u64::MAX)
        );
        assert_eq!(decoded.to_public().sequence(), u64::MAX);
    }
    for text in overflow_frames() {
        assert!(
            serde_json::from_str::<GroupEventEnvelope>(&text).is_err(),
            "{text}"
        );
    }
}

#[test]
fn public_markers_stay_within_the_exact_bounds() {
    let schema = public_schema();
    let record = json!({
        "schemaVersion": 1, "sequence": u64::MAX, "atMs": u64::MAX, "kind": "Later"
    });
    let public = GroupEventEnvelope::from_value(record).unwrap().to_public();
    let value = serde_json::to_value(&public).unwrap();
    assert_eq!(branch_titles(&schema, &value), ["withheld"], "{value}");
}

/// Records the runtime refuses, for reasons a schema can also express.
fn rejected_cases() -> Vec<(&'static str, Value)> {
    let paused = event_json(GroupEvent::Paused(Paused {
        reason: PauseReason::User,
    }));
    let with = |field: &str, value: Value| {
        let mut record = paused.clone();
        record[field] = value;
        record
    };
    let without = |field: &str| {
        let mut record = paused.clone();
        record.as_object_mut().unwrap().remove(field);
        record
    };
    let mut cases = vec![
        (
            "known payload of the wrong type",
            frame(json!(1), "UserMessage", json!(3)),
        ),
        (
            "known payload missing fields",
            frame(json!(1), "UserMessage", json!({})),
        ),
        (
            "known payload with a new label",
            frame(json!(1), "Paused", json!({"reason": "later"})),
        ),
        ("known payload with an extra field", {
            let mut record = paused.clone();
            record["payload"]["extra"] = json!(1);
            record
        }),
        ("known record without a payload", without("payload")),
        (
            "known record with an extra frame field",
            with("ballots", json!([])),
        ),
        ("schema version zero", with("schemaVersion", json!(0))),
        ("schema version as text", with("schemaVersion", json!("1"))),
        (
            "schema version above u32",
            with("schemaVersion", json!(u64::from(u32::MAX) + 1)),
        ),
        ("sequence zero", with("sequence", json!(0))),
        ("negative sequence", with("sequence", json!(-1))),
        ("fractional timestamp", with("atMs", json!(1.5))),
        ("empty kind", with("kind", json!(""))),
        ("kind of the wrong type", with("kind", json!(4))),
        ("unknown record with sequence zero", {
            let mut record = frame(json!(1), "Later", json!({}));
            record["sequence"] = json!(0);
            record
        }),
        ("future record with a bad timestamp", {
            let mut record = frame(json!(2), "Later", json!({}));
            record["atMs"] = json!("now");
            record
        }),
    ];
    for field in ["schemaVersion", "sequence", "atMs", "kind"] {
        cases.push(("missing frame field", without(field)));
    }
    let mut receipt = settled_json(BALLOT_SUBMISSION);
    receipt["payload"]["submission"]["receipts"][0]["choice"] = json!({"kind": "abstain"});
    cases.push(("receipt with a choice", receipt));
    let mut submission = settled_json(MESSAGE_SUBMISSION);
    submission["payload"]["submission"]["extra"] = json!(1);
    cases.push(("submission with an extra field", submission));
    let mut check = settled_json(MESSAGE_SUBMISSION);
    check["payload"]["evidenceChecks"][1]["verified"] = json!(true);
    cases.push(("evidence check with an extra field", check));
    let mut purpose = settled_json(0);
    purpose["payload"]["purpose"] =
        json!({"type": "floor_bid", "round_sequence": 8, "bid_generation": 2});
    cases.push(("purpose with snake_case fields", purpose));
    cases
}

#[test]
fn envelope_schema_has_three_exclusive_branches_for_the_runtime_classes() {
    let schema = envelope_schema();
    let titles: Vec<_> = schema["oneOf"]
        .as_array()
        .unwrap()
        .iter()
        .map(|item| item["title"].as_str().unwrap())
        .collect();
    assert_eq!(titles, ["known", "unknown_kind", "future_schema_version"]);
    assert_eq!(
        branch(&schema, "known")["oneOf"].as_array().unwrap().len(),
        GroupEventKind::ALL.len()
    );

    let unknown = branch(&schema, "unknown_kind");
    let excluded = unknown["properties"]["kind"]["not"]["enum"]
        .as_array()
        .unwrap();
    for kind in GroupEventKind::ALL {
        assert!(excluded.contains(&json!(kind.as_str())), "{kind:?}");
    }
    let future = branch(&schema, "future_schema_version");
    assert_eq!(
        future["properties"]["schemaVersion"]["minimum"].as_f64(),
        Some(f64::from(GROUP_CHAT_SCHEMA_VERSION + 1))
    );
}

#[test]
fn every_known_variant_is_closed_with_the_full_frame() {
    let schema = envelope_schema();
    for variant in branch(&schema, "known")["oneOf"].as_array().unwrap() {
        assert_eq!(variant["additionalProperties"], json!(false));
        assert_eq!(variant["properties"]["schemaVersion"]["const"], json!(1));
        assert_eq!(
            definition(&schema, "GroupEventSequence")["minimum"],
            json!(1)
        );
        let mut required: Vec<_> = variant["required"]
            .as_array()
            .unwrap()
            .iter()
            .map(|name| name.as_str().unwrap())
            .collect();
        required.sort_unstable();
        assert_eq!(
            required,
            ["atMs", "kind", "payload", "schemaVersion", "sequence"]
        );
    }
}

#[test]
fn accepted_records_match_exactly_one_branch_and_the_runtime_class() {
    let schema = envelope_schema();
    for (value, expected) in accepted_cases() {
        assert_eq!(branch_titles(&schema, &value), [expected], "{value}");
        assert!(accepts(&schema, &schema, &value), "{value}");
        let decoded = GroupEventEnvelope::from_value(value.clone()).unwrap();
        let class = serde_json::to_value(decoded.compatibility()).unwrap();
        match expected {
            "known" => assert_eq!(class, "known"),
            label => assert_eq!(class, label),
        }
    }
}

#[test]
fn rejected_records_match_no_branch_and_fail_at_runtime() {
    let schema = envelope_schema();
    for (why, value) in rejected_cases() {
        assert_eq!(
            branch_titles(&schema, &value),
            Vec::<String>::new(),
            "{why}: {value}"
        );
        assert!(!accepts(&schema, &schema, &value), "{why}");
        assert!(GroupEventEnvelope::from_value(value).is_err(), "{why}");
    }
}

#[test]
fn every_known_kind_refuses_the_unknown_branch_with_any_bad_payload() {
    let schema = envelope_schema();
    for kind in GroupEventKind::ALL {
        let value = frame(json!(1), kind.as_str(), json!(17));
        assert!(!accepts(&schema, &schema, &value), "{}", kind.as_str());
        assert!(GroupEventEnvelope::from_value(value).is_err());
    }
}

#[test]
fn semantic_rules_stay_at_runtime_and_the_schema_does_not_claim_them() {
    let schema = envelope_schema();
    let mut importance = settled_json(0);
    importance["payload"]["submission"]["importance"] = json!(6);
    let mut empty_id = event_json(GroupEvent::RoomCreated(room()));
    empty_id["payload"]["roomId"] = json!("");
    let mut undercounted = settled_json(0);
    undercounted["payload"]["usage"]["totalTokens"] = json!(1);
    for value in [importance, empty_id, undercounted] {
        assert!(accepts(&schema, &schema, &value), "{value}");
        assert!(matches!(
            GroupEventEnvelope::from_value(value),
            Err(GroupEventDecodeError::InvalidKnownPayload { .. })
        ));
    }
}

#[test]
fn public_schema_allows_known_records_and_markers_but_never_raw_unknown_ones() {
    let schema = public_schema();
    for event in all_events() {
        let public = GroupEventEnvelope::new(7, 1000, event).unwrap().to_public();
        let value = serde_json::to_value(&public).unwrap();
        assert_eq!(branch_titles(&schema, &value), ["known"], "{value}");
    }
    for (version, kind) in [(1, "Later"), (2, "UserMessage")] {
        let record = frame(json!(version), kind, json!({"text": "private"}));
        assert!(!accepts(&schema, &schema, &record), "{record}");
        let public = GroupEventEnvelope::from_value(record).unwrap().to_public();
        let value = serde_json::to_value(&public).unwrap();
        assert_eq!(branch_titles(&schema, &value), ["withheld"], "{value}");
    }
    for marker in [
        json!({"sequence": 7, "atMs": 1, "withheld": "known"}),
        json!({"sequence": 0, "atMs": 1, "withheld": "unknown_kind"}),
        json!({"sequence": 7, "atMs": 1, "withheld": "unknown_kind", "payload": {}}),
    ] {
        assert!(!accepts(&schema, &schema, &marker), "{marker}");
    }
}

#[test]
fn schema_keeps_receipts_closed_and_private_ballots_separate() {
    let schema = envelope_schema();
    let receipt = definition(&schema, "SealedBallotReceipt");
    assert_eq!(receipt["additionalProperties"], json!(false));
    let properties = receipt["properties"].as_object().unwrap();
    for forbidden in ["choice", "ranking", "reason"] {
        assert!(!properties.contains_key(forbidden), "{forbidden}");
    }
    assert!(
        !schema["definitions"]
            .as_object()
            .unwrap()
            .contains_key("PrivateBallotRecord")
    );

    let private = serde_json::to_value(schema_for!(PrivateBallotRecord)).unwrap();
    assert_eq!(private["additionalProperties"], json!(false));
    assert!(
        private["properties"]
            .as_object()
            .unwrap()
            .contains_key("ballot")
    );
    let row = serde_json::to_value(sealed_record()).unwrap();
    assert!(accepts(&private, &private, &row));
    assert!(!accepts(&schema, &schema, &row));
}

#[test]
fn schema_separates_model_references_from_verified_excerpts() {
    let schema = envelope_schema();
    let reference = definition(&schema, "UnverifiedEvidenceRef");
    assert_eq!(reference["additionalProperties"], json!(false));
    assert!(
        !reference["properties"]
            .as_object()
            .unwrap()
            .contains_key("excerpt")
    );
    let submission = definition(&schema, "AcceptedMemberMessage").to_string();
    assert!(!submission.contains("excerpt"));
    assert!(
        definition(&schema, "GroupEvidenceCheck")
            .to_string()
            .contains("excerptSha256")
    );
    let mut forged = settled_json(MESSAGE_SUBMISSION);
    forged["payload"]["submission"]["evidence"][0]["excerpt"] = json!("forged");
    assert!(!accepts(&schema, &schema, &forged));
}

#[test]
fn schema_is_available_for_room_and_projection_types() {
    let room_schema = serde_json::to_value(schema_for!(GroupRoomConfiguration)).unwrap();
    let required = room_schema["required"].as_array().unwrap();
    assert!(required.contains(&json!("author")));
    assert!(required.contains(&json!("charterRevision")));
    assert_eq!(room_schema["additionalProperties"], json!(false));
    let value = serde_json::to_value(room()).unwrap();
    assert!(accepts(&room_schema, &room_schema, &value));

    let member = definition(&room_schema, "GroupMemberProfile");
    assert!(
        member["required"]
            .as_array()
            .unwrap()
            .contains(&json!("modelSelection"))
    );
    let selection = definition(&room_schema, "GroupModelSelection");
    assert_eq!(selection["required"], json!(["model", "provider"]));
    assert!(room_schema.to_string().contains("definitionSha256"));

    let state = serde_json::to_value(schema_for!(GroupRoomState)).unwrap();
    let mut properties = Vec::new();
    property_names(&state, &mut properties);
    assert!(properties.iter().any(|name| name == "bidGeneration"));
    for name in &properties {
        let name = name.to_lowercase();
        assert!(
            !name.contains("deadline") && !name.contains("ranking"),
            "{name}"
        );
    }
}

fn property_names(schema: &Value, found: &mut Vec<String>) {
    match schema {
        Value::Object(map) => {
            for (key, nested) in map {
                if key == "properties" {
                    found.extend(nested.as_object().unwrap().keys().cloned());
                }
                property_names(nested, found);
            }
        }
        Value::Array(items) => items.iter().for_each(|item| property_names(item, found)),
        _ => {}
    }
}

#[test]
fn schema_labels_match_the_wire() {
    let usage = serde_json::to_value(schema_for!(GroupCallUsage)).unwrap();
    for (value, expected) in [
        (json!({"accuracy": "unknown"}), true),
        (json!({"accuracy": "unknown", "totalTokens": 0}), false),
        (
            json!({"accuracy": "measured", "totalTokens": 3, "inputTokens": 1, "outputTokens": 2}),
            true,
        ),
        (
            json!({"accuracy": "measured", "inputTokens": 1, "outputTokens": 2}),
            false,
        ),
    ] {
        assert_eq!(accepts(&usage, &usage, &value), expected, "{value}");
    }
    let outcome = serde_json::to_value(schema_for!(GroupCallOutcome)).unwrap();
    assert_eq!(
        outcome["enum"],
        json!([
            "submitted",
            "no_submission",
            "timeout",
            "rate_limited",
            "provider_error",
            "cancelled"
        ])
    );
    // Documented variants come out as one single-value schema each.
    let effect = serde_json::to_value(schema_for!(GroupResponseEffect)).unwrap();
    let labels: Vec<&Value> = effect["oneOf"]
        .as_array()
        .unwrap()
        .iter()
        .map(|variant| &variant["enum"][0])
        .collect();
    assert_eq!(
        labels,
        [&json!("responded"), &json!("missed"), &json!("not_counted")]
    );
    let settled = serde_json::to_value(schema_for!(CallSettled)).unwrap();
    assert!(settled["properties"].get("responseEffect").is_some());
    assert!(
        !settled["required"]
            .as_array()
            .unwrap()
            .contains(&json!("responseEffect")),
        "rows written before accounting must keep matching"
    );
}

/// Regression: schemars 0.8 ignores `rename_all_fields`, which left struct-variant
/// fields in snake_case in the schema while the wire used camelCase.
#[test]
fn schema_property_names_are_the_wire_names() {
    for schema in [
        envelope_schema(),
        public_schema(),
        serde_json::to_value(schema_for!(GroupRoomState)).unwrap(),
        serde_json::to_value(schema_for!(PrivateBallotRecord)).unwrap(),
    ] {
        let mut properties = Vec::new();
        property_names(&schema, &mut properties);
        assert!(properties.iter().any(|name| name.len() > 1));
        for name in properties {
            assert!(!name.contains('_'), "{name}");
        }
    }
}

/// Regression: tagged enums lose `additionalProperties: false` when variants merge
/// unless the enum itself denies unknown fields.
#[test]
fn every_tagged_object_in_the_envelope_schema_is_closed() {
    let schema = envelope_schema();
    let state = serde_json::to_value(schema_for!(GroupRoomState)).unwrap();
    for (schema, name) in [
        (&schema, "AcceptedSubmission"),
        (&schema, "GroupEvidenceCheck"),
        (&schema, "GroupCallPurpose"),
        (&schema, "GroupCallUsage"),
        (&schema, "WorkspaceBaseline"),
        (&schema, "BallotChoice"),
        (&state, "MemberStatus"),
    ] {
        let tagged = definition(schema, name);
        for variant in tagged["oneOf"].as_array().expect(name) {
            assert_eq!(variant["additionalProperties"], json!(false), "{name}");
        }
    }
}

/// Set `KCODER_GROUP_CHAT_SCHEMA_FIXTURE` to a file path to write the schemas and the
/// verdict cases, for checking with a full JSON Schema validator.
#[test]
fn schema_fixture_can_be_exported_for_an_external_validator() {
    let Some(path) = std::env::var_os("KCODER_GROUP_CHAT_SCHEMA_FIXTURE") else {
        return;
    };
    let accepted: Vec<_> = accepted_cases()
        .into_iter()
        .map(|(value, _)| value)
        .collect();
    let rejected: Vec<_> = rejected_cases()
        .into_iter()
        .map(|(why, value)| json!({"why": why, "value": value}))
        .collect();
    let fixture = json!({
        "envelopeSchema": envelope_schema(),
        "publicSchema": public_schema(),
        "accepted": accepted,
        "rejected": rejected,
        // Only `pattern` can reject these; the test evaluator does not run it.
        "rejectedByPattern": [
            frame(json!(1), " Later", json!({})),
            frame(json!(2), "two\nlines", json!({})),
        ],
        // Raw JSON text: `Value` cannot hold these integers. Parse before validating.
        "rejectedJsonText": overflow_frames(),
        "publicRejectedJsonText": overflow_markers(),
    });
    std::fs::write(path, serde_json::to_vec_pretty(&fixture).unwrap()).unwrap();
}
