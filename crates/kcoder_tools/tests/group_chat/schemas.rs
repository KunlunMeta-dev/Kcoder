//! Schemas are checked with the current `jsonschema` crate, and the tool must agree with
//! it on every shape case: what the schema accepts the tool parses, and what it rejects
//! the tool rejects with a sanitized message.
use super::support::*;
use kcoder_tools::group_chat::{GROUP_SUBMISSION_MAX_LIST_ITEMS, GroupSubmissionToolName};
use serde_json::{Value, json};
use std::collections::BTreeSet;

const SECRET: &str = "PRIVATE-SENTINEL-7f3a";

#[test]
fn decision_tools_separate_result_checks_from_requested_execution() {
    let fork = Fork::new();
    let decisions = tool(&tools_for(&fork, "decisions"), "ProposeDecisions");
    assert!(decisions.description().contains("unique result"));
    let plan = tool(&tools_for(&fork, "plan"), "SubmitPlan");
    assert!(plan.description().contains("actions: []"));
    assert!(plan.description().contains("requested future work"));
    assert!(
        plan.input_schema()["properties"]["actions"]["description"]
            .as_str()
            .unwrap()
            .contains("choice alone")
    );
    let audit = tool(&tools_for(&fork, "audit"), "SubmitAudit");
    assert!(audit.description().contains("unrequested execution steps"));
}

