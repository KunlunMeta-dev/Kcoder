//! Settings overrides for the shared CLI composition root.

use super::*;

pub fn resolve_provider_kind(
    cli_provider: Option<&str>,
    env_provider: Option<ApiProviderKind>,
    settings: &Settings,
) -> Result<Option<ApiProviderKind>> {
    if let Some(provider) = cli_provider {
        if let Some(provider) = ApiProviderKind::parse(provider) {
            return Ok(Some(provider));
        }
        return ProviderKind::from_settings(settings)?
            .map(Some)
            .ok_or_else(|| {
                anyhow::anyhow!("custom provider '{provider}' must declare an api_format")
            });
    }
    if let Some(provider) = env_provider {
        return Ok(Some(provider));
    }
    ProviderKind::from_settings(settings)
}

/// Model API kind for the session commands.
///
/// `auth` carries its own `--provider`, which names a credential (and may be an id that is not a
/// transport at all). The global flag is marked `global = true`, so Clap also fills the global
/// one for `auth` invocations; resolving it as a transport would reject every such id.
pub fn cli_provider_kind(
    cli: &Cli,
    env_provider: Option<ApiProviderKind>,
    settings: &Settings,
) -> Result<Option<ApiProviderKind>> {
    if matches!(cli.command, Some(Commands::Auth { .. })) {
        return Ok(env_provider);
    }
    resolve_cli_provider_kind(cli, env_provider, settings)
}

pub fn resolve_cli_provider_kind(
    cli: &Cli,
    env_provider: Option<ApiProviderKind>,
    settings: &Settings,
) -> Result<Option<ApiProviderKind>> {
    if cli
        .model
        .as_deref()
        .is_some_and(|model| model.contains("::"))
    {
        // A qualified model selector explicitly owns its transport identity.
        resolve_provider_kind(None, None, settings)
    } else {
        resolve_provider_kind(cli.provider.as_deref(), env_provider, settings)
    }
}

/// Warn once at startup. Session refreshes also apply overrides but must stay silent.
pub fn model_catalog_warning(settings: &Settings) -> Option<String> {
    let selection = settings.active_model_selection.as_ref()?;
    let provider = settings.providers.get(&selection.source_profile)?;
    if provider.models.is_empty() || provider.has_model(&selection.model) {
        return None;
    }
    Some(format!(
        "warning: --model {:?} is not in the local models for provider {:?}. Check the spelling. KCoder will send this ID unchanged.",
        selection.model, selection.source_profile
    ))
}

pub fn apply_cli_settings_overrides(settings: &mut Settings, cli: &Cli) -> Result<()> {
    apply_cli_settings_overrides_for_mode(settings, cli, false)
}

pub fn apply_cli_settings_overrides_for_management(
    settings: &mut Settings,
    cli: &Cli,
) -> Result<()> {
    apply_cli_settings_overrides_for_mode(settings, cli, true)
}

