//! Request options inherited from ordinary chat must preserve a single private,
//! bounded text call. Only an opaque digest leaves this module.
use anyhow::{Result, ensure};
use kcoder_config::{ModelRequestSnapshot, Settings};
use serde_json::Value;
use sha2::{Digest, Sha256};

fn safe_option(name: &str, value: &Value, output_limit: u32) -> bool {
    match name {
        "temperature" | "top_p" | "top_k" | "min_p" | "seed" | "frequency_penalty"
        | "presence_penalty" | "repetition_penalty" => value.is_number(),
        "max_tokens" | "max_output_tokens" | "max_completion_tokens" => value
            .as_u64()
            .is_some_and(|n| (1..=u64::from(output_limit)).contains(&n)),
        "n" | "best_of" => value.as_u64() == Some(1),
        "store" | "background" | "parallel_tool_calls" => value.as_bool() == Some(false),
        "tool_choice" => value.as_str() == Some("none"),
        "stream_options" => {
            value.is_null()
                || value.as_object().is_some_and(|opts| {
                    opts.iter()
                        .all(|(k, v)| k == "include_usage" && v.is_boolean())
                })
        }
        "reasoning_effort" => value.is_string(),
        "thinking" | "reasoning" | "output_config" => value.as_object().is_some_and(|opts| {
            opts.iter().all(|(k, v)| match k.as_str() {
                "type" | "effort" | "summary" => v.is_string(),
                "budget_tokens" => v.is_u64(),
                _ => false,
            })
        }),
        "enable_thinking" | "include_reasoning" => value.is_boolean(),
        "chat_template_kwargs" => value.as_object().is_some_and(|opts| {
            opts.iter()
                .all(|(k, v)| k == "enable_thinking" && v.is_boolean())
        }),
        _ => false,
    }
}

pub(super) fn validate(settings: &Settings) -> Result<()> {
    let limit = super::super::report_output_limit(settings, &settings.model);
    ensure!(
        settings.model_capabilities.text
            && settings
                .provider_extra_body
                .iter()
                .all(|(k, v)| safe_option(k, v, limit)),
        "team_route_denied"
    );
    Ok(())
}

/// The deployment identity is bound separately by the CLI. No raw settings,
/// prompts or credential values are written to team records or diagnostics.
pub fn request_fingerprint(settings: &Settings) -> Result<String> {
    validate(settings)?;
    let request = ModelRequestSnapshot::capture(settings)
        .map_err(|_| anyhow::anyhow!("team_route_denied"))?;
    let profile = settings
        .active_provider
        .as_ref()
        .or(settings.provider.as_ref())
        .and_then(|name| settings.providers.get(name));
    let bytes = serde_json::to_vec(&(
        "team-private-request-v1",
        request,
        settings.response_limits()?,
        settings.provider_no_proxy,
        settings
            .provider_proxy_url
            .as_deref()
            .map(|proxy| format!("{:x}", Sha256::digest(proxy.as_bytes()))),
        profile.map(|p| (&p.authentication, &p.credential_env)),
    ))?;
    Ok(format!("{:x}", Sha256::digest(bytes)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn private_limit_aliases_must_respect_the_smaller_model_window() {
        let mut settings = Settings {
            max_tokens: Some(1024),
            ..Settings::default()
        };
        for field in ["max_tokens", "max_output_tokens", "max_completion_tokens"] {
            settings.provider_extra_body.clear();
            settings
                .provider_extra_body
                .insert(field.into(), json!(1024));
            assert!(validate(&settings).is_ok());
            settings
                .provider_extra_body
                .insert(field.into(), json!(1025));
            assert!(validate(&settings).is_err());
            settings
                .provider_extra_body
                .insert(field.into(), json!(8192));
            assert!(validate(&settings).is_err());
        }
    }

    #[test]
    fn private_requests_cannot_import_history_add_side_effects_or_raise_the_output_bound() {
        let mut settings = Settings::default();
        let ordinary = request_fingerprint(&settings).unwrap();
        for body in [
            json!({"conversation":"unrelated"}),
            json!({"previous_response_id":"unrelated"}),
            json!({"tool_choice":"required"}),
            json!({"background":true}),
            json!({"store":true}),
            json!({"temperature":{"secret":"unrelated"}}),
            json!({"reasoning":{"effort":"low","input":"unrelated"}}),
            json!({"stream_options":{"include_usage":true,"trace":"unrelated"}}),
            json!({"n":2}),
            json!({"max_tokens":null}),
            json!({"max_output_tokens":8193}),
            json!({"web_search_options":{}}),
            json!({"functions":[]}),
        ] {
            settings.provider_extra_body = body.as_object().unwrap().clone();
            assert_eq!(
                request_fingerprint(&settings).unwrap_err().to_string(),
                "team_route_denied"
            );
        }
        settings.provider_extra_body = json!({"temperature":0.2, "store":false,
            "stream_options":{"include_usage":true},"reasoning_effort":"low"})
        .as_object()
        .unwrap()
        .clone();
        let modified = request_fingerprint(&settings).unwrap();
        assert_ne!(ordinary, modified);
        assert_eq!(modified.len(), 64);
        settings
            .provider_extra_body
            .insert("temperature".into(), json!(0.7));
        assert_ne!(request_fingerprint(&settings).unwrap(), modified);
        settings.model_capabilities.text = false;
        assert!(request_fingerprint(&settings).is_err());
    }
}
