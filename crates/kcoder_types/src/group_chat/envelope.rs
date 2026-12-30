//! The versioned event envelope, its compatibility class and the public projection.
//!
//! The frame fields `schemaVersion`, `sequence`, `atMs` and `kind` are stable across
//! schema versions. A record this build does not understand keeps its JSON value and
//! is read-only. That preservation is at JSON-value level: whitespace, key order and
//! numbers outside the `u64`, `i64` and `f64` ranges are not retained. The append-only
//! store keeps the original bytes.
//!
//! Decode log bytes through `Deserialize`, for example `serde_json::from_slice`: it
//! refuses repeated object keys at every depth, known kind or not, because a record
//! with two values for one key has no single meaning to preserve.
//! [`GroupEventEnvelope::from_value`] takes an already parsed value, where the parser
//! has erased any repeated key, so it cannot apply that check.
use super::GROUP_CHAT_SCHEMA_VERSION;
use super::events::{GroupEvent, GroupEventKind};
use super::shape::{atom, require};
use super::strict_json::StrictJson;
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use serde_json::{Map, Value};
use std::fmt;

const FRAME_FIELDS: [&str; 5] = ["schemaVersion", "sequence", "atMs", "kind", "payload"];

/// How a record may be used. Only `Known` is safe to fold into a state that is then
/// written to; anything else means a newer writer has touched the log.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum GroupEventCompatibility {
    Known,
    UnknownKind,
    FutureSchemaVersion,
}

impl GroupEventCompatibility {
    pub fn allows_mutation(self) -> bool {
        self == Self::Known
    }
}

#[derive(Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
struct KnownGroupEvent {
    schema_version: u32,
    sequence: u64,
    at_ms: u64,
    #[serde(flatten)]
    event: GroupEvent,
}

/// A record kept for read-only compatibility. It can only come from decoding, so a
/// known kind of the current version can never appear here.
#[derive(Clone, PartialEq, Eq)]
pub struct UnknownGroupEvent {
    schema_version: u32,
    sequence: u64,
    at_ms: u64,
    kind: String,
    compatibility: GroupEventCompatibility,
    record: Map<String, Value>,
}

impl UnknownGroupEvent {
    /// The complete record as decoded, frame fields included.
    pub fn record(&self) -> &Map<String, Value> {
        &self.record
    }
}

#[derive(Clone, PartialEq, Eq)]
enum GroupEventRecord {
    Known(Box<KnownGroupEvent>),
    Unknown(UnknownGroupEvent),
}

/// One line of the event log. Decoding always validates the structure of a known event,
/// so a held value of this type is well formed. Whether the event was legal at its
/// position is decided by State and Engine.
#[derive(Clone, PartialEq, Eq)]
pub struct GroupEventEnvelope {
    record: GroupEventRecord,
}

/// Why a record was refused. Messages carry only field names and kinds, never content:
/// serde's own message can quote the offending value, so it is deliberately dropped.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GroupEventDecodeError {
    NotAnObject,
    InvalidFrame {
        field: &'static str,
    },
    UnexpectedFrameField {
        kind: GroupEventKind,
        sequence: u64,
    },
    MalformedKnownPayload {
        kind: GroupEventKind,
        sequence: u64,
    },
    InvalidKnownPayload {
        kind: GroupEventKind,
        sequence: u64,
        problem: &'static str,
    },
}

impl fmt::Display for GroupEventDecodeError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NotAnObject => formatter.write_str("group event is not a JSON object"),
            Self::InvalidFrame { field } => {
                write!(formatter, "group event frame field {field} is invalid")
            }
            Self::UnexpectedFrameField { kind, sequence } => write!(
                formatter,
                "group event {} at sequence {sequence} has an unexpected frame field",
                kind.as_str()
            ),
            Self::MalformedKnownPayload { kind, sequence } => write!(
                formatter,
                "group event {} at sequence {sequence} has a malformed payload",
                kind.as_str()
            ),
            Self::InvalidKnownPayload {
                kind,
                sequence,
                problem,
            } => write!(
                formatter,
                "group event {} at sequence {sequence} is invalid: {problem}",
                kind.as_str()
            ),
        }
    }
}

impl std::error::Error for GroupEventDecodeError {}

fn frame_number(
    frame: &Map<String, Value>,
    field: &'static str,
) -> Result<u64, GroupEventDecodeError> {
    frame
        .get(field)
        .and_then(Value::as_u64)
        .ok_or(GroupEventDecodeError::InvalidFrame { field })
}

