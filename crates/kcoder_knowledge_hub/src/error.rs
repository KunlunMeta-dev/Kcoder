//! Unified source errors. Messages are built here or truncated from server display text;
//! they never include request bodies, credentials or tokens.
pub use kcoder_types::knowledge_hub::KnowledgeHubError as SourceError;
use kcoder_types::knowledge_hub::KnowledgeHubErrorCode as Code;

pub type SourceResult<T> = Result<T, SourceError>;

pub(crate) fn source_error(code: Code, message: impl Into<String>) -> SourceError {
    SourceError::new(code, message)
}

/// Local storage failures keep only a generic message; paths and OS text can identify users.
pub(crate) fn storage_error(context: &'static str, error: anyhow::Error) -> SourceError {
    tracing::warn!(context, error = %format!("{error:#}"), "knowledge hub storage failure");
    source_error(Code::ServerError, format!("local {context} failed")).with_reason("localStorage")
}

pub(crate) fn invalid_request(message: impl Into<String>) -> SourceError {
    source_error(Code::InvalidRequest, message)
}

pub(crate) fn session_expired(reason: &str) -> SourceError {
    source_error(
        Code::SessionExpired,
        "the knowledge server session has expired; sign in again",
    )
    .with_reason(reason)
}

pub(crate) fn incompatible(endpoint: &str, message: impl Into<String>) -> SourceError {
    source_error(Code::IncompatibleResponse, message).with_endpoint(endpoint)
}

/// Bound server-provided display text before it is echoed to clients.
pub(crate) fn display_text(value: &str) -> String {
    const MAX_CHARS: usize = 300;
    value
        .chars()
        .filter(|character| !character.is_control())
        .take(MAX_CHARS)
        .collect()
}
