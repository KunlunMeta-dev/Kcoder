//! Evidence has two separate shapes. A model can only name a location; an excerpt is a
//! result the coordinator produced by reading the file itself.
use super::shape::{Shape, filled, redacted_debug, require, sha256_hex};
use serde::{Deserialize, Serialize};

pub const GROUP_MAX_EVIDENCE_PER_MESSAGE: usize = 5;
pub const GROUP_MAX_EVIDENCE_EXCERPT_LINES: u32 = 40;

/// A location named by a model. Unknown fields are rejected, so a model cannot attach
/// an excerpt, a digest or a verified flag to it.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UnverifiedEvidenceRef {
    pub path: String,
    pub start_line: u32,
    pub end_line: u32,
}

impl UnverifiedEvidenceRef {
    pub fn validate_shape(&self) -> Shape {
        require(
            filled(&self.path) && !self.path.chars().any(char::is_control),
            "evidence path is invalid",
        )?;
        require(
            self.start_line > 0 && self.end_line >= self.start_line,
            "evidence line range is invalid",
        )
    }

    fn line_count(&self) -> u32 {
        self.end_line
            .saturating_sub(self.start_line)
            .saturating_add(1)
    }
}

/// An excerpt the coordinator read and hashed. Fields are private and this type has no
/// `Deserialize`, so the only ways to obtain one are [`Self::from_coordinator_read`] and
/// decoding a complete durable event envelope.
///
/// ```
/// use kcoder_types::group_chat::{UnverifiedEvidenceRef, VerifiedEvidenceExcerpt};
/// let reference = UnverifiedEvidenceRef {
///     path: "src/lib.rs".into(),
///     start_line: 1,
///     end_line: 1,
/// };
/// let digest = "a".repeat(64);
/// assert!(VerifiedEvidenceExcerpt::from_coordinator_read(reference, "fn main() {}".into(), digest).is_ok());
/// ```
///
/// ```compile_fail
/// use kcoder_types::group_chat::VerifiedEvidenceExcerpt;
/// let _ = serde_json::from_str::<VerifiedEvidenceExcerpt>("{}");
/// ```
#[derive(Clone, PartialEq, Eq, Serialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct VerifiedEvidenceExcerpt {
    reference: UnverifiedEvidenceRef,
    excerpt: String,
    excerpt_sha256: String,
}

impl VerifiedEvidenceExcerpt {
    /// For the coordinator only, after it read the workspace file and ran the secret
    /// scan. Types cannot recompute the digest; `excerpt_sha256` covers the stored text.
    pub fn from_coordinator_read(
        reference: UnverifiedEvidenceRef,
        excerpt: String,
        excerpt_sha256: String,
    ) -> Result<Self, &'static str> {
        let verified = Self {
            reference,
            excerpt,
            excerpt_sha256,
        };
        verified.validate_shape()?;
        Ok(verified)
    }

    pub fn reference(&self) -> &UnverifiedEvidenceRef {
        &self.reference
    }

    pub fn excerpt(&self) -> &str {
        &self.excerpt
    }

    pub fn excerpt_sha256(&self) -> &str {
        &self.excerpt_sha256
    }

    fn validate_shape(&self) -> Shape {
        self.reference.validate_shape()?;
        let lines = self.reference.line_count();
        require(
            lines <= GROUP_MAX_EVIDENCE_EXCERPT_LINES,
            "evidence excerpt covers too many lines",
        )?;
        require(
            !self.excerpt.is_empty()
                && u32::try_from(self.excerpt.lines().count()).is_ok_and(|count| count <= lines),
            "evidence excerpt does not fit its line range",
        )?;
        require(
            sha256_hex(&self.excerpt_sha256),
            "evidence excerpt digest is invalid",
        )
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum EvidenceFailureReason {
    NotFound,
    OutsideWorkspace,
    ReadDenied,
    LineRangeInvalid,
    TooLong,
}

/// A reference the coordinator could not confirm. The message still goes out.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UnverifiableEvidence {
    pub reference: UnverifiedEvidenceRef,
    pub reason: EvidenceFailureReason,
}

/// The coordinator's result for one model reference.
#[derive(Clone, PartialEq, Eq, Serialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(tag = "status", rename_all = "snake_case", deny_unknown_fields)]
pub enum GroupEvidenceCheck {
    Verified(VerifiedEvidenceExcerpt),
    Unverifiable(UnverifiableEvidence),
}

redacted_debug!(
    UnverifiedEvidenceRef,
    VerifiedEvidenceExcerpt,
    UnverifiableEvidence,
    GroupEvidenceCheck,
);

impl GroupEvidenceCheck {
    pub fn reference(&self) -> &UnverifiedEvidenceRef {
        match self {
            Self::Verified(verified) => verified.reference(),
            Self::Unverifiable(failed) => &failed.reference,
        }
    }

    pub fn is_verified(&self) -> bool {
        matches!(self, Self::Verified(_))
    }

    pub fn validate_shape(&self) -> Shape {
        match self {
            Self::Verified(verified) => verified.validate_shape(),
            Self::Unverifiable(failed) => failed.reference.validate_shape(),
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct VerifiedEvidenceWire {
    reference: UnverifiedEvidenceRef,
    excerpt: String,
    excerpt_sha256: String,
}

/// Durable-log decoding only. `CallSettled` is reached through the event envelope, so
/// this private shape keeps the public evidence types free of `Deserialize`.
#[derive(Deserialize)]
#[serde(tag = "status", rename_all = "snake_case", deny_unknown_fields)]
pub(super) enum GroupEvidenceCheckWire {
    Verified(VerifiedEvidenceWire),
    Unverifiable(UnverifiableEvidence),
}

impl From<GroupEvidenceCheckWire> for GroupEvidenceCheck {
    fn from(wire: GroupEvidenceCheckWire) -> Self {
        match wire {
            GroupEvidenceCheckWire::Verified(verified) => Self::Verified(VerifiedEvidenceExcerpt {
                reference: verified.reference,
                excerpt: verified.excerpt,
                excerpt_sha256: verified.excerpt_sha256,
            }),
            GroupEvidenceCheckWire::Unverifiable(failed) => Self::Unverifiable(failed),
        }
    }
}