impl GroupEventEnvelope {
    /// Builds a current-version record, applying the same checks as decoding.
    pub fn new(sequence: u64, at_ms: u64, event: GroupEvent) -> Result<Self, &'static str> {
        require(sequence > 0, "event sequence must be positive")?;
        event.validate_shape()?;
        Ok(Self {
            record: GroupEventRecord::Known(Box::new(KnownGroupEvent {
                schema_version: GROUP_CHAT_SCHEMA_VERSION,
                sequence,
                at_ms,
                event,
            })),
        })
    }

    /// Classifies and decodes one record. An unknown kind or a newer schema version is
    /// preserved; a known kind of the current version must decode and validate fully.
    ///
    /// A `Value` no longer shows repeated keys, so this cannot reject them. Decode raw
    /// bytes or text through `Deserialize` instead.
    pub fn from_value(value: Value) -> Result<Self, GroupEventDecodeError> {
        let Value::Object(frame) = value else {
            return Err(GroupEventDecodeError::NotAnObject);
        };
        let invalid = |field| GroupEventDecodeError::InvalidFrame { field };
        let schema_version = frame_number(&frame, "schemaVersion")
            .ok()
            .and_then(|version| u32::try_from(version).ok())
            .filter(|version| *version > 0)
            .ok_or(invalid("schemaVersion"))?;
        let sequence = frame_number(&frame, "sequence")
            .ok()
            .filter(|sequence| *sequence > 0)
            .ok_or(invalid("sequence"))?;
        let at_ms = frame_number(&frame, "atMs")?;
        let kind = frame
            .get("kind")
            .and_then(Value::as_str)
            .filter(|kind| atom(kind))
            .ok_or(invalid("kind"))?
            .to_owned();
        let known_kind = GroupEventKind::parse(&kind);
        let compatibility = if schema_version > GROUP_CHAT_SCHEMA_VERSION {
            GroupEventCompatibility::FutureSchemaVersion
        } else if known_kind.is_none() {
            GroupEventCompatibility::UnknownKind
        } else {
            GroupEventCompatibility::Known
        };
        let Some(known_kind) = known_kind.filter(|_| compatibility.allows_mutation()) else {
            return Ok(Self {
                record: GroupEventRecord::Unknown(UnknownGroupEvent {
                    schema_version,
                    sequence,
                    at_ms,
                    kind,
                    compatibility,
                    record: frame,
                }),
            });
        };
        Self::decode_known(known_kind, schema_version, sequence, at_ms, frame)
    }

    fn decode_known(
        kind: GroupEventKind,
        schema_version: u32,
        sequence: u64,
        at_ms: u64,
        mut frame: Map<String, Value>,
    ) -> Result<Self, GroupEventDecodeError> {
        if frame
            .keys()
            .any(|key| !FRAME_FIELDS.contains(&key.as_str()))
        {
            return Err(GroupEventDecodeError::UnexpectedFrameField { kind, sequence });
        }
        let payload = frame
            .remove("payload")
            .ok_or(GroupEventDecodeError::MalformedKnownPayload { kind, sequence })?;
        let event = GroupEvent::decode(kind, payload)
            .map_err(|_| GroupEventDecodeError::MalformedKnownPayload { kind, sequence })?;
        event
            .validate_shape()
            .map_err(|problem| GroupEventDecodeError::InvalidKnownPayload {
                kind,
                sequence,
                problem,
            })?;
        Ok(Self {
            record: GroupEventRecord::Known(Box::new(KnownGroupEvent {
                schema_version,
                sequence,
                at_ms,
                event,
            })),
        })
    }

    pub fn schema_version(&self) -> u32 {
        match &self.record {
            GroupEventRecord::Known(known) => known.schema_version,
            GroupEventRecord::Unknown(unknown) => unknown.schema_version,
        }
    }

    pub fn sequence(&self) -> u64 {
        match &self.record {
            GroupEventRecord::Known(known) => known.sequence,
            GroupEventRecord::Unknown(unknown) => unknown.sequence,
        }
    }

    /// For display only; `sequence` is the order.
    pub fn at_ms(&self) -> u64 {
        match &self.record {
            GroupEventRecord::Known(known) => known.at_ms,
            GroupEventRecord::Unknown(unknown) => unknown.at_ms,
        }
    }

    pub fn kind(&self) -> &str {
        match &self.record {
            GroupEventRecord::Known(known) => known.event.kind().as_str(),
            GroupEventRecord::Unknown(unknown) => &unknown.kind,
        }
    }

    pub fn compatibility(&self) -> GroupEventCompatibility {
        match &self.record {
            GroupEventRecord::Known(_) => GroupEventCompatibility::Known,
            GroupEventRecord::Unknown(unknown) => unknown.compatibility,
        }
    }

    pub fn known_event(&self) -> Option<&GroupEvent> {
        match &self.record {
            GroupEventRecord::Known(known) => Some(&known.event),
            GroupEventRecord::Unknown(_) => None,
        }
    }

    pub fn unknown_event(&self) -> Option<&UnknownGroupEvent> {
        match &self.record {
            GroupEventRecord::Known(_) => None,
            GroupEventRecord::Unknown(unknown) => Some(unknown),
        }
    }

    /// The form that may leave the host. A record this build cannot interpret could
    /// hold anything, so only its position and class are published.
    pub fn to_public(&self) -> PublicGroupEvent {
        let inner = match &self.record {
            GroupEventRecord::Known(known) => PublicRecord::Visible(known.clone()),
            GroupEventRecord::Unknown(unknown) => PublicRecord::Withheld(WithheldGroupEvent {
                sequence: unknown.sequence,
                at_ms: unknown.at_ms,
                withheld: unknown.compatibility,
            }),
        };
        PublicGroupEvent { inner }
    }
}

