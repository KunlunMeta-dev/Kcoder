//! Host-injected model refresh at an idle client turn boundary.
use super::*;
use kcoder_types::{ModelSelectionMode, ReasoningEffort};
mod continuation;
mod next_turn;
pub use continuation::ClientModelContinuationOptions;
pub use kcoder_api::ClientModelConfiguration;

#[derive(serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct DurableClientModel {
    version: u32,
    selection: String,
    mode: ModelSelectionMode,
    reasoning: Option<ReasoningEffort>,
    default_reasoning: Option<ReasoningEffort>,
    proxy_override: bool,
    service_tier: Option<String>,
    host: serde_json::Value,
}

fn decode_client_model(bytes: &[u8]) -> Result<DurableClientModel> {
    anyhow::ensure!(
        bytes.len() <= 512 * 1024,
        "Model snapshot exceeds storage limit"
    );
    let snapshot: DurableClientModel = serde_json::from_slice(bytes)
        .map_err(|_| anyhow::anyhow!("Invalid client model snapshot"))?;
    anyhow::ensure!(
        snapshot.version == 1 && snapshot.host.is_object() && !snapshot.selection.trim().is_empty(),
        "Unsupported client model snapshot"
    );
    Ok(snapshot)
}

#[derive(Clone, Default)]
pub(crate) struct ClientModelOptions {
    /// Presentation hint from the last successful turn refresh. Never authorizes a web request.
    pub search_source_available: Option<bool>,
    pub model_selection_mode: ModelSelectionMode,
    pub pending_model_selection: Option<String>,
    pub reasoning: Option<ReasoningEffort>,
    pub default_reasoning: Option<ReasoningEffort>,
    pub selection: Option<(Option<String>, String)>,
    pub proxy: Option<Option<String>>,
    pub service_tier: Option<String>,
    pub frozen_host: Option<Vec<u8>>,
}

impl ClientModelOptions {
    pub(crate) fn bind_model(&mut self, settings: &Settings) {
        let next = (settings.active_provider.clone(), settings.model.clone());
        if self.selection.as_ref().is_some_and(|old| old != &next) {
            // The proxy belongs to the conversation transport; reasoning and
            // service tier belong to the chosen model, including automatic switches.
            let proxy = self.proxy.clone();
            let model_selection_mode = self.model_selection_mode;
            *self = Self {
                proxy,
                model_selection_mode,
                default_reasoning: settings.model_reasoning_effort.clone(),
                ..Self::default()
            };
        }
        self.selection = Some(next);
    }
}

impl QueryEngine {
    /// Validate and queue an explicit model selection for the next provider
    /// boundary. The in-flight provider request keeps its captured snapshot.
    pub fn queue_client_model_selection_for_boundary(&self, requested: &str) -> Result<()> {
        let requested = requested.trim();
        anyhow::ensure!(
            requested
                .split_once("::")
                .is_some_and(|(provider, model)| !provider.is_empty() && !model.is_empty()),
            "A qualified Provider::model selection is required"
        );
        let (next, _) = self.resolve_client_model_configuration(requested)?;
        let previous = recover_read_lock(&self.settings, "settings").clone();
        validate_client_selection(&previous, &next)?;
        let selection = canonical_selection(&next, Some(requested))?;
        recover_write_lock(&self.client_model_options, "client model options")
            .pending_model_selection = Some(selection);
        Ok(())
    }

    /// Apply a queued explicit model at a provider boundary, if one is pending.
    pub fn apply_pending_client_model_selection(&self) -> Result<Option<String>> {
        let requested = recover_write_lock(&self.client_model_options, "client model options")
            .pending_model_selection
            .take();
        let Some(requested) = requested else {
            return Ok(None);
        };
        self.refresh_client_model_configuration(Some(&requested))?;
        Ok(Some(self.client_model_selector()))
    }

    pub fn clear_pending_client_model_selection(&self) {
        recover_write_lock(&self.client_model_options, "client model options")
            .pending_model_selection = None;
    }

    /// Resolve a prospective request without activating it or changing the
    /// accepted session snapshot. Settings and credentials stay inside the host.
    pub fn resolve_client_model_configuration(
        &self,
        requested: &str,
    ) -> Result<(Settings, std::sync::Arc<dyn kcoder_api::Provider>)> {
        anyhow::ensure!(
            requested
                .split_once("::")
                .is_some_and(|(id, model)| !id.is_empty() && !model.is_empty()),
            "A qualified Provider::model selection is required"
        );
        if let Some(source) = &self.client_model_configuration {
            let settings = source.settings(requested)?;
            let provider = source.provider(&settings)?;
            return Ok((settings, provider));
        }
        let (id, model) = requested
            .split_once("::")
            .expect("qualified selection validated");
        let mut settings = recover_read_lock(&self.settings, "settings").clone();
        settings.apply_discovered_model(id, model)?;
        let kind = kcoder_api::ProviderKind::from_settings(&settings)?
            .context("Selected model has no provider")?;
        let provider = kcoder_api::ProviderFactory::new(&settings).build(kind, model)?;
        Ok((settings, provider))
    }

    /// Build a private prospective request copy with the session's authorized
    /// host transport and credential resolver, without activating it.
    pub fn build_client_model_configuration(
        &self,
        settings: &Settings,
    ) -> Result<std::sync::Arc<dyn kcoder_api::Provider>> {
        if let Some(source) = &self.client_model_configuration {
            return source.provider(settings);
        }
        let kind = kcoder_api::ProviderKind::from_settings(settings)?
            .context("Selected model has no provider")?;
        kcoder_api::ProviderFactory::new(settings).build(kind, &settings.model)
    }

    pub fn model_configuration_file_sources(
        &self,
    ) -> Result<Option<Vec<kcoder_config::ModelConfigurationFieldSources>>> {
        match &self.client_model_configuration {
            Some(source) => source.configuration_file_sources(),
            None => Ok(None),
        }
    }

    pub fn active_model_configuration_summary(
        &self,
    ) -> Result<kcoder_types::ModelConfigurationSummary> {
        let settings = recover_read_lock(&self.settings, "settings").clone();
        let mut summary = crate::model_configuration_summary(
            &settings,
            kcoder_types::ModelConfigurationBoundary::SessionSnapshot,
        )?;
        summary.tool_set = Some(kcoder_types::ModelToolSetSummary {
            profile: Some(settings.tools.profile.as_str().into()),
            registry_scope: if self.agent_depth() > 0 {
                kcoder_types::ModelToolRegistryScope::SessionRole
            } else {
                kcoder_types::ModelToolRegistryScope::SessionRegistry
            },
            registered_tool_count: Some(self.active_tool_registry().names().len()),
            exposed_tool_count: None,
        });
        // Do not reload files for an active snapshot: the chosen model may have
        // been removed while its accepted turn is still completing.
        for field in [
            "endpoint",
            "api_format",
            "chat_protocol",
            "capabilities",
            "context_window_tokens",
            "max_output_tokens",
            "output_headroom_tokens",
            "reasoning_effort",
            "extra_body",
            "tools.profile",
        ] {
            summary
                .sources
                .insert(field.into(), ["session_snapshot".into()].into());
        }
        let options = recover_read_lock(&self.client_model_options, "client model options");
        if options.reasoning.is_some() {
            summary
                .sources
                .insert("reasoning_effort".into(), ["turn".into()].into());
        }
        Ok(summary)
    }

