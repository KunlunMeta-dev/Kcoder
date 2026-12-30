//! Preserve closed model-admission gates without exposing configuration or credentials.
use kcoder_config::Settings;
use kcoder_types::group_chat::GroupModelSelection;
use sha2::{Digest, Sha256};

pub(super) fn group_model_admission_reason(
    settings: &Settings,
    selection: &GroupModelSelection,
) -> Option<&'static str> {
    if settings.active_provider.as_deref() != Some(selection.provider.as_str()) {
        return Some("GROUP_CHAT_MODEL_PROVIDER_MISMATCH");
    }
    if settings.model != selection.model {
        return Some("GROUP_CHAT_MODEL_SELECTION_MISMATCH");
    }
    if !settings
        .providers
        .get(&selection.provider)
        .is_some_and(|profile| profile.has_model(&selection.model))
    {
        return Some("GROUP_CHAT_MODEL_NOT_CONFIGURED");
    }
    if !settings.model_capabilities.tools {
        return Some("GROUP_CHAT_MODEL_TOOLS_UNAVAILABLE");
    }
    if !settings.model_capabilities.text {
        return Some("GROUP_CHAT_MODEL_TEXT_UNAVAILABLE");
    }
    if settings
        .context_window_tokens
        .is_none_or(|value| value == 0)
    {
        return Some("GROUP_CHAT_MODEL_CONTEXT_LIMIT_UNAVAILABLE");
    }
    if settings.max_tokens.is_none_or(|value| value == 0) {
        return Some("GROUP_CHAT_MODEL_OUTPUT_RESERVATION_UNAVAILABLE");
    }
    if !kcoder_engine::group_chat::uses_configured_output_limit(settings)
        && let Err(reason) = kcoder_engine::group_chat::checked_context_reservation(settings)
    {
        return Some(reason);
    }
    if settings.training_mode {
        return Some("GROUP_CHAT_MODEL_TRAINING_MODE");
    }
    None
}

#[derive(Debug)]
pub struct GroupModelDenial(pub &'static str);

impl std::fmt::Display for GroupModelDenial {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(self.0)
    }
}

impl std::error::Error for GroupModelDenial {}

pub(super) fn observe_group_model_rejection(
    stage: &str,
    reason: &'static str,
    error: Option<&anyhow::Error>,
) -> GroupModelDenial {
    let causes: Vec<_> = error
        .into_iter()
        .flat_map(anyhow::Error::chain)
        .take(6)
        .map(|cause| format!("{:x}", Sha256::digest(cause.to_string())))
        .collect();
    eprintln!(
        "{}",
        serde_json::json!({
            "event": "native_capability_unavailable", "capability": "groupChatRuntimeV1",
            "stage": stage, "reason": reason, "reasonSha256": causes,
        })
    );
    GroupModelDenial(reason)
}