impl Serialize for GroupEventEnvelope {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match &self.record {
            GroupEventRecord::Known(known) => known.serialize(serializer),
            GroupEventRecord::Unknown(unknown) => unknown.record.serialize(serializer),
        }
    }
}

impl<'de> Deserialize<'de> for GroupEventEnvelope {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let StrictJson(value) = StrictJson::deserialize(deserializer)?;
        Self::from_value(value).map_err(serde::de::Error::custom)
    }
}

impl fmt::Debug for GroupEventEnvelope {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("GroupEventEnvelope")
            .field("schema_version", &self.schema_version())
            .field("sequence", &self.sequence())
            .field("compatibility", &self.compatibility())
            .finish_non_exhaustive()
    }
}

impl fmt::Debug for UnknownGroupEvent {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("UnknownGroupEvent")
            .field("schema_version", &self.schema_version)
            .field("sequence", &self.sequence)
            .field("compatibility", &self.compatibility)
            .finish_non_exhaustive()
    }
}

/// The marker a client sees in place of a record it may not read. It keeps the sequence
/// so that gaps stay explainable, and exposes neither payload nor kind.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WithheldGroupEvent {
    pub sequence: u64,
    pub at_ms: u64,
    pub withheld: GroupEventCompatibility,
}

#[derive(Clone, PartialEq, Eq, Serialize)]
#[serde(untagged)]
enum PublicRecord {
    Visible(Box<KnownGroupEvent>),
    Withheld(WithheldGroupEvent),
}

/// An event safe to send to the user's clients. Build it with
/// [`GroupEventEnvelope::to_public`]. Member-facing context needs its own projection.
#[derive(Clone, PartialEq, Eq, Serialize)]
#[serde(transparent)]
pub struct PublicGroupEvent {
    inner: PublicRecord,
}

impl<'de> Deserialize<'de> for PublicGroupEvent {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let StrictJson(value) = StrictJson::deserialize(deserializer)?;
        if value.get("withheld").is_some() {
            let marker: WithheldGroupEvent =
                serde_json::from_value(value).map_err(serde::de::Error::custom)?;
            if marker.sequence == 0 || marker.withheld == GroupEventCompatibility::Known {
                return Err(serde::de::Error::custom(
                    "invalid public group event marker",
                ));
            }
            return Ok(Self {
                inner: PublicRecord::Withheld(marker),
            });
        }
        let envelope = GroupEventEnvelope::from_value(value).map_err(serde::de::Error::custom)?;
        match envelope.record {
            GroupEventRecord::Known(known) => Ok(Self {
                inner: PublicRecord::Visible(known),
            }),
            GroupEventRecord::Unknown(_) => Err(serde::de::Error::custom(
                "unknown group event payload is private",
            )),
        }
    }
}

impl PublicGroupEvent {
    pub fn sequence(&self) -> u64 {
        match &self.inner {
            PublicRecord::Visible(known) => known.sequence,
            PublicRecord::Withheld(withheld) => withheld.sequence,
        }
    }

    pub fn is_withheld(&self) -> bool {
        matches!(self.inner, PublicRecord::Withheld(_))
    }
}

impl fmt::Debug for PublicGroupEvent {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("PublicGroupEvent")
            .field("sequence", &self.sequence())
            .field("withheld", &self.is_withheld())
            .finish_non_exhaustive()
    }
}
