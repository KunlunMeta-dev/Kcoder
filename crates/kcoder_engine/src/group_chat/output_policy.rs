//! Group requests may omit the wire limit while reserving the full model context.
use kcoder_config::{ApiFormat, Settings};
use serde_json::Value;

pub(super) fn output_field(settings: &Settings) -> Option<&'static str> {
    match settings.api_format? {
        ApiFormat::OpenaiResponses => Some("max_output_tokens"),
        ApiFormat::OpenaiChatCompletions => Some("max_tokens"),
        _ => None,
    }
}

/// A fixed output budget is preserved when the only body option disables thinking.
pub fn uses_configured_output_limit(settings: &Settings) -> bool {
    settings.provider_extra_body.is_empty()
        || (output_field(settings).is_some()
            && settings.max_tokens.is_some_and(|limit| limit > 0)
            && settings.provider_extra_body.len() == 1
            && settings.provider_extra_body.get("chat_template_kwargs")
                == Some(&serde_json::json!({ "enable_thinking": false })))
}

/// Recognize the canonical null limit and optional null aliases removed by the transport,
/// with an exact non-thinking switch. Arbitrary template and provider overrides stay denied.
/// This capacity is not authorization; the request observer must separately opt in.
pub fn context_reservation(settings: &Settings) -> Option<u32> {
    checked_context_reservation(settings).ok()
}