fn apply_cli_settings_overrides_for_mode(
    settings: &mut Settings,
    cli: &Cli,
    management: bool,
) -> Result<()> {
    settings.tools.profile = cli.tool_profile.effective(settings.tools.profile);
    if cli.profile.is_some() {
        if management {
            settings.apply_provider_for_management(cli.profile.as_deref())?;
        } else {
            settings.apply_provider(cli.profile.as_deref())?;
        }
    }
    if let Some(provider) = non_empty(cli.provider.clone())
        && !matches!(cli.command, Some(Commands::Auth { .. }))
    {
        if let Some(profile) = non_empty(cli.profile.clone()) {
            ensure!(
                profile == provider,
                "--provider and --profile must select the same provider ID"
            );
        }
        if settings.providers.contains_key(&provider) || ApiProviderKind::parse(&provider).is_none()
        {
            if management {
                settings.apply_provider_for_management(Some(&provider))?;
            } else {
                settings.apply_provider(Some(&provider))?;
            }
        } else if settings.provider.as_deref() != Some(provider.as_str()) {
            // Direct selection of a built-in transport must not inherit protocol or endpoint from the previously active provider.
            settings.active_provider = None;
            settings.active_model_selection = None;
            settings.api_format = None;
            settings.base_url = None;
            settings.request_timeout_secs = None;
            settings.provider_no_proxy = false;
            settings.provider_extra_body.clear();
            settings.provider_chat_protocol = kcoder_types::ChatProtocol::Auto;
            settings.provider = Some(provider);
            settings.model.clear();
        }
    }
    if let Some(model) = non_empty(cli.model.clone()) {
        if let Some((provider, model)) = model.split_once("::") {
            if management {
                settings.apply_discovered_model_for_management(provider, model)?;
            } else {
                settings.apply_discovered_model(provider, model)?;
            }
        } else if let Some(provider) = settings.active_provider.clone() {
            if management {
                settings.apply_discovered_model_for_management(&provider, &model)?;
            } else {
                settings.apply_discovered_model(&provider, &model)?;
            }
        } else {
            settings.model = model;
        }
    }
    if let Some(max_tokens) = cli.max_tokens {
        settings.max_tokens = Some(max_tokens);
    }
    if let Some(max_retries) = cli.max_retries {
        settings.max_retries = max_retries;
    }
    if let Some(max_duration_secs) = cli.max_duration_secs {
        settings.max_duration_secs = Some(max_duration_secs);
    }
    if let Some(timeout) = cli.provider_timeout_ms {
        settings.recovery.provider.total_timeout_ms = Some(timeout);
    }
    if let Some(timeout) = cli.first_response_timeout_ms {
        settings.recovery.provider.first_response_timeout_ms = Some(timeout);
    }
    if let Some(retry_base_delay_ms) = cli.retry_base_delay_ms {
        settings.retry_base_delay_ms = retry_base_delay_ms;
    }
    let summary_profile_was_explicit = cli.summary_profile.is_some();
    if summary_profile_was_explicit {
        settings.summary_profile = optional_runtime_name(cli.summary_profile.as_deref());
    } else if cli.summary_provider.is_some() || cli.summary_model.is_some() {
        settings.summary_profile = None;
    }
    if cli.summary_provider.is_some() {
        settings.summary_provider = optional_runtime_name(cli.summary_provider.as_deref());
    }
    if cli.summary_model.is_some() {
        settings.summary_model = optional_runtime_name(cli.summary_model.as_deref());
    }
    if let Some(summary_max_tokens) = cli.summary_max_tokens {
        settings.summary_max_tokens = summary_max_tokens.max(1);
    }
    if let Some(permission_mode) = cli.permission_mode {
        settings.permission_mode = permission_mode.into();
    }
    if let Some(api_key) = non_empty(cli.api_key.clone()) {
        settings.api_key = Some(api_key);
    }
    if let Some(api_key) = non_empty(cli.openai_api_key.clone()) {
        settings.openai_api_key = Some(api_key);
    }
    if let Some(api_key) = non_empty(cli.local_api_key.clone()) {
        settings.local_api_key = Some(api_key);
    }
    if let Some(api_key) = non_empty(cli.gemini_api_key.clone()) {
        settings.gemini_api_key = Some(api_key);
    }
    if let Some(api_key) = non_empty(cli.grok_api_key.clone()) {
        settings.grok_api_key = Some(api_key);
    }
    if let Some(base_url) = non_empty(cli.base_url.clone()) {
        settings.base_url = Some(base_url);
    }
    if let Some(value) = non_empty(cli.openai_base_url.clone()) {
        settings.openai_base_url = Some(value);
    }
    if let Some(value) = non_empty(cli.openai_user_agent.clone()) {
        settings.openai_user_agent = Some(value);
    }
    if let Some(value) = non_empty(cli.local_base_url.clone()) {
        settings.local_base_url = Some(value);
    }
    settings.tui.no_alt_screen = cli.no_alt_screen;
    settings.auto_skill_review_enabled = cli.skill_review;
    if cli.training_mode {
        settings.enable_training_mode();
    }
    Ok(())
}

pub fn runtime_override_source(cli: &Cli, key: &str) -> Option<&'static str> {
    if cli.profile.is_some()
        && matches!(
            key,
            "model"
                | "provider"
                | "api_format"
                | "base_url"
                | "context_window_tokens"
                | "context_output_headroom"
                | "max_tokens"
                | "model_reasoning_effort"
        )
    {
        return Some("CLI profile");
    }
    let overridden = match key {
        "model" => cli.model.is_some(),
        "provider" => cli.provider.is_some(),
        "max_tokens" => cli.max_tokens.is_some(),
        "max_retries" => cli.max_retries.is_some(),
        "max_duration_secs" => cli.max_duration_secs.is_some(),
        "recovery.provider.total_timeout_ms" => cli.provider_timeout_ms.is_some(),
        "recovery.provider.first_response_timeout_ms" => cli.first_response_timeout_ms.is_some(),
        "retry_base_delay_ms" => cli.retry_base_delay_ms.is_some(),
        "summary_provider" => cli.summary_provider.is_some(),
        "summary_profile" => cli.summary_profile.is_some(),
        "summary_model" => cli.summary_model.is_some(),
        "summary_max_tokens" => cli.summary_max_tokens.is_some(),
        "permission_mode" => cli.permission_mode.is_some(),
        "base_url" => cli.base_url.is_some(),
        "openai_base_url" => cli.openai_base_url.is_some(),
        "local_base_url" => cli.local_base_url.is_some(),
        _ => false,
    };
    overridden.then_some("CLI/environment")
}

