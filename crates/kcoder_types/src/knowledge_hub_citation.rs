use super::{KnowledgeHubCitationHandle, KnowledgeHubError, KnowledgeHubErrorCode};
use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use sha2::{Digest, Sha256};
use std::borrow::Cow;
use uuid::Uuid;

const TAG_BYTES: usize = 6;
const COMPACT_BYTES: usize = TAG_BYTES + 16 + TAG_BYTES;

/// A compact citation routes within the run target and binds a UUID to its original
/// library and document. The tags identify sources; they do not grant read access.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KnowledgeHubCompactCitation {
    route: [u8; TAG_BYTES],
    chunk: Uuid,
    binding: [u8; TAG_BYTES],
}

impl KnowledgeHubCompactCitation {
    pub const PREFIX: &'static str = "kh2:";
    const TOKEN_LEN: usize = (COMPACT_BYTES * 4).div_ceil(3);

    pub fn from_full(full: &KnowledgeHubCitationHandle) -> Option<Self> {
        let chunk = Uuid::parse_str(&full.chunk_id).ok()?;
        if chunk.hyphenated().to_string() != full.chunk_id {
            return None;
        }
        Some(Self {
            route: route(&full.connection_id, &full.workspace_id),
            chunk,
            binding: tag(&full.format()),
        })
    }

    fn parse(value: &str) -> Option<Self> {
        let token = value.strip_prefix(Self::PREFIX)?;
        if token.len() != Self::TOKEN_LEN {
            return None;
        }
        let bytes: [u8; COMPACT_BYTES] = URL_SAFE_NO_PAD.decode(token).ok()?.try_into().ok()?;
        Some(Self {
            route: bytes[..TAG_BYTES].try_into().ok()?,
            chunk: Uuid::from_slice(&bytes[TAG_BYTES..TAG_BYTES + 16]).ok()?,
            binding: bytes[TAG_BYTES + 16..].try_into().ok()?,
        })
    }

    pub fn format(&self) -> String {
        let mut bytes = [0; COMPACT_BYTES];
        bytes[..TAG_BYTES].copy_from_slice(&self.route);
        bytes[TAG_BYTES..TAG_BYTES + 16].copy_from_slice(self.chunk.as_bytes());
        bytes[TAG_BYTES + 16..].copy_from_slice(&self.binding);
        format!("{}{}", Self::PREFIX, URL_SAFE_NO_PAD.encode(bytes))
    }

    pub fn matches_scope(&self, connection_id: &str, workspace_id: &str) -> bool {
        self.route == route(connection_id, workspace_id)
    }
}

fn tag(text: &str) -> [u8; TAG_BYTES] {
    let digest = Sha256::digest(text.as_bytes());
    std::array::from_fn(|index| digest[index])
}

fn route(connection_id: &str, workspace_id: &str) -> [u8; TAG_BYTES] {
    tag(&format!("kh2-route:{connection_id}:{workspace_id}"))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum KnowledgeHubCitationLocator {
    Full(KnowledgeHubCitationHandle),
    Compact(KnowledgeHubCompactCitation),
}

impl KnowledgeHubCitationLocator {
    #[expect(
        clippy::result_large_err,
        reason = "Rare error carries the shared wire details"
    )]
    pub fn parse(value: &str) -> Result<Self, KnowledgeHubError> {
        if value.starts_with(KnowledgeHubCompactCitation::PREFIX) {
            KnowledgeHubCompactCitation::parse(value)
                .map(Self::Compact)
                .ok_or_else(|| {
                    KnowledgeHubError::new(
                        KnowledgeHubErrorCode::InvalidRequest,
                        "invalid compact citation handle",
                    )
                    .with_reason("invalidHandle")
                })
        } else {
            KnowledgeHubCitationHandle::parse(value).map(Self::Full)
        }
    }

    pub fn chunk_id(&self) -> Cow<'_, str> {
        match self {
            Self::Full(full) => Cow::Borrowed(&full.chunk_id),
            Self::Compact(short) => Cow::Owned(short.chunk.hyphenated().to_string()),
        }
    }

    pub fn matches(&self, actual: &KnowledgeHubCitationHandle) -> bool {
        match self {
            Self::Full(expected) => actual == expected,
            Self::Compact(expected) => {
                KnowledgeHubCompactCitation::from_full(actual).as_ref() == Some(expected)
            }
        }
    }
}

impl KnowledgeHubCitationHandle {
    /// Use a short reversible UUID encoding when available. Older and non-UUID identifiers
    /// keep their full handle and remain subject to the same source verification.
    pub fn preferred_reference(&self) -> String {
        KnowledgeHubCompactCitation::from_full(self)
            .map(|short| short.format())
            .unwrap_or_else(|| self.format())
    }
}
