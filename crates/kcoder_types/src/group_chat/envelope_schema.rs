//! Schemas whose branches mirror the runtime dispatch in `GroupEventEnvelope::from_value`.
//!
//! The three envelope branches exclude each other: a known kind at the current version
//! must have the closed known shape, an unknown kind must really be unknown at that
//! version, and anything else needs a newer version. A malformed known record therefore
//! matches no branch.
//!
//! A schema cannot express everything. Only the runtime checks repeated object keys,
//! the UTF-8 byte bound on `kind`, and `validate_shape`, which covers rules such as bid
//! importance, positive revisions and agreement between fields of one payload. Frame
//! integers have an exact `u64` upper bound; integers inside a known payload only carry
//! the derived `format: uint64` annotation, so their range is also checked at runtime.
use super::GROUP_CHAT_SCHEMA_VERSION;
use super::envelope::{GroupEventEnvelope, PublicGroupEvent};
use super::events::{GroupEvent, GroupEventKind};
use schemars::{
    JsonSchema,
    r#gen::SchemaGenerator,
    schema::{InstanceType, Schema, SchemaObject},
};
use serde_json::{Value, json};

/// The same rule as `shape::atom`: no control character and no edge whitespace.
const KIND_PATTERN: &str = r"^[^\u0000- \u007f-   -     　](?:[^\u0000-\u001f\u007f-\u009f]*[^\u0000- \u007f-   -     　])?(?![\s\S])";

/// schemars stores numeric bounds as `f64`, where `u64::MAX` rounds up to 2^64 and would
/// admit the first overflowing value. Extensions keep the bounds as exact JSON integers.
/// These schemas stay referenced definitions so that the generator serializes them
/// directly, because parsing one back into a `Schema` would apply that rounding.
fn frame_integer(minimum: u64) -> Schema {
    let mut schema = SchemaObject {
        instance_type: Some(InstanceType::Integer.into()),
        format: Some("uint64".into()),
        ..SchemaObject::default()
    };
    schema.extensions.insert("minimum".into(), json!(minimum));
    schema.extensions.insert("maximum".into(), json!(u64::MAX));
    schema.into()
}

struct FrameSequence;

impl JsonSchema for FrameSequence {
    fn schema_name() -> String {
        "GroupEventSequence".into()
    }

    fn json_schema(_: &mut SchemaGenerator) -> Schema {
        frame_integer(1)
    }
}

struct FrameTimestamp;

impl JsonSchema for FrameTimestamp {
    fn schema_name() -> String {
        "GroupEventTimestamp".into()
    }

    fn json_schema(_: &mut SchemaGenerator) -> Schema {
        frame_integer(0)
    }
}

fn reference<T: JsonSchema>(generator: &mut SchemaGenerator) -> Value {
    serde_json::to_value(generator.subschema_for::<T>()).expect("schema reference serializes")
}

fn known_kinds() -> Vec<&'static str> {
    GroupEventKind::ALL
        .iter()
        .map(|kind| kind.as_str())
        .collect()
}

/// Adds the frame fields to each derived `kind` and `payload` variant, then closes it.
fn known_branch(generator: &mut SchemaGenerator) -> Value {
    let mut event = serde_json::to_value(GroupEvent::json_schema(generator))
        .expect("derived group event schema serializes");
    let mut variants = event["oneOf"].take();
    let sequence = reference::<FrameSequence>(generator);
    let timestamp = reference::<FrameTimestamp>(generator);
    for variant in variants
        .as_array_mut()
        .expect("adjacently tagged events derive oneOf")
    {
        let properties = variant["properties"]
            .as_object_mut()
            .expect("event variant has properties");
        properties.insert(
            "schemaVersion".into(),
            json!({"const": GROUP_CHAT_SCHEMA_VERSION}),
        );
        properties.insert("sequence".into(), sequence.clone());
        properties.insert("atMs".into(), timestamp.clone());
        variant["required"] = json!(["atMs", "kind", "payload", "schemaVersion", "sequence"]);
        variant["additionalProperties"] = json!(false);
    }
    json!({"title": "known", "oneOf": variants})
}

/// An open frame: a record of this class keeps extra fields and any payload.
fn preserved_branch(
    generator: &mut SchemaGenerator,
    title: &str,
    schema_version: Value,
    kind: Value,
) -> Value {
    json!({
        "title": title,
        "type": "object",
        "required": ["atMs", "kind", "schemaVersion", "sequence"],
        "properties": {
            "schemaVersion": schema_version,
            "sequence": reference::<FrameSequence>(generator),
            "atMs": reference::<FrameTimestamp>(generator),
            "kind": kind
        },
        "additionalProperties": true
    })
}

fn kind_label() -> Value {
    json!({"type": "string", "minLength": 1, "pattern": KIND_PATTERN, "x-max-utf8-bytes": 256})
}

fn unknown_kind_branch(generator: &mut SchemaGenerator) -> Value {
    let mut kind = kind_label();
    kind["not"] = json!({"enum": known_kinds()});
    preserved_branch(
        generator,
        "unknown_kind",
        json!({"const": GROUP_CHAT_SCHEMA_VERSION}),
        kind,
    )
}

fn future_version_branch(generator: &mut SchemaGenerator) -> Value {
    preserved_branch(
        generator,
        "future_schema_version",
        json!({
            "type": "integer",
            "minimum": GROUP_CHAT_SCHEMA_VERSION + 1,
            "maximum": u32::MAX
        }),
        kind_label(),
    )
}

fn withheld_branch(generator: &mut SchemaGenerator) -> Value {
    json!({
        "title": "withheld",
        "type": "object",
        "required": ["atMs", "sequence", "withheld"],
        "properties": {
            "sequence": reference::<FrameSequence>(generator),
            "atMs": reference::<FrameTimestamp>(generator),
            "withheld": {"enum": ["unknown_kind", "future_schema_version"]}
        },
        "additionalProperties": false
    })
}

fn one_of(branches: Vec<Value>) -> Schema {
    serde_json::from_value(json!({"oneOf": branches})).expect("static group event schema is valid")
}

impl JsonSchema for GroupEventEnvelope {
    fn schema_name() -> String {
        "GroupEventEnvelope".into()
    }

    fn json_schema(generator: &mut SchemaGenerator) -> Schema {
        one_of(vec![
            known_branch(generator),
            unknown_kind_branch(generator),
            future_version_branch(generator),
        ])
    }
}

impl JsonSchema for PublicGroupEvent {
    fn schema_name() -> String {
        "PublicGroupEvent".into()
    }

    fn json_schema(generator: &mut SchemaGenerator) -> Schema {
        one_of(vec![known_branch(generator), withheld_branch(generator)])
    }
}