    /// Call under the owning session's execution gate, after explicit overrides.
    pub fn freeze_client_model(&self) -> Result<Option<Vec<u8>>> {
        let Some(source) = &self.client_model_configuration else {
            return Ok(None);
        };
        let provider = self.current_provider();
        if !provider.supports_client_runtime_reconfiguration() {
            return Ok(None);
        }
        let settings = recover_read_lock(&self.settings, "settings").clone();
        let options = recover_read_lock(&self.client_model_options, "client model options").clone();
        let host = if let Some(frozen) = &options.frozen_host {
            source.refreeze_model(frozen, &settings)?
        } else {
            let Some(host) = source.freeze_model(&settings, provider.as_ref())? else {
                return Ok(None);
            };
            host
        };
        let host: serde_json::Value = serde_json::from_slice(&host)
            .map_err(|_| anyhow::anyhow!("Invalid host model snapshot"))?;
        anyhow::ensure!(host.is_object(), "Host model snapshot must be an object");
        let bytes = serde_json::to_vec(&DurableClientModel {
            version: 1,
            selection: canonical_selection(&settings, None)?,
            mode: options.model_selection_mode,
            reasoning: options.reasoning,
            default_reasoning: options.default_reasoning,
            proxy_override: options.proxy.is_some(),
            service_tier: options.service_tier,
            host,
        })?;
        anyhow::ensure!(
            bytes.len() <= 512 * 1024,
            "Model snapshot exceeds storage limit"
        );
        Ok(Some(bytes))
    }

    /// Restore only after the caller verifies the parent attempt's accepted identity.
    /// Current permissions, tools and extensions remain owned by this runtime.
    pub fn thaw_client_model(&self, bytes: &[u8], proxy_credentials: Option<String>) -> Result<()> {
        self.thaw_client_model_with_mode(decode_client_model(bytes)?, proxy_credentials, None, None)
    }

    /// Resolve explicit changes relative to the failed model, not a new default.
    /// A deliberate replacement does not need the old provider's revoked key.
    pub fn prepare_client_model_from_snapshot(
        &self,
        bytes: &[u8],
        requested: Option<&str>,
        proxy_override: Option<&str>,
    ) -> Result<()> {
        self.prepare_client_model_continuation(
            bytes,
            ClientModelContinuationOptions {
                model: requested,
                proxy_url: proxy_override,
                ..Default::default()
            },
        )
    }

    fn thaw_client_model_with_mode(
        &self,
        snapshot: DurableClientModel,
        proxy_credentials: Option<String>,
        mode: Option<ModelSelectionMode>,
        proxy_override: Option<&str>,
    ) -> Result<()> {
        let source = self
            .client_model_configuration
            .as_ref()
            .context("Model snapshot restoration is unsupported")?;
        let previous = recover_read_lock(&self.settings, "settings").clone();
        let host = serde_json::to_vec(&snapshot.host)?;
        let (next, provider) = if let Some(proxy) = proxy_override {
            source.thaw_model_with_proxy_override(&host, proxy)?
        } else {
            source.thaw_model(
                &host,
                proxy_credentials.or_else(|| previous.provider_proxy_url.clone()),
            )?
        };
        anyhow::ensure!(
            canonical_selection(&next, None)? == snapshot.selection,
            "Restored model selection does not match the snapshot"
        );
        let options = ClientModelOptions {
            search_source_available: None,
            model_selection_mode: mode.unwrap_or(snapshot.mode),
            pending_model_selection: None,
            reasoning: snapshot.reasoning,
            default_reasoning: snapshot.default_reasoning,
            selection: Some((next.active_provider.clone(), next.model.clone())),
            proxy: (snapshot.proxy_override || proxy_override.is_some())
                .then(|| next.provider_proxy_url.clone()),
            service_tier: snapshot.service_tier,
            frozen_host: Some(serde_json::to_vec(&snapshot.host)?),
        };
        self.state
            .set_model_selection(options.model_selection_mode, Some(snapshot.selection))?;
        *recover_write_lock(&self.provider, "provider") = provider;
        *recover_write_lock(&self.settings, "settings") = retained_model_fields(previous, &next);
        *recover_write_lock(&self.client_model_options, "client model options") = options;
        Ok(())
    }

    pub fn with_client_model_configuration(
        mut self,
        source: Arc<dyn ClientModelConfiguration>,
    ) -> Self {
        self.client_model_configuration = Some(source);
        recover_write_lock(&self.client_model_options, "client model options")
            .model_selection_mode = self.state.model_selection_mode();
        self
    }

    /// Forked private conversations retain their source's model configuration
    /// identity, but must not share mutable client option selections.
    pub fn with_client_model_configuration_from(mut self, source: &Self) -> Self {
        self.client_model_configuration = source.client_model_configuration.clone();
        self.client_model_options = Arc::new(RwLock::new(
            recover_read_lock(&source.client_model_options, "client model options").clone(),
        ));
        self
    }

    /// A continuation is still the same logical turn: keep its semantic snapshot
    /// unless the caller explicitly chooses a different model.
    pub fn prepare_client_model_for_turn(
        &self,
        requested: Option<&str>,
        continuing: bool,
    ) -> Result<()> {
        if requested.is_some() {
            self.clear_pending_client_model_selection();
        }
        if continuing {
            let settings = recover_read_lock(&self.settings, "settings");
            if canonical_selection(&settings, requested)? == canonical_selection(&settings, None)? {
                if requested.is_some() {
                    self.state
                        .set_model_selection_mode(ModelSelectionMode::Explicit)?;
                    recover_write_lock(&self.client_model_options, "client model options")
                        .model_selection_mode = ModelSelectionMode::Explicit;
                }
                return Ok(());
            }
        }
        if requested.is_none() && self.follows_target_default_model() {
            return self.refresh_client_default_model_configuration();
        }
        self.refresh_client_model_configuration(requested)
    }

    pub fn supports_target_default_model_selection(&self) -> bool {
        self.current_provider()
            .supports_client_runtime_reconfiguration()
            && self
                .client_model_configuration
                .as_ref()
                .is_some_and(|source| source.supports_default_selection())
    }