pub fn provider_overrides_from_cli(cli: &Cli) -> ProviderBuildOverrides {
    ProviderBuildOverrides {
        api_key: cli.api_key.clone(),
        base_url: cli.base_url.clone(),
        openai_api_key: cli.openai_api_key.clone(),
        openai_base_url: cli.openai_base_url.clone(),
        openai_user_agent: cli.openai_user_agent.clone(),
        local_base_url: cli.local_base_url.clone(),
        local_api_key: cli.local_api_key.clone(),
        gemini_api_key: cli.gemini_api_key.clone(),
        grok_api_key: cli.grok_api_key.clone(),
    }
}

pub fn local_base_url(cli: &Cli, settings: &Settings) -> Option<String> {
    ProviderFactory::new(settings)
        .with_overrides(provider_overrides_from_cli(cli))
        .local_base_url()
}

pub fn effective_setting_source<'a>(cli: &Cli, loaded: &'a LoadedSettings, key: &str) -> &'a str {
    if let Some(source) = runtime_override_source(cli, key) {
        return source;
    }
    loaded
        .field_sources
        .get(key)
        .map(|scope| scope.as_str())
        .unwrap_or("default")
}

pub fn optional_runtime_name(value: Option<&str>) -> Option<String> {
    let value = value?.trim();
    if value.is_empty()
        || value.eq_ignore_ascii_case("current")
        || value.eq_ignore_ascii_case("default")
        || value.eq_ignore_ascii_case("none")
    {
        None
    } else {
        Some(value.to_string())
    }
}

#[cfg(test)]
mod selection_tests {
    use super::*;

    fn profile() -> Settings {
        serde_json::from_value(serde_json::json!({"providers":{"MyProvider":{
            "api_format":"openai_chat_completions","endpoint":"http://127.0.0.1:1/v1",
            "default_model":"stable","context_window_tokens":32768,
            "output_headroom_tokens":2048,"max_output_tokens":2048,
            "models":{"stable":{"context_window_tokens":32768,
            "output_headroom_tokens":2048,"max_output_tokens":2048}}
        }}}))
        .unwrap()
    }

    #[test]
    fn provider_and_profile_reject_unknown_ids_equally_without_restoring_defaults() {
        let mut messages = Vec::new();
        for flag in ["--profile", "--provider"] {
            let cli = Cli::parse_from(["kcoder", flag, "myprovider"]);
            let mut settings = profile();
            let error = apply_cli_settings_overrides(&mut settings, &cli).unwrap_err();
            assert!(error.to_string().contains("unknown provider"));
            assert!(error.to_string().contains("MyProvider"));
            assert_eq!(settings.providers.len(), 1);
            messages.push(error.to_string());
        }
        assert_eq!(messages[0], messages[1]);
        let cli = Cli::parse_from(["kcoder", "--profile", "MyProvider", "--provider", "other"]);
        assert!(apply_cli_settings_overrides(&mut profile(), &cli).is_err());
        let cli = Cli::parse_from(["kcoder", "auth", "logout", "--provider", "credential-only"]);
        let mut settings = profile();
        apply_cli_settings_overrides(&mut settings, &cli).unwrap();
        assert!(cli_provider_kind(&cli, None, &settings).unwrap().is_none());
    }

    #[test]
    fn model_warning_uses_the_selected_catalog_and_preserves_dynamic_ids_and_limits() {
        for (model, warning) in [
            ("stable", false),
            ("typo", true),
            ("MyProvider::typo", true),
        ] {
            let cli = Cli::parse_from([
                "kcoder",
                "--provider",
                "MyProvider",
                "--model",
                model,
                "--first-response-timeout-ms",
                "25",
                "--provider-timeout-ms",
                "90",
            ]);
            let mut settings = profile();
            apply_cli_settings_overrides(&mut settings, &cli).unwrap();
            assert_eq!(settings.model, model.split("::").last().unwrap());
            assert_eq!(model_catalog_warning(&settings).is_some(), warning);
            assert_eq!(
                settings.recovery.provider.first_response_timeout_ms,
                Some(25)
            );
            assert_eq!(settings.recovery.provider.total_timeout_ms, Some(90));
            settings
                .providers
                .get_mut("MyProvider")
                .unwrap()
                .models
                .clear();
            assert!(model_catalog_warning(&settings).is_none());
        }
    }
}