#[test]
fn ballot_description_names_only_the_options_for_each_frozen_decision() {
    let fork = Fork::new();
    let ballot = tool(&tools_for(&fork, "ballot"), "SubmitBallot");
    let description = ballot.description();
    assert!(description.contains(r#"{"decision":"d1","optionIds":["o1","o2"]}"#));
    assert!(description.contains(r#"{"decision":"d2","optionIds":["o3","o4","o5"]}"#));
}
fn schema_of(name: &str) -> Value {
    let (kind, _) = valid_case(name);
    tool(&tools_for(&Fork::new(), kind), name).input_schema()
}

#[test]
fn review_binding_advertises_only_the_other_proposals_and_exact_coverage() {
    let schema = schema_of("SubmitReview");
    let reviews = &schema["properties"]["reviews"];
    assert_eq!(reviews["minItems"], 2);
    assert_eq!(reviews["maxItems"], 2);
    assert_eq!(
        schema["definitions"]["ReviewItemInput"]["properties"]["proposal"]["enum"],
        json!(["Proposal 2", "Proposal 3"])
    );
}

fn names(value: &Value) -> BTreeSet<String> {
    match value {
        Value::Object(map) => map.keys().cloned().collect(),
        Value::Array(items) => items
            .iter()
            .filter_map(Value::as_str)
            .map(str::to_string)
            .collect(),
        _ => BTreeSet::new(),
    }
}

fn set(items: &[&str]) -> BTreeSet<String> {
    items.iter().map(|item| item.to_string()).collect()
}

/// (definition or root, properties, required)
type Shape = (
    &'static str,
    &'static [&'static str],
    &'static [&'static str],
);

fn expected_shapes(name: &str) -> Vec<Shape> {
    match name {
        "RequestFloor" => vec![(
            "",
            &["tag", "importance", "reason"],
            &["tag", "importance", "reason"],
        )],
        "PassTurn" => vec![("", &["reason"], &[])],
        "PostMessage" => vec![
            (
                "",
                &[
                    "content",
                    "mentions",
                    "questionForUser",
                    "stanceChange",
                    "evidence",
                ],
                &["content"],
            ),
            (
                "StanceChangeInput",
                &["from", "to", "evidence"],
                &["from", "to", "evidence"],
            ),
            (
                "EvidenceInput",
                &["path", "startLine", "endLine"],
                &["path", "startLine", "endLine"],
            ),
        ],
        "SubmitProposal" => vec![(
            "",
            &["title", "summary", "markdown", "assumptions", "risks"],
            &["title", "summary", "markdown", "assumptions", "risks"],
        )],
        "SubmitReview" => vec![
            ("", &["reviews"], &["reviews"]),
            (
                "ReviewItemInput",
                &["proposal", "strengths", "problems", "questions"],
                &["proposal"],
            ),
        ],
        "ProposeDecisions" => vec![
            ("", &["decisions", "agreed"], &["decisions"]),
            (
                "DecisionInput",
                &["question", "options"],
                &["question", "options"],
            ),
            ("DecisionOptionInput", &["label", "detail"], &["label"]),
        ],
        "SubmitBallot" => vec![
            ("", &["votes"], &["votes"]),
            (
                "VoteInput",
                &["decision", "ranking", "abstain", "reason"],
                &["decision", "ranking", "abstain", "reason"],
            ),
        ],
        "SubmitPlan" => vec![
            (
                "",
                &["conclusion", "actions", "markdown", "decisionCoverage"],
                &["conclusion", "actions", "markdown", "decisionCoverage"],
            ),
            (
                "PlanActionInput",
                &["step", "verification"],
                &["step", "verification"],
            ),
            (
                "CoverageInput",
                &["decision", "section"],
                &["decision", "section"],
            ),
        ],
        "SubmitAudit" => vec![
            ("", &["faithful", "issues"], &["faithful", "issues"]),
            ("AuditIssueInput", &["decision", "problem"], &["problem"]),
        ],
        "SubmitConvergence" => vec![("", &["close", "reason"], &["close", "reason"])],
        "SubmitArbitration" => vec![
            ("", &["resolutions"], &["resolutions"]),
            (
                "ArbitrationInput",
                &["decision", "chosen", "rationale"],
                &["decision", "chosen", "rationale"],
            ),
        ],
        other => panic!("unknown tool {other}"),
    }
}

#[test]
fn schemas_have_the_exact_fields_and_reject_unknown_fields_at_every_level() {
    for name in GroupSubmissionToolName::ALL {
        let schema = schema_of(name.as_str());
        assert_eq!(schema["type"], "object", "{name}");
        assert!(schema.get("$schema").is_none(), "{name}");
        for (definition, properties, required) in expected_shapes(name.as_str()) {
            let node = if definition.is_empty() {
                &schema
            } else {
                &schema["definitions"][definition]
            };
            assert_eq!(
                names(&node["properties"]),
                set(properties),
                "{name} {definition}"
            );
            assert_eq!(
                names(&node["required"]),
                set(required),
                "{name} {definition}"
            );
            assert_eq!(node["additionalProperties"], false, "{name} {definition}");
        }
        // Every object definition that exists is covered above and closed.
        if let Some(definitions) = schema["definitions"].as_object() {
            for (key, definition) in definitions {
                if definition["type"] == "object" {
                    assert_eq!(definition["additionalProperties"], false, "{name} {key}");
                }
            }
        }
        jsonschema::validator_for(&schema).expect("schema compiles");
    }
}

#[test]
fn list_bounds_in_schemas_match_the_documented_limit() {
    let bound = json!(GROUP_SUBMISSION_MAX_LIST_ITEMS);
    let proposal = schema_of("SubmitProposal");
    assert_eq!(proposal["properties"]["assumptions"]["maxItems"], bound);
    assert_eq!(proposal["properties"]["risks"]["maxItems"], bound);
    let decisions = schema_of("ProposeDecisions");
    assert_eq!(
        decisions["definitions"]["DecisionInput"]["properties"]["options"]["minItems"],
        2
    );
    assert_eq!(
        decisions["definitions"]["DecisionInput"]["properties"]["options"]["maxItems"],
        bound
    );
    let message = schema_of("PostMessage");
    assert_eq!(message["properties"]["evidence"]["maxItems"], 5);
    let floor = schema_of("RequestFloor");
    assert_eq!(floor["properties"]["importance"]["minimum"], 1.0);
    assert_eq!(floor["properties"]["importance"]["maximum"], 5.0);
    assert_eq!(
        names(&floor["definitions"]["BidTagInput"]["enum"]),
        set(&["add", "challenge", "object"])
    );
}

/// Keywords the tool's shape checker implements. Anything else would be a bound the
/// tool silently ignores while claiming to mirror its schema.
const SUPPORTED_KEYWORDS: &[&str] = &[
    "$ref",
    "additionalProperties",
    "allOf",
    "anyOf",
    "default",
    "definitions",
    "description",
    "enum",
    "format",
    "items",
    "maxItems",
    "maxLength",
    "maximum",
    "minItems",
    "minLength",
    "minimum",
    "properties",
    "required",
    "type",
];

/// Visits every schema node with its JSON pointer.
fn visit<'a>(node: &'a Value, pointer: String, out: &mut Vec<(String, &'a Value)>) {
    let Some(map) = node.as_object() else { return };
    out.push((pointer.clone(), node));
    for (key, child) in map {
        match key.as_str() {
            "properties" | "definitions" => {
                for (name, sub) in child.as_object().unwrap() {
                    visit(sub, format!("{pointer}/{key}/{name}"), out);
                }
            }
            "items" => visit(child, format!("{pointer}/items"), out),
            "allOf" | "anyOf" => {
                for (index, sub) in child.as_array().unwrap().iter().enumerate() {
                    visit(sub, format!("{pointer}/{key}/{index}"), out);
                }
            }
            _ => {}
        }
    }
}

fn nodes(schema: &Value) -> Vec<(String, &Value)> {
    let mut out = Vec::new();
    visit(schema, String::new(), &mut out);
    out
}

#[test]
fn schemas_use_only_keywords_the_shape_checker_enforces() {
    for name in GroupSubmissionToolName::ALL {
        let schema = schema_of(name.as_str());
        for (pointer, node) in nodes(&schema) {
            for key in node.as_object().unwrap().keys() {
                assert!(
                    SUPPORTED_KEYWORDS.contains(&key.as_str()),
                    "{name}{pointer}: unsupported keyword {key}"
                );
            }
        }
    }
}

#[test]
fn every_free_text_string_has_a_published_unicode_bound() {
    // Identifier strings are bounded by exact resolution against host labels instead.
    let identifiers = [
        "PostMessage/properties/mentions/items",
        "SubmitBallot/definitions/VoteInput/properties/decision",
        "SubmitBallot/definitions/VoteInput/properties/ranking/items",
        "SubmitPlan/definitions/CoverageInput/properties/decision",
        "SubmitAudit/definitions/AuditIssueInput/properties/decision",
        "SubmitArbitration/definitions/ArbitrationInput/properties/decision",
        "SubmitArbitration/definitions/ArbitrationInput/properties/chosen",
    ];
    let mut unbounded = Vec::new();
    for name in GroupSubmissionToolName::ALL {
        let schema = schema_of(name.as_str());
        for (pointer, node) in nodes(&schema) {
            let is_string = match &node["type"] {
                Value::String(kind) => kind == "string",
                Value::Array(kinds) => kinds.contains(&json!("string")),
                _ => false,
            };
            if is_string && node.get("enum").is_none() && node.get("maxLength").is_none() {
                unbounded.push(format!("{name}{pointer}"));
            }
        }
    }
    unbounded.sort();
    let mut expected: Vec<_> = identifiers.iter().map(|item| item.to_string()).collect();
    expected.sort();
    assert_eq!(unbounded, expected);
}

#[test]
fn room_policy_limits_are_published_per_call_and_descriptions_state_them() {
    let fork = Fork::new();
    let speak = tools_for(&fork, "speak");
    let message = tool(&speak, "PostMessage");
    assert_eq!(
        message.input_schema()["properties"]["content"]["maxLength"],
        10
    );
    assert!(
        message
            .description()
            .contains("content allows at most 10 Unicode characters")
    );
    assert!(message.description().contains("maxLength"));
    let proposal = tool(&tools_for(&fork, "proposal"), "SubmitProposal");
    assert_eq!(
        proposal.input_schema()["properties"]["markdown"]["maxLength"],
        12
    );
    assert!(
        proposal
            .description()
            .contains("markdown allows at most 12 Unicode characters")
    );
    let plan = tool(&tools_for(&fork, "plan"), "SubmitPlan");
    assert_eq!(
        plan.input_schema()["properties"]["markdown"]["maxLength"],
        131_072
    );
    assert!(plan.description().contains("131072"));
    assert_eq!(
        plan.input_schema()["definitions"]["CoverageInput"]["properties"]["section"]["maxLength"],
        8_000
    );

    // A large but valid u32 policy is published as is, not capped by a global limit.
    let mut request = request_for(&fork, "speak");
    request.policy.max_speech_chars = u32::MAX;
    let wide = kcoder_tools::group_chat::GroupCallTools::new(request).unwrap();
    assert_eq!(
        tool(&wide, "PostMessage").input_schema()["properties"]["content"]["maxLength"],
        json!(u32::MAX)
    );
    // Two calls with different policies keep their own stable schemas.
    assert_eq!(message.input_schema(), message.input_schema());
    assert_ne!(
        message.input_schema(),
        tool(&wide, "PostMessage").input_schema()
    );
}

async fn both(kind: &str, name: &str, input: Value) -> (bool, bool) {
    let schema = schema_of_kind(kind, name);
    let schema_ok = jsonschema::validator_for(&schema).unwrap().is_valid(&input);
    let fork = Fork::new();
    let tools = tools_for(&fork, kind);
    let tool_ok = call(&tools, name, input, &fork).await.is_ok();
    (schema_ok, tool_ok)
}

fn schema_of_kind(kind: &str, name: &str) -> Value {
    tool(&tools_for(&Fork::new(), kind), name).input_schema()
}

#[tokio::test]
async fn external_validator_and_tool_agree_on_integer_and_unicode_bounds() {
    let line = |start: u64, end: u64| json!({"content": "x", "evidence": [{"path": "a", "startLine": start, "endLine": end}]});
    let max = u64::from(u32::MAX);
    assert_eq!(
        both("speak", "PostMessage", line(max, max)).await,
        (true, true)
    );
    assert_eq!(
        both("speak", "PostMessage", line(max + 1, max + 1)).await,
        (false, false)
    );
    assert_eq!(
        both("speak", "PostMessage", line(1, max + 1)).await,
        (false, false)
    );

    // Character counts are Unicode scalars: 10 four-byte emoji fit a 10-character limit.
    let content = |text: String| json!({"content": text});
    assert_eq!(
        both("speak", "PostMessage", content("😀".repeat(10))).await,
        (true, true)
    );
    assert_eq!(
        both("speak", "PostMessage", content("😀".repeat(11))).await,
        (false, false)
    );

    let reason = |text: String| {
        json!({"votes": [
            {"decision": "d1", "ranking": ["o1", "o2"], "abstain": false, "reason": text},
            {"decision": "d2", "ranking": [], "abstain": true, "reason": ""}
        ]})
    };
    assert_eq!(
        both("ballot", "SubmitBallot", reason("界".repeat(8_000))).await,
        (true, true)
    );
    assert_eq!(
        both("ballot", "SubmitBallot", reason("界".repeat(8_001))).await,
        (false, false)
    );

    let plan = |text: String| {
        json!({"conclusion": "c", "actions": [{"step": "s", "verification": "v"}], "markdown": text, "decisionCoverage": [
            {"decision": "d1", "section": "S"}, {"decision": "d2", "section": "S"}
        ]})
    };
    assert_eq!(
        both("plan", "SubmitPlan", plan("é".repeat(131_072))).await,
        (true, true)
    );
    assert_eq!(
        both("plan", "SubmitPlan", plan("é".repeat(131_073))).await,
        (false, false)
    );

    let proposal = |markdown: String| json!({"title": "t", "summary": "", "markdown": markdown, "assumptions": [], "risks": []});
    assert_eq!(
        both("proposal", "SubmitProposal", proposal("ß".repeat(12))).await,
        (true, true)
    );
    assert_eq!(
        both("proposal", "SubmitProposal", proposal("ß".repeat(13))).await,
        (false, false)
    );
}

#[tokio::test]
async fn schema_is_deliberately_weaker_than_domain_semantics() {
    // Each input is schema-valid; only the tool's semantic check rejects it.
    for (kind, name, input) in [
        ("speak", "PostMessage", json!({"content": "   "})),
        (
            "speak",
            "PostMessage",
            json!({"content": "x", "mentions": ["Model Name"]}),
        ),
        (
            "speak",
            "PostMessage",
            json!({"content": "x", "evidence": [{"path": "a", "startLine": 1, "endLine": 41}]}),
        ),
        (
            "review",
            "SubmitReview",
            json!({"reviews": [{"proposal": "Proposal 2"}, {"proposal": "Proposal 2"}]}),
        ),
        (
            "ballot",
            "SubmitBallot",
            json!({"votes": [{"decision": "d1", "ranking": ["o1"], "abstain": false, "reason": "r"}]}),
        ),
        (
            "plan",
            "SubmitPlan",
            json!({"conclusion": "c", "actions": [{"step": "s", "verification": "v"}], "markdown": "m", "decisionCoverage": []}),
        ),
        (
            "audit",
            "SubmitAudit",
            json!({"faithful": true, "issues": [{"problem": "p"}]}),
        ),
    ] {
        assert_eq!(both(kind, name, input).await, (true, false), "{name}");
    }
}

fn with(mut base: Value, pointer: &str, value: Value) -> Value {
    let (parent, key) = pointer.rsplit_once('/').unwrap();
    let target = base.pointer_mut(parent).unwrap();
    match target {
        Value::Object(map) => {
            map.insert(key.to_string(), value);
        }
        Value::Array(items) => items[key.parse::<usize>().unwrap()] = value,
        _ => panic!("bad pointer"),
    }
    base
}

fn without(mut base: Value, pointer: &str) -> Value {
    let (parent, key) = pointer.rsplit_once('/').unwrap();
    base.pointer_mut(parent)
        .unwrap()
        .as_object_mut()
        .unwrap()
        .remove(key);
    base
}

/// Shape-invalid variants of each valid input. Each one plants the sentinel as an
/// unknown property name or as a wrongly typed value.
fn shape_invalid(name: &str) -> Vec<Value> {
    let (_, valid) = valid_case(name);
    let unknown =
        |pointer: &str| with(valid.clone(), &format!("{pointer}/{SECRET}"), json!(SECRET));
    let typed = |pointer: &str, value: Value| with(valid.clone(), pointer, value);
    let mut cases = vec![unknown(""), json!(SECRET), json!([SECRET])];
    cases.extend(match name {
        "RequestFloor" => vec![
            typed("/tag", json!(SECRET)),
            typed("/importance", json!(0)),
            typed("/importance", json!(6)),
            typed("/importance", json!(300)),
            typed("/importance", json!(2.5)),
            typed("/importance", json!("3")),
            without(valid.clone(), "/reason"),
        ],
        "PassTurn" => vec![typed("/reason", json!([SECRET]))],
        "PostMessage" => vec![
            unknown("/stanceChange"),
            unknown("/evidence/0"),
            // A model cannot attach coordinator-only evidence facts.
            typed("/evidence/0/excerpt", json!(SECRET)),
            typed("/evidence/0/excerptSha256", json!("a".repeat(64))),
            typed("/evidence/0/verified", json!(true)),
            typed("/evidence/0/startLine", json!(0)),
            typed("/evidence/0/endLine", json!(-1)),
            typed("/evidence/0/startLine", json!(u64::from(u32::MAX) + 1)),
            typed("/mentions", json!(SECRET)),
            typed("/questionForUser", json!("true")),
            typed(
                "/evidence",
                Value::Array(vec![json!({"path": "a", "startLine": 1, "endLine": 1}); 6]),
            ),
            // Alternate JSON-string forms are not accepted locally.
            typed(
                "/evidence",
                json!(r#"[{"path":"a","startLine":1,"endLine":1}]"#),
            ),
            without(valid.clone(), "/content"),
        ],
        "SubmitProposal" => vec![
            without(valid.clone(), "/summary"),
            without(valid.clone(), "/risks"),
            typed("/assumptions", json!([1])),
            typed(
                "/risks",
                json!(vec!["r"; GROUP_SUBMISSION_MAX_LIST_ITEMS + 1]),
            ),
        ],
        "SubmitReview" => vec![
            unknown("/reviews/0"),
            typed("/reviews/0/proposalCallId", json!("call-p3")),
            typed("/reviews/0/strengths", json!(SECRET)),
            typed("/reviews", json!({})),
        ],
        "ProposeDecisions" => vec![
            unknown("/decisions/0"),
            unknown("/decisions/0/options/0"),
            typed("/decisions/0/decisionId", json!("d9")),
            typed("/decisions/0/options/0/optionId", json!("o9")),
            typed("/decisions/0/options", json!([{"label": "only"}])),
            without(valid.clone(), "/decisions"),
        ],
        "SubmitBallot" => vec![
            unknown("/votes/0"),
            typed("/votes/0/memberId", json!("member-b")),
            typed("/votes/0/ballotRevision", json!(1)),
            typed("/votes/0/abstain", json!("false")),
            without(valid.clone(), "/votes/1/abstain"),
            without(valid.clone(), "/votes/1/ranking"),
            without(valid.clone(), "/votes/1/reason"),
        ],
        "SubmitPlan" => vec![
            unknown("/decisionCoverage/0"),
            unknown("/actions/0"),
            without(valid.clone(), "/conclusion"),
            without(valid.clone(), "/actions"),
            without(valid.clone(), "/actions/0/verification"),
            typed("/version", json!(3)),
            typed("/sha256", json!("a".repeat(64))),
            without(valid.clone(), "/decisionCoverage"),
        ],
        "SubmitAudit" => vec![
            unknown("/issues/0"),
            typed("/planVersion", json!(2)),
            typed("/planSha256", json!(PLAN_SHA)),
            typed("/issues/0/author", json!("member-b")),
            typed("/faithful", json!("false")),
            without(valid.clone(), "/issues"),
        ],
        "SubmitConvergence" => vec![
            typed("/close", json!("yes")),
            typed("/afterMessages", json!(6)),
            without(valid.clone(), "/reason"),
            without(valid.clone(), "/close"),
        ],
        "SubmitArbitration" => vec![
            unknown("/resolutions/0"),
            typed("/resolutions/0/optionRevision", json!(1)),
            typed("/resolutions/0/chosen", json!(4)),
            without(valid.clone(), "/resolutions/0/rationale"),
            without(valid.clone(), "/resolutions"),
        ],
        other => panic!("unknown tool {other}"),
    });
    cases
}

#[tokio::test]
async fn tool_and_jsonschema_agree_on_valid_and_shape_invalid_inputs() {
    for name in GroupSubmissionToolName::ALL {
        let name = name.as_str();
        let schema = schema_of(name);
        let validator = jsonschema::validator_for(&schema).unwrap();
        let (kind, valid) = valid_case(name);
        assert!(validator.is_valid(&valid), "{name} valid case");
        let fork = Fork::new();
        let tools = tools_for(&fork, kind);
        let output = call(&tools, name, valid, &fork).await.unwrap();
        assert!(!output.is_error, "{name}");

        for case in shape_invalid(name) {
            assert!(!validator.is_valid(&case), "{name}: schema accepted {case}");
            let fork = Fork::new();
            let tools = tools_for(&fork, kind);
            let message = invalid_text(call(&tools, name, case.clone(), &fork).await);
            assert!(
                message.starts_with(&format!("{name} was not accepted: `")),
                "{message}"
            );
            assert!(!message.contains(SECRET), "{name} echoed input: {message}");
            assert!(!message.contains("PRIVATE"), "{message}");
            assert!(message.contains("correction(s) left"), "{message}");
        }
    }
}

#[tokio::test]
async fn shape_errors_name_a_known_path_and_the_expected_shape() {
    let fork = Fork::new();
    let tools = tools_for(&fork, "ballot");
    let message = invalid_text(
        call(
            &tools,
            "SubmitBallot",
            json!({"votes": [{"decision": "d1", "ranking": [], "abstain": "yes", "reason": ""}]}),
            &fork,
        )
        .await,
    );
    assert!(
        message.contains("`votes[0].abstain` must be true or false"),
        "{message}"
    );

    let tools = tools_for(&fork, "speak");
    let message = invalid_text(
        call(
            &tools,
            "PostMessage",
            json!({"content": "x", "evidence": [{"path": "a", "startLine": 1, "endLine": 2, "excerpt": SECRET}]}),
            &fork,
        )
        .await,
    );
    assert!(message.contains("`evidence[0]` contains a field this tool does not define; send only: endLine, path, startLine"), "{message}");
    assert!(!message.contains("excerpt"), "{message}");

    let tools = tools_for(&fork, "floor");
    let message = invalid_text(
        call(
            &tools,
            "RequestFloor",
            json!({"tag": "add", "reason": "r"}),
            &fork,
        )
        .await,
    );
    assert!(
        message.contains("`importance` is required and must be an integer from 1 to 5"),
        "{message}"
    );
}