pub fn checked_context_reservation(settings: &Settings) -> Result<u32, &'static str> {
    let field = output_field(settings).ok_or("GROUP_CHAT_MODEL_OVERRIDE_FORMAT_UNSUPPORTED")?;
    for (key, value) in &settings.provider_extra_body {
        match key.as_str() {
            "max_tokens" | "max_completion_tokens" | "max_output_tokens" => {
                if !value.is_null() {
                    return Err("GROUP_CHAT_MODEL_OUTPUT_OVERRIDE_MUST_BE_NULL");
                }
            }
            "chat_template_kwargs" => {
                if !value.as_object().is_some_and(|options| {
                    options.len() == 1
                        && options.get("enable_thinking") == Some(&Value::Bool(false))
                }) {
                    return Err("GROUP_CHAT_MODEL_TEMPLATE_OVERRIDE_UNSUPPORTED");
                }
            }
            _ => return Err("GROUP_CHAT_MODEL_OVERRIDE_FIELD_UNSUPPORTED"),
        }
    }
    if !settings.provider_extra_body.contains_key(field) {
        return Err("GROUP_CHAT_MODEL_CANONICAL_NULL_LIMIT_MISSING");
    }
    settings
        .context_window_tokens
        .and_then(|window| u32::try_from(window).ok())
        .filter(|window| *window > 0)
        .ok_or("GROUP_CHAT_MODEL_CONTEXT_LIMIT_UNAVAILABLE")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn disabling_thinking_alone_preserves_the_fixed_output_reservation() {
        let mut settings = Settings {
            api_format: Some(ApiFormat::OpenaiChatCompletions),
            max_tokens: Some(8192),
            ..Settings::default()
        };
        settings.provider_extra_body.insert(
            "chat_template_kwargs".into(),
            serde_json::json!({ "enable_thinking": false }),
        );
        assert!(uses_configured_output_limit(&settings));
        assert_eq!(context_reservation(&settings), None);
        settings
            .provider_extra_body
            .insert("max_tokens".into(), Value::Null);
        assert!(!uses_configured_output_limit(&settings));
    }

    #[test]
    fn both_openai_transports_reserve_context_for_null_limits_and_non_thinking() {
        for api_format in [ApiFormat::OpenaiChatCompletions, ApiFormat::OpenaiResponses] {
            let mut settings = Settings {
                api_format: Some(api_format),
                max_tokens: Some(4096),
                context_window_tokens: Some(262_144),
                ..Settings::default()
            };
            for field in ["max_tokens", "max_completion_tokens", "max_output_tokens"] {
                settings
                    .provider_extra_body
                    .insert(field.into(), Value::Null);
            }
            settings.provider_extra_body.insert(
                "chat_template_kwargs".into(),
                serde_json::json!({ "enable_thinking": false }),
            );
            assert_eq!(context_reservation(&settings), Some(262_144));
            assert_eq!(settings.max_tokens, Some(4096));
            for field in ["max_tokens", "max_completion_tokens", "max_output_tokens"] {
                for invalid in [Value::from(1024), Value::from("null"), Value::Bool(false)] {
                    settings.provider_extra_body.insert(field.into(), invalid);
                    assert_eq!(context_reservation(&settings), None);
                }
                settings
                    .provider_extra_body
                    .insert(field.into(), Value::Null);
            }
            settings.provider_extra_body.insert(
                "chat_template_kwargs".into(),
                serde_json::json!({ "enable_thinking": false, "custom_template": "override" }),
            );
            assert_eq!(context_reservation(&settings), None);
            settings.provider_extra_body.insert(
                "chat_template_kwargs".into(),
                serde_json::json!({ "enable_thinking": false }),
            );
            settings
                .provider_extra_body
                .insert("temperature".into(), Value::from(0));
            assert_eq!(context_reservation(&settings), None);
        }
    }

    #[test]
    fn responses_requires_its_canonical_null_even_when_an_alias_is_null() {
        let mut settings = Settings {
            api_format: Some(ApiFormat::OpenaiResponses),
            context_window_tokens: Some(262_144),
            ..Settings::default()
        };
        settings
            .provider_extra_body
            .insert("max_tokens".into(), Value::Null);
        settings.provider_extra_body.insert(
            "chat_template_kwargs".into(),
            serde_json::json!({ "enable_thinking": false }),
        );
        assert_eq!(context_reservation(&settings), None);
        settings
            .provider_extra_body
            .insert("max_output_tokens".into(), Value::Null);
        assert_eq!(context_reservation(&settings), Some(262_144));
    }

    #[test]
    fn an_omitted_limit_reserves_context_instead_of_the_smaller_configured_output() {
        let mut settings = Settings {
            api_format: Some(ApiFormat::OpenaiResponses),
            max_tokens: Some(4096),
            context_window_tokens: Some(131_072),
            ..Settings::default()
        };
        settings
            .provider_extra_body
            .insert("max_output_tokens".into(), Value::Null);
        assert_eq!(context_reservation(&settings), Some(131_072));
        assert_eq!(settings.max_tokens, Some(4096));
    }

    #[test]
    fn an_unknown_context_or_unrelated_override_cannot_claim_unbounded_output() {
        let mut settings = Settings {
            api_format: Some(ApiFormat::OpenaiResponses),
            ..Settings::default()
        };
        settings
            .provider_extra_body
            .insert("max_output_tokens".into(), Value::Null);
        for window in [None, Some(0), Some(usize::MAX)] {
            settings.context_window_tokens = window;
            assert_eq!(context_reservation(&settings), None);
        }
        settings.context_window_tokens = Some(32768);
        settings
            .provider_extra_body
            .insert("temperature".into(), Value::from(0));
        assert_eq!(context_reservation(&settings), None);
        settings.provider_extra_body.remove("temperature");
        settings.provider_extra_body.insert(
            "max_output_tokens".into(),
            Value::String("unlimited".into()),
        );
        assert_eq!(context_reservation(&settings), None);
        settings.api_format = Some(ApiFormat::AnthropicMessages);
        assert_eq!(context_reservation(&settings), None);
    }

    #[test]
    fn the_non_thinking_chat_switch_cannot_smuggle_other_template_overrides() {
        let mut settings = Settings {
            api_format: Some(ApiFormat::OpenaiChatCompletions),
            context_window_tokens: Some(262_144),
            ..Settings::default()
        };
        settings
            .provider_extra_body
            .insert("max_tokens".into(), Value::Null);
        settings.provider_extra_body.insert(
            "chat_template_kwargs".into(),
            serde_json::json!({"enable_thinking": false}),
        );
        assert_eq!(context_reservation(&settings), Some(262_144));
        for invalid in [
            serde_json::json!({"enable_thinking": true}),
            serde_json::json!({"enable_thinking": "false"}),
            serde_json::json!({"enable_thinking": false, "custom_template": "override"}),
        ] {
            settings
                .provider_extra_body
                .insert("chat_template_kwargs".into(), invalid);
            assert_eq!(context_reservation(&settings), None);
        }
        settings.provider_extra_body.insert(
            "chat_template_kwargs".into(),
            serde_json::json!({"enable_thinking": false}),
        );
        settings.api_format = Some(ApiFormat::OpenaiResponses);
        assert_eq!(context_reservation(&settings), None);
    }
}
