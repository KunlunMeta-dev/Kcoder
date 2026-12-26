//! Stable citation handles: `kh1:<connection>:<workspace>:<kb>:<doc>:<chunk>`.
//!
//! The handle format lives in `kcoder_types` so the agent tool can parse it without this crate.
pub use kcoder_types::knowledge_hub::KnowledgeHubCitationHandle as CitationHandle;

pub(crate) fn valid_id(value: &str) -> bool {
    kcoder_types::knowledge_hub::valid_knowledge_hub_identifier(value)
}