    pub fn supports_in_turn_model_switch(&self) -> bool {
        self.current_provider()
            .supports_client_runtime_reconfiguration()
            && self.client_model_configuration.is_some()
    }

    pub fn follows_target_default_model(&self) -> bool {
        recover_read_lock(&self.client_model_options, "client model options").model_selection_mode
            == ModelSelectionMode::FollowTargetDefault
    }

    /// Enable follow-default only after the current target default can be built.
    /// Hosts must hold their idle execution gate. Persistence precedes activation.
    pub fn follow_target_default_model(&self) -> Result<()> {
        self.refresh_client_default_with_mode(Some(ModelSelectionMode::FollowTargetDefault))
    }

    /// The caller must hold the resident execution gate. Build completely before
    /// replacing the old runtime; an invalid/deleted model leaves history intact.
    pub fn refresh_client_model_configuration(&self, requested: Option<&str>) -> Result<()> {
        let Some(source) = &self.client_model_configuration else {
            return requested.map_or(Ok(()), |model| self.select_client_model(model));
        };
        if !self
            .current_provider()
            .supports_client_runtime_reconfiguration()
        {
            return requested.map_or(Ok(()), |model| self.select_client_model(model));
        }
        let previous = recover_read_lock(&self.settings, "settings").clone();
        let restored_selection = if requested.is_none() && !self.follows_target_default_model() {
            self.state.selected_model()
        } else {
            None
        };
        let selection =
            canonical_selection(&previous, requested.or(restored_selection.as_deref()))?;
        let next = source.settings(&selection)?;
        self.apply_resolved_client_model_configuration(
            source.as_ref(),
            previous,
            next,
            requested.map(|_| ModelSelectionMode::Explicit),
        )
    }

    /// Explicitly resolve the target default at an idle turn boundary.
    /// This does not change persistent selection intent; the host owns that state.
    pub fn refresh_client_default_model_configuration(&self) -> Result<()> {
        self.refresh_client_default_with_mode(None)
    }

    fn refresh_client_default_with_mode(&self, mode: Option<ModelSelectionMode>) -> Result<()> {
        anyhow::ensure!(
            self.current_provider()
                .supports_client_runtime_reconfiguration(),
            "This provider cannot follow target model defaults"
        );
        let source = self
            .client_model_configuration
            .as_ref()
            .context("Target default model selection is not supported by this host")?;
        let next = source
            .default_settings()?
            .context("Target default model selection is not supported by this host")?;
        let previous = recover_read_lock(&self.settings, "settings").clone();
        self.apply_resolved_client_model_configuration(source.as_ref(), previous, next, mode)
    }

    fn apply_resolved_client_model_configuration(
        &self,
        source: &dyn ClientModelConfiguration,
        previous: Settings,
        next: Settings,
        mode: Option<ModelSelectionMode>,
    ) -> Result<()> {
        validate_client_selection(&previous, &next)?;
        let (next, mut options) = self.resolve_client_model_option_overrides(next)?;
        let provider = source.provider(&next)?;
        // Reuse the configuration already loaded for this turn. The actual request
        // rechecks live policy through the bound reader, including any revocation.
        options.search_source_available = Some(next.web.search.providers.iter().any(|p| p.enabled));
        options.frozen_host = None;
        if let Some(mode) = mode {
            options.model_selection_mode = mode;
        }
        self.state.set_model_selection(
            options.model_selection_mode,
            Some(canonical_selection(&next, None)?),
        )?;
        let retained = retained_model_fields(previous, &next);
        *recover_write_lock(&self.provider, "provider") = provider;
        *recover_write_lock(&self.settings, "settings") = retained;
        *recover_write_lock(&self.client_model_options, "client model options") = options;
        Ok(())
    }
}

fn validate_client_selection(previous: &Settings, next: &Settings) -> Result<()> {
    if let Some(profile) = next.active_provider.as_ref() {
        let was_configured = previous
            .providers
            .get(profile)
            .is_some_and(|p| p.has_model(&next.model));
        let still_configured = next
            .providers
            .get(profile)
            .is_some_and(|p| p.has_model(&next.model));
        if was_configured && !still_configured {
            anyhow::bail!(
                "Selected model was removed from its provider; select an available model"
            );
        }
        if !still_configured {
            anyhow::ensure!(
                next.providers.get(profile).is_some_and(|profile| profile
                    .discover_models
                    .unwrap_or(next.model_discovery.enabled)),
                "Selected model is not configured and model discovery is disabled"
            );
        }
    }
    Ok(())
}

pub(crate) fn retained_model_fields(previous: Settings, next: &Settings) -> Settings {
    let mut retained = previous;
    // Only model/transport/context fields cross this boundary. In particular,
    // tools, extension registries, permissions, goals and memory stay pinned.
    macro_rules! copy_fields { ($($field:ident),* $(,)?) => { $(retained.$field = next.$field.clone();)* }; }
    copy_fields!(
        active_provider,
        providers,
        stored_provider_credentials,
        revoked_provider_credentials,
        credential_overrides,
        model_discovery,
        active_model_selection,
        model,
        model_reasoning_effort,
        model_reasoning_policy,
        provider,
        api_format,
        request_timeout_secs,
        provider_no_proxy,
        provider_proxy_url,
        provider_extra_body,
        provider_chat_protocol,
        model_capabilities,
        api_key,
        base_url,
        anthropic_api_key,
        anthropic_base_url,
        kunlunmeta_api_key,
        kunlunmeta_base_url,
        openai_api_key,
        openai_base_url,
        openai_user_agent,
        local_api_key,
        local_base_url,
        gemini_api_key,
        gemini_base_url,
        grok_api_key,
        grok_base_url,
        credential_store,
        context_window_tokens,
        context_output_headroom,
        auto_compact_threshold_tokens,
        max_tokens,
        max_retries,
        retry_base_delay_ms
    );
    retained
}

fn canonical_selection(settings: &Settings, requested: Option<&str>) -> Result<String> {
    let current = || {
        settings
            .active_provider
            .as_ref()
            .map(|provider| format!("{provider}::{}", settings.model))
            .unwrap_or_else(|| settings.model.clone())
    };
    let Some(requested) = requested else {
        return Ok(current());
    };
    let requested = requested.trim();
    anyhow::ensure!(!requested.is_empty(), "model selection is empty");
    if let Some((profile, model)) = requested.split_once("::") {
        anyhow::ensure!(
            !profile.is_empty() && !model.is_empty(),
            "model selection must include a provider and model"
        );
    }
    if requested.contains("::") || settings.providers.contains_key(requested) {
        return Ok(requested.into());
    }
    if requested == settings.model {
        return Ok(current());
    }
    if let Some(active) = settings.active_provider.as_ref()
        && settings
            .providers
            .get(active)
            .is_some_and(|profile| profile.has_model(requested))
    {
        return Ok(format!("{active}::{requested}"));
    }
    if let Some((id, _)) = settings
        .providers
        .iter()
        .find(|(_, profile)| profile.has_model(requested))
    {
        return Ok(format!("{id}::{requested}"));
    }
    Ok(settings
        .active_provider
        .as_ref()
        .map(|id| format!("{id}::{requested}"))
        .unwrap_or_else(|| requested.into()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::{engine_builder::TestEngineBuilder, providers::EmptyProvider};

    struct DurableSource {
        live: Arc<RwLock<Settings>>,
        reject: Arc<std::sync::atomic::AtomicBool>,
    }
    impl ClientModelConfiguration for DurableSource {
        fn settings(&self, _: &str) -> Result<Settings> {
            Ok(self.live.read().unwrap().clone())
        }
        fn provider(&self, _: &Settings) -> Result<Arc<dyn Provider>> {
            Ok(Arc::new(EmptyProvider))
        }
        fn refreeze_model(&self, _: &[u8], settings: &Settings) -> Result<Vec<u8>> {
            Ok(serde_json::to_vec(
                &kcoder_config::ModelRequestSnapshot::capture(settings)?,
            )?)
        }
        fn freeze_model(&self, settings: &Settings, _: &dyn Provider) -> Result<Option<Vec<u8>>> {
            Ok(Some(serde_json::to_vec(
                &kcoder_config::ModelRequestSnapshot::capture(settings)?,
            )?))
        }
        fn thaw_model(
            &self,
            bytes: &[u8],
            _: Option<String>,
        ) -> Result<(Settings, Arc<dyn Provider>)> {
            anyhow::ensure!(
                !self.reject.load(std::sync::atomic::Ordering::SeqCst),
                "credential rejected"
            );
            let frozen: kcoder_config::ModelRequestSnapshot = serde_json::from_slice(bytes)?;
            let mut current = self.live.read().unwrap().clone();
            frozen.apply_to(&mut current);
            Ok((current, Arc::new(EmptyProvider)))
        }
        fn thaw_model_with_proxy_override(
            &self,
            bytes: &[u8],
            proxy_url: &str,
        ) -> Result<(Settings, Arc<dyn Provider>)> {
            let (mut settings, provider) = self.thaw_model(bytes, None)?;
            settings.provider_proxy_url = (!proxy_url.is_empty()).then(|| proxy_url.into());
            Ok((settings, provider))
        }
    }

    #[test]
    fn durable_model_restoration_preserves_intent_and_non_model_runtime_state() {
        let directory = tempfile::tempdir().unwrap();
        let mut original = Settings {
            active_provider: None,
            provider: Some("openai".into()),
            model: "frozen-model".into(),
            model_reasoning_effort: Some(ReasoningEffort::High),
            ..Settings::default()
        };
        original.tools.disabled = vec!["pinned-tools".into()];
        let live = Arc::new(RwLock::new(original.clone()));
        let reject = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let engine = TestEngineBuilder::new(directory.path())
            .settings(original)
            .build_with_profile_directory()
            .with_client_model_configuration(Arc::new(DurableSource {
                live: live.clone(),
                reject: reject.clone(),
            }));
        {
            let mut options = engine.client_model_options.write().unwrap();
            options.model_selection_mode = ModelSelectionMode::FollowTargetDefault;
            options.reasoning = Some(ReasoningEffort::High);
            options.proxy = Some(Some(
                "http://user:private-proxy-password@proxy.invalid".into(),
            ));
        }
        let frozen = engine.freeze_client_model().unwrap().unwrap();
        assert!(!String::from_utf8_lossy(&frozen).contains("private-proxy-password"));
        live.write().unwrap().tools.disabled = vec!["must-not-replace-tools".into()];
        engine.settings.write().unwrap().model = "current-default".into();
        engine.thaw_client_model(&frozen, None).unwrap();
        assert_eq!(engine.settings.read().unwrap().model, "frozen-model");
        assert_eq!(
            engine.settings.read().unwrap().tools.disabled,
            vec!["pinned-tools"]
        );
        assert!(engine.follows_target_default_model());
        assert_eq!(
            engine.client_model_options.read().unwrap().reasoning,
            Some(ReasoningEffort::High)
        );
        assert_eq!(
            engine.state.selected_model().as_deref(),
            Some("frozen-model")
        );
        engine
            .set_client_runtime_options(None, Some("fast"))
            .unwrap();
        let refrozen: serde_json::Value =
            serde_json::from_slice(&engine.freeze_client_model().unwrap().unwrap()).unwrap();
        assert_eq!(refrozen["host"]["extra_body"]["service_tier"], "priority");
        reject.store(true, std::sync::atomic::Ordering::SeqCst);
        assert!(
            engine
                .set_client_runtime_options(None, Some("standard"))
                .is_err()
        );
        assert_eq!(
            engine.settings.read().unwrap().provider_extra_body["service_tier"],
            "priority"
        );
        assert!(engine.thaw_client_model(&frozen, None).is_err());
        assert_eq!(engine.settings.read().unwrap().model, "frozen-model");
        reject.store(false, std::sync::atomic::Ordering::SeqCst);
        let mut malformed: serde_json::Value = serde_json::from_slice(&frozen).unwrap();
        malformed["selection"] = serde_json::json!("another-model");
        assert!(
            engine
                .thaw_client_model(&serde_json::to_vec(&malformed).unwrap(), None)
                .is_err()
        );
        assert_eq!(
            engine.state.selected_model().as_deref(),
            Some("frozen-model")
        );
        malformed["mode"] = serde_json::json!("private-invalid-value");
        let error = engine
            .thaw_client_model(&serde_json::to_vec(&malformed).unwrap(), None)
            .unwrap_err();
        assert!(!format!("{error:#}").contains("private-invalid-value"));
        reject.store(true, std::sync::atomic::Ordering::SeqCst);
        assert!(
            engine
                .prepare_client_model_from_snapshot(&frozen, Some("frozen-model"), None)
                .is_err()
        );
        assert!(
            engine
                .prepare_client_model_from_snapshot(&frozen, Some(" "), None)
                .is_err()
        );
        live.write().unwrap().model = "replacement-model".into();
        engine
            .prepare_client_model_from_snapshot(&frozen, Some("replacement-model"), None)
            .unwrap();
        assert_eq!(engine.settings.read().unwrap().model, "replacement-model");
        assert!(!engine.follows_target_default_model());
        reject.store(false, std::sync::atomic::Ordering::SeqCst);
        engine
            .prepare_client_model_from_snapshot(&frozen, Some("frozen-model"), None)
            .unwrap();
        assert_eq!(engine.settings.read().unwrap().model, "frozen-model");
        assert!(!engine.follows_target_default_model());
        engine
            .prepare_client_model_from_snapshot(&frozen, None, Some("http://new-proxy.invalid"))
            .unwrap();
        assert_eq!(
            engine
                .settings
                .read()
                .unwrap()
                .provider_proxy_url
                .as_deref(),
            Some("http://new-proxy.invalid")
        );
        assert_eq!(
            engine.client_model_options.read().unwrap().proxy,
            Some(Some("http://new-proxy.invalid".into()))
        );
        engine
            .prepare_client_model_from_snapshot(&frozen, None, Some(""))
            .unwrap();
        assert_eq!(
            engine.client_model_options.read().unwrap().proxy,
            Some(None)
        );
    }

    #[test]
    fn explicit_current_reloads_same_model_without_mutating_on_invalid_options() {
        let directory = tempfile::tempdir().unwrap();
        let mut initial = Settings {
            active_provider: None,
            model: "same-model".into(),
            ..Settings::default()
        };
        initial
            .provider_extra_body
            .insert("temperature".into(), serde_json::json!(0.2));
        let live = Arc::new(RwLock::new(initial.clone()));
        let reject = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let engine = TestEngineBuilder::new(directory.path())
            .settings(initial)
            .build_with_profile_directory()
            .with_client_model_configuration(Arc::new(DurableSource {
                live: live.clone(),
                reject,
            }));
        let frozen = engine.freeze_client_model().unwrap().unwrap();
        live.write()
            .unwrap()
            .provider_extra_body
            .insert("temperature".into(), serde_json::json!(0.9));
        engine
            .prepare_client_model_from_snapshot(&frozen, Some("same-model"), None)
            .unwrap();
        assert_eq!(
            engine.settings.read().unwrap().provider_extra_body["temperature"],
            0.2
        );
        let before = engine.state.selected_model();
        assert!(
            engine
                .prepare_client_model_continuation(
                    &frozen,
                    ClientModelContinuationOptions {
                        model: Some("same-model"),
                        configuration: kcoder_types::RetryModelConfiguration::Current,
                        service_tier: Some("invalid"),
                        ..Default::default()
                    }
                )
                .is_err()
        );
        assert_eq!(engine.state.selected_model(), before);
        assert_eq!(
            engine.settings.read().unwrap().provider_extra_body["temperature"],
            0.2
        );
        engine
            .prepare_client_model_continuation(
                &frozen,
                ClientModelContinuationOptions {
                    model: Some("same-model"),
                    configuration: kcoder_types::RetryModelConfiguration::Current,
                    ..Default::default()
                },
            )
            .unwrap();
        assert_eq!(
            engine.settings.read().unwrap().provider_extra_body["temperature"],
            0.9
        );
    }

    struct Source(Arc<RwLock<Settings>>);
    impl ClientModelConfiguration for Source {
        fn settings(&self, selection: &str) -> Result<Settings> {
            let mut settings = self.0.read().unwrap().clone();
            let (profile, model) = selection.split_once("::").unwrap();
            settings.apply_discovered_model(profile, model)?;
            Ok(settings)
        }
        fn provider(&self, _: &Settings) -> Result<Arc<dyn Provider>> {
            Ok(Arc::new(EmptyProvider))
        }
    }

    #[test]
    fn refresh_preserves_non_model_settings_and_explicit_effort_ownership() {
        let directory = tempfile::tempdir().unwrap();
        let mut initial = Settings::default();
        let mut profile = kcoder_config::default_active_provider_config();
        profile.default_model = "fixture".into();
        profile.models.clear();
        profile.discover_models = Some(false);
        profile.reasoning_effort = Some(ReasoningEffort::Low);
        profile
            .extra_body
            .insert("service_tier".into(), serde_json::json!("default"));
        initial.providers.insert("fixture".into(), profile);
        initial
            .apply_discovered_model("fixture", "fixture")
            .unwrap();
        initial.tools.disabled = vec!["keep-original-tools".into()];
        let latest = Arc::new(RwLock::new(initial.clone()));
        let engine = TestEngineBuilder::new(directory.path())
            .settings(initial.clone())
            .build_with_profile_directory()
            .with_client_model_configuration(Arc::new(Source(latest.clone())));
        // Explicitly selecting the old default must remain explicit after refresh.
        assert!(
            engine
                .refresh_client_model_configuration(Some("fixture::unknown"))
                .is_err()
        );
        assert!(
            engine
                .refresh_client_model_configuration(Some("::fixture"))
                .is_err()
        );
        engine.set_client_reasoning_effort("low").unwrap();
        engine
            .set_client_runtime_options(Some(""), Some("standard"))
            .unwrap();
        {
            let mut next = latest.write().unwrap();
            next.providers.get_mut("fixture").unwrap().reasoning_effort =
                Some(ReasoningEffort::Medium);
            next.providers
                .get_mut("fixture")
                .unwrap()
                .extra_body
                .insert("temperature".into(), serde_json::json!(0.7));
            next.tools.disabled = vec!["unwanted-tool-change".into()];
            next.provider_proxy_url = Some("http://127.0.0.1:9".into());
            next.providers
                .get_mut("fixture")
                .unwrap()
                .extra_body
                .insert("service_tier".into(), serde_json::json!("priority"));
        }
        engine.refresh_client_model_configuration(None).unwrap();
        {
            let current = engine.settings.read().unwrap();
            assert_eq!(current.model_reasoning_effort, Some(ReasoningEffort::Low));
            assert_eq!(current.provider_extra_body["temperature"], 0.7);
            assert_eq!(current.provider_extra_body["service_tier"], "default");
            assert!(current.provider_proxy_url.is_none());
            assert_eq!(current.tools.disabled, initial.tools.disabled);
            assert_eq!(current.permission_mode, initial.permission_mode);
        }
        latest
            .write()
            .unwrap()
            .providers
            .get_mut("fixture")
            .unwrap()
            .reasoning_effort = Some(ReasoningEffort::High);
        engine.set_client_reasoning_effort("default").unwrap();
        assert_eq!(
            engine.settings.read().unwrap().model_reasoning_effort,
            Some(ReasoningEffort::Medium)
        );
        engine.refresh_client_model_configuration(None).unwrap();
        assert_eq!(
            engine.settings.read().unwrap().model_reasoning_effort,
            Some(ReasoningEffort::High)
        );
        engine.set_client_reasoning_effort("low").unwrap();
        {
            let mut settings = latest.write().unwrap();
            let mut other = settings.providers["fixture"].clone();
            other.default_model = "other-model".into();
            settings.providers.insert("other".into(), other);
        }
        engine
            .refresh_client_model_configuration(Some("other::other-model"))
            .unwrap();
        {
            let current = engine.settings.read().unwrap();
            assert_eq!(current.model_reasoning_effort, Some(ReasoningEffort::High));
            assert_eq!(current.provider_extra_body["service_tier"], "priority");
            assert!(current.provider_proxy_url.is_none());
        }
        latest.write().unwrap().providers.remove("other");
        assert!(engine.refresh_client_model_configuration(None).is_err());
        assert_eq!(engine.model_name(), "other-model");
    }
    #[test]
    fn client_reconfiguration_keeps_the_session_provider_factory() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        struct CountedSource(Arc<AtomicUsize>);
        impl ClientModelConfiguration for CountedSource {
            fn settings(&self, _: &str) -> Result<Settings> {
                anyhow::bail!("reconfiguration must retain the current semantic snapshot")
            }
            fn provider(&self, _: &Settings) -> Result<Arc<dyn Provider>> {
                self.0.fetch_add(1, Ordering::SeqCst);
                Ok(Arc::new(EmptyProvider))
            }
        }
        let directory = tempfile::tempdir().unwrap();
        let mut settings = Settings::default();
        let mut profile = kcoder_config::default_active_provider_config();
        profile.default_model = "fixture".into();
        profile.models.clear();
        settings.providers.insert("fixture".into(), profile);
        settings
            .apply_discovered_model("fixture", "fixture")
            .unwrap();
        let calls = Arc::new(AtomicUsize::new(0));
        let engine = TestEngineBuilder::new(directory.path())
            .settings(settings)
            .build_with_profile_directory()
            .with_client_model_configuration(Arc::new(CountedSource(calls.clone())));
        engine.switch_provider_profile("fixture").unwrap();
        engine
            .switch_discovered_model("fixture", "fixture")
            .unwrap();
        engine
            .set_client_runtime_options(Some("http://127.0.0.1:9"), None)
            .unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 3);
    }

    #[test]
    fn switching_models_persists_the_session_selection_for_the_next_turn() {
        let directory = tempfile::tempdir().unwrap();
        let mut settings = Settings::default();
        let mut profile = kcoder_config::default_active_provider_config();
        profile.default_model = "original-model".into();
        profile.models.clear();
        profile.discover_models = Some(true);
        settings.providers.insert("fixture".into(), profile);
        settings.apply_provider(Some("fixture")).unwrap();

        let engine = TestEngineBuilder::new(directory.path())
            .settings(settings.clone())
            .build_with_profile_directory()
            .with_client_model_configuration(Arc::new(Source(Arc::new(RwLock::new(settings)))));
        engine
            .state
            .set_model_selection(
                ModelSelectionMode::Explicit,
                Some("fixture::original-model".into()),
            )
            .unwrap();

        engine
            .switch_discovered_model("fixture", "next-model")
            .unwrap();
        assert_eq!(
            engine.state.selected_model().as_deref(),
            Some("fixture::next-model")
        );
        engine.prepare_client_model_for_turn(None, false).unwrap();

        assert_eq!(engine.model_name(), "next-model");
        assert_eq!(
            engine.state.selected_model().as_deref(),
            Some("fixture::next-model")
        );
        assert_eq!(
            engine.state.model_selection_mode(),
            ModelSelectionMode::Explicit
        );
    }

    #[test]
    fn queued_mid_turn_model_selection_applies_only_at_the_next_boundary() {
        let directory = tempfile::tempdir().unwrap();
        let mut settings = Settings::default();
        let mut profile = kcoder_config::default_active_provider_config();
        profile.default_model = "original-model".into();
        profile.models.clear();
        profile.discover_models = Some(true);
        settings.providers.insert("fixture".into(), profile);
        settings.apply_provider(Some("fixture")).unwrap();
        let engine = TestEngineBuilder::new(directory.path())
            .settings(settings.clone())
            .build_with_profile_directory()
            .with_client_model_configuration(Arc::new(Source(Arc::new(RwLock::new(settings)))));
        engine
            .state
            .set_model_selection(
                ModelSelectionMode::Explicit,
                Some("fixture::original-model".into()),
            )
            .unwrap();

        engine
            .queue_client_model_selection_for_boundary("fixture::next-model")
            .unwrap();
        assert_eq!(engine.model_name(), "original-model");
        assert_eq!(
            engine.state.selected_model().as_deref(),
            Some("fixture::original-model")
        );

        assert_eq!(
            engine
                .apply_pending_client_model_selection()
                .unwrap()
                .as_deref(),
            Some("fixture::next-model")
        );
        assert_eq!(engine.model_name(), "next-model");
        assert_eq!(
            engine.state.selected_model().as_deref(),
            Some("fixture::next-model")
        );
    }

    #[test]
    fn explicit_next_turn_selection_supersedes_a_queued_live_selection() {
        let directory = tempfile::tempdir().unwrap();
        let mut settings = Settings::default();
        let mut profile = kcoder_config::default_active_provider_config();
        profile.default_model = "original-model".into();
        profile.models.clear();
        profile.discover_models = Some(true);
        settings.providers.insert("fixture".into(), profile);
        settings.apply_provider(Some("fixture")).unwrap();
        let engine = TestEngineBuilder::new(directory.path())
            .settings(settings.clone())
            .build_with_profile_directory()
            .with_client_model_configuration(Arc::new(Source(Arc::new(RwLock::new(settings)))));

        engine
            .queue_client_model_selection_for_boundary("fixture::queued-model")
            .unwrap();
        engine
            .prepare_client_model_for_turn(Some("fixture::new-turn-model"), false)
            .unwrap();

        assert_eq!(engine.model_name(), "new-turn-model");
        assert_eq!(engine.apply_pending_client_model_selection().unwrap(), None);
    }

    #[tokio::test]
    async fn discovery_uses_the_bound_source_for_each_deployment() {
        struct RejectingSource(Arc<std::sync::Mutex<Vec<String>>>);
        impl ClientModelConfiguration for RejectingSource {
            fn settings(&self, _: &str) -> Result<Settings> {
                anyhow::bail!("discovery must not reload semantic settings")
            }
            fn provider(&self, settings: &Settings) -> Result<Arc<dyn Provider>> {
                self.0
                    .lock()
                    .unwrap()
                    .push(settings.active_provider.clone().unwrap());
                anyhow::bail!("bound credential rejected")
            }
        }
        let directory = tempfile::tempdir().unwrap();
        let mut settings = Settings::default();
        settings.providers.clear();
        settings.model_discovery.enabled = true;
        for name in ["fixture-a", "fixture-b"] {
            let mut profile = kcoder_config::default_active_provider_config();
            profile.discover_models = Some(true);
            settings.providers.insert(name.into(), profile);
        }
        let calls = Arc::new(std::sync::Mutex::new(Vec::new()));
        let engine = TestEngineBuilder::new(directory.path())
            .settings(settings)
            .build_with_profile_directory()
            .with_client_model_configuration(Arc::new(RejectingSource(calls.clone())));
        let groups = engine.discover_provider_models().await;
        assert_eq!(groups.len(), 2);
        assert_eq!(*calls.lock().unwrap(), vec!["fixture-a", "fixture-b"]);
        for group in groups {
            assert!(group.models.is_empty());
            assert!(group.error.is_some());
        }
    }

    #[tokio::test]
    async fn new_user_submission_reloads_before_appending_or_running_hooks() {
        struct RejectedSource;
        impl ClientModelConfiguration for RejectedSource {
            fn settings(&self, _: &str) -> Result<Settings> {
                anyhow::bail!("selected model was removed")
            }
            fn provider(&self, _: &Settings) -> Result<Arc<dyn Provider>> {
                panic!("invalid settings must not construct a provider")
            }
        }
        let temp = tempfile::tempdir().unwrap();
        let engine = TestEngineBuilder::new(temp.path())
            .build_with_profile_directory()
            .with_client_model_configuration(Arc::new(RejectedSource));
        let before = engine.state.messages().len();
        let events = engine
            .submit_message("do not append", &kcoder_permissions::AutoAllowPrompt)
            .await;
        assert_eq!(engine.state.messages().len(), before);
        assert_eq!(events.len(), 1);
        assert!(
            matches!(&events[0], EngineEvent::Error(message) if message.contains("selected model was removed"))
        );
    }

    #[test]
    fn current_catalog_drops_deleted_profiles_without_mutating_the_running_model() {
        struct CatalogSource(Arc<RwLock<Settings>>);
        impl ClientModelConfiguration for CatalogSource {
            fn settings(&self, selection: &str) -> Result<Settings> {
                let mut selected = self.0.read().unwrap().clone();
                let (profile, model) = selection.split_once("::").unwrap();
                selected.apply_provider(Some(profile))?;
                selected.model = model.into();
                Ok(selected)
            }
            fn provider(&self, _: &Settings) -> Result<Arc<dyn Provider>> {
                Ok(Arc::new(EmptyProvider))
            }
            fn catalog_settings(&self) -> Result<Option<Settings>> {
                Ok(Some(self.0.read().unwrap().clone()))
            }
        }
        let temp = tempfile::tempdir().unwrap();
        let mut initial = Settings::default();
        let mut profile = kcoder_config::default_active_provider_config();
        profile.default_model = "fixture-model".into();
        profile.models.clear();
        initial.providers.insert("fixture".into(), profile);
        initial.apply_provider(Some("fixture")).unwrap();
        let latest = Arc::new(RwLock::new(initial.clone()));
        let engine = TestEngineBuilder::new(temp.path())
            .settings(initial)
            .build_with_profile_directory()
            .with_client_model_configuration(Arc::new(CatalogSource(latest.clone())));
        assert!(
            engine
                .current_configured_model_profiles()
                .unwrap()
                .iter()
                .any(|p| p.profile_name == "fixture")
        );
        latest.write().unwrap().providers.remove("fixture");
        assert!(
            !engine
                .current_configured_model_profiles()
                .unwrap()
                .iter()
                .any(|p| p.profile_name == "fixture")
        );
        assert_eq!(engine.model_name(), "fixture-model");
        assert!(
            engine
                .settings
                .read()
                .unwrap()
                .providers
                .contains_key("fixture")
        );
    }

    #[test]
    fn explicit_default_refresh_updates_only_model_state_and_preserves_it_on_failure() {
        struct Defaults(Arc<RwLock<Settings>>, Arc<std::sync::atomic::AtomicBool>);
        impl ClientModelConfiguration for Defaults {
            fn settings(&self, _: &str) -> Result<Settings> {
                anyhow::bail!("must resolve default directly")
            }
            fn default_settings(&self) -> Result<Option<Settings>> {
                Ok(Some(self.0.read().unwrap().clone()))
            }
            fn provider(&self, _: &Settings) -> Result<Arc<dyn Provider>> {
                anyhow::ensure!(
                    !self.1.load(std::sync::atomic::Ordering::SeqCst),
                    "fixture build failure"
                );
                Ok(Arc::new(EmptyProvider))
            }
        }
        let temp = tempfile::tempdir().unwrap();
        let mut initial = Settings::default();
        for name in ["a", "b"] {
            let mut profile = kcoder_config::default_active_provider_config();
            profile.default_model = format!("model-{name}");
            profile.models.clear();
            initial.providers.insert(name.into(), profile);
        }
        initial.apply_provider(Some("a")).unwrap();
        initial.tools.disabled = vec!["pinned-tool".into()];
        let mut latest = initial.clone();
        latest.apply_provider(Some("b")).unwrap();
        latest.tools.disabled.clear();
        let latest = Arc::new(RwLock::new(latest));
        let failure = Arc::new(std::sync::atomic::AtomicBool::new(true));
        let engine = TestEngineBuilder::new(temp.path())
            .settings(initial)
            .build_with_profile_directory()
            .with_client_model_configuration(Arc::new(Defaults(latest.clone(), failure.clone())));
        assert!(engine.refresh_client_default_model_configuration().is_err());
        assert_eq!(engine.model_name(), "model-a");
        failure.store(false, std::sync::atomic::Ordering::SeqCst);
        engine.refresh_client_default_model_configuration().unwrap();
        assert_eq!(engine.model_name(), "model-b");
        assert_eq!(
            engine.settings.read().unwrap().tools.disabled,
            vec!["pinned-tool"]
        );
    }

    #[test]
    fn follow_default_changes_only_at_new_turns_and_explicit_selection_exits_it() {
        struct Source(Arc<RwLock<Settings>>);
        impl ClientModelConfiguration for Source {
            fn settings(&self, selection: &str) -> Result<Settings> {
                let mut settings = self.0.read().unwrap().clone();
                let (profile, model) = selection.split_once("::").unwrap();
                settings.apply_discovered_model(profile, model)?;
                Ok(settings)
            }
            fn default_settings(&self) -> Result<Option<Settings>> {
                Ok(Some(self.0.read().unwrap().clone()))
            }
            fn provider(&self, _: &Settings) -> Result<Arc<dyn Provider>> {
                Ok(Arc::new(EmptyProvider))
            }
        }
        let temp = tempfile::tempdir().unwrap();
        let mut initial = Settings::default();
        for name in ["a", "b"] {
            let mut profile = kcoder_config::default_active_provider_config();
            profile.default_model = format!("model-{name}");
            profile.models.clear();
            initial.providers.insert(name.into(), profile);
        }
        initial.apply_provider(Some("a")).unwrap();
        let latest = Arc::new(RwLock::new(initial.clone()));
        let engine = TestEngineBuilder::new(temp.path())
            .settings(initial)
            .build_with_profile_directory()
            .with_client_model_configuration(Arc::new(Source(latest.clone())));
        engine.follow_target_default_model().unwrap();
        assert_eq!(
            engine.state.model_selection_mode(),
            ModelSelectionMode::FollowTargetDefault
        );
        latest.write().unwrap().apply_provider(Some("b")).unwrap();
        engine.prepare_client_model_for_turn(None, true).unwrap();
        assert_eq!(engine.model_name(), "model-a");
        engine.prepare_client_model_for_turn(None, false).unwrap();
        assert_eq!(engine.model_name(), "model-b");
        assert!(engine.follows_target_default_model());
        assert!(
            engine
                .prepare_client_model_for_turn(Some("missing::model"), false)
                .is_err()
        );
        assert!(engine.follows_target_default_model());
        engine
            .prepare_client_model_for_turn(Some("b::model-b"), true)
            .unwrap();
        assert!(!engine.follows_target_default_model());
        assert_eq!(
            engine.state.model_selection_mode(),
            ModelSelectionMode::Explicit
        );
        latest.write().unwrap().apply_provider(Some("a")).unwrap();
        engine.prepare_client_model_for_turn(None, false).unwrap();
        assert_eq!(engine.model_name(), "model-b");
    }

    #[test]
    fn default_mode_persistence_failure_does_not_activate_resolved_provider() {
        struct Source(Settings);
        impl ClientModelConfiguration for Source {
            fn settings(&self, _: &str) -> Result<Settings> {
                Ok(self.0.clone())
            }
            fn default_settings(&self) -> Result<Option<Settings>> {
                Ok(Some(self.0.clone()))
            }
            fn provider(&self, _: &Settings) -> Result<Arc<dyn Provider>> {
                Ok(Arc::new(EmptyProvider))
            }
        }
        let temp = tempfile::tempdir().unwrap();
        let mut initial = Settings::default();
        let mut profile = kcoder_config::default_active_provider_config();
        profile.default_model = "replacement".into();
        profile.models.clear();
        initial.providers.insert("replacement".into(), profile);
        let mut next = initial.clone();
        next.apply_provider(Some("replacement")).unwrap();
        let engine = TestEngineBuilder::new(temp.path())
            .settings(initial)
            .build_with_profile_directory()
            .with_client_model_configuration(Arc::new(Source(next)));
        let original_model = engine.model_name();
        let original_provider = engine.current_provider();
        let blocker = temp.path().join("not-a-directory");
        std::fs::write(&blocker, b"fixture").unwrap();
        engine
            .state
            .with_deferred_history_path(blocker.join("history.jsonl"));
        assert!(engine.follow_target_default_model().is_err());
        assert_eq!(engine.model_name(), original_model);
        assert!(Arc::ptr_eq(&original_provider, &engine.current_provider()));
        assert!(!engine.follows_target_default_model());
        assert_eq!(
            engine.state.model_selection_mode(),
            ModelSelectionMode::Explicit
        );
    }

    #[test]
    fn restored_follow_intent_is_read_when_the_host_source_is_attached() {
        let temp = tempfile::tempdir().unwrap();
        let engine = TestEngineBuilder::new(temp.path()).build_with_profile_directory();
        engine
            .state
            .set_model_selection_mode(ModelSelectionMode::FollowTargetDefault)
            .unwrap();
        let source = Source(Arc::new(RwLock::new(Settings::default())));
        let engine = engine.with_client_model_configuration(Arc::new(source));
        assert!(engine.follows_target_default_model());
    }

    #[test]
    fn restored_explicit_identity_wins_over_a_new_target_default_with_same_model_name() {
        let temp = tempfile::tempdir().unwrap();
        let mut settings = Settings::default();
        for id in ["vendor-a", "vendor-b"] {
            let mut profile = kcoder_config::default_active_provider_config();
            profile.default_model = "shared-model".into();
            profile.models.clear();
            settings.providers.insert(id.into(), profile);
        }
        settings.apply_provider(Some("vendor-b")).unwrap();
        let latest = Arc::new(RwLock::new(settings.clone()));
        let engine = TestEngineBuilder::new(temp.path())
            .settings(settings)
            .build_with_profile_directory();
        engine
            .state
            .set_model_selection(
                ModelSelectionMode::Explicit,
                Some("vendor-a::shared-model".into()),
            )
            .unwrap();
        let engine = engine.with_client_model_configuration(Arc::new(Source(latest)));
        engine.prepare_client_model_for_turn(None, false).unwrap();
        assert_eq!(
            engine.settings.read().unwrap().active_provider.as_deref(),
            Some("vendor-a")
        );
        assert_eq!(
            engine.state.selected_model().as_deref(),
            Some("vendor-a::shared-model")
        );
        assert!(!engine.follows_target_default_model());
    }
    #[test]
    fn native_input_bounds_survive_live_same_model_refresh_without_changing_public_defaults() {
        let directory = tempfile::tempdir().unwrap();
        let settings = Settings {
            active_provider: None,
            model: "owned-native-bounded-model".into(),
            max_tokens: Some(4096),
            max_retries: 3,
            ..crate::test_support::engine_builder::fixture_settings()
        };
        let live = Arc::new(RwLock::new(settings.clone()));
        let make = || {
            TestEngineBuilder::new(directory.path())
                .settings(settings.clone())
                .build_with_profile_directory()
                .with_client_model_configuration(Arc::new(DurableSource {
                    live: live.clone(),
                    reject: Arc::new(std::sync::atomic::AtomicBool::new(false)),
                }))
        };
        let native = make()
            .with_native_input_only_context("Owned native input".into(), 1024)
            .unwrap();
        let original = native.active_model_configuration_summary().unwrap();
        native
            .refresh_client_model_configuration(Some("owned-native-bounded-model"))
            .unwrap();
        assert_eq!(native.settings.read().unwrap().max_tokens, Some(1024));
        assert_eq!(native.settings.read().unwrap().max_retries, 0);
        assert_eq!(
            native
                .active_model_configuration_summary()
                .unwrap()
                .revision,
            original.revision
        );
        let public = make();
        public
            .refresh_client_model_configuration(Some("owned-native-bounded-model"))
            .unwrap();
        assert_eq!(public.settings.read().unwrap().max_tokens, Some(4096));
        assert_eq!(public.settings.read().unwrap().max_retries, 3);
        live.write().unwrap().max_tokens = Some(512);
        native
            .refresh_client_model_configuration(Some("owned-native-bounded-model"))
            .unwrap();
        assert_eq!(native.settings.read().unwrap().max_tokens, Some(512));
        assert_eq!(live.read().unwrap().max_retries, 3);
    }
}
