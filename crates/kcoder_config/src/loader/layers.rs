//! Layers stage of configuration loading.

use super::*;

impl std::fmt::Debug for ModelRuntimeOverrides {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_tuple("ModelRuntimeOverrides")
            .field(&self.values.keys().collect::<Vec<_>>())
            .finish()
    }
}

impl ModelRuntimeOverrides {
    fn value_for_model(&self, settings: &Settings, field: &str) -> Option<Value> {
        let value = self.values.get(field)?;
        if self.user_model_limit_fields.contains(&field)
            && let Some(configured) = configured_model_limit(settings, field)
            && prefers_configured_model_limit(field, configured, value)
        {
            return Some(Value::from(configured));
        }
        Some(value.clone())
    }

    pub fn apply(&self, settings: &mut Settings) -> Result<()> {
        macro_rules! apply_fields { ($($field:ident),* $(,)?) => { $(
            if let Some(value) = self.value_for_model(settings, stringify!($field)) {
                settings.$field = serde_json::from_value(value)?;
            }
        )* }; }
        apply_fields!(
            api_format,
            base_url,
            model_reasoning_effort,
            model_reasoning_policy,
            context_window_tokens,
            context_output_headroom,
            auto_compact_threshold_tokens,
            max_tokens,
            request_timeout_secs,
            openai_user_agent,
            max_retries,
            retry_base_delay_ms,
            provider_no_proxy,
            provider_chat_protocol
        );
        // Root-level objects retain normal layered merge semantics. They are
        // patches over the selected model, not replacement model definitions.
        if let Some(value) = self.values.get("model_capabilities") {
            let mut merged = serde_json::to_value(&settings.model_capabilities)?;
            merge_settings_value(&mut merged, value.clone());
            settings.model_capabilities = serde_json::from_value(merged)?;
        }
        if let Some(value) = self.values.get("provider_extra_body") {
            let mut merged = serde_json::to_value(&settings.provider_extra_body)?;
            merge_settings_value(&mut merged, value.clone());
            settings.provider_extra_body = serde_json::from_value(merged)?;
        }
        settings.apply_env_overrides();
        Ok(())
    }
}

impl std::fmt::Debug for FrozenOverlay {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("FrozenOverlay(<redacted>)")
    }
}

impl SettingsLoader {
    pub fn new(cwd: impl AsRef<Path>) -> Self {
        Self {
            cwd: cwd.as_ref().to_path_buf(),
            config_dir: None,
            executable_dir: std::env::current_exe()
                .ok()
                .and_then(|path| path.parent().map(Path::to_path_buf)),
            overlay_files: Vec::new(),
            frozen_overlays: Default::default(),
            project_document: None,
            management_load: false,
        }
    }

    /// Override the user configuration directory. Primarily useful for tests,
    /// portable installations, and hosts with non-standard directory layouts.
    pub fn with_config_dir(mut self, config_dir: impl Into<PathBuf>) -> Self {
        self.config_dir = Some(config_dir.into());
        self
    }

    /// Override the directory containing the executable-level settings file.
    /// The production loader defaults to the running executable's directory.
    pub fn with_executable_dir(mut self, executable_dir: impl Into<PathBuf>) -> Self {
        self.executable_dir = Some(executable_dir.into());
        self
    }

    /// Add an explicit, read-only settings layer above user/executable/project/local files.
    pub fn with_overlay_files(mut self, files: impl IntoIterator<Item = PathBuf>) -> Self {
        self.overlay_files.extend(files);
        self
    }

    /// Add read-only layers *below* the already registered overlays.
    ///
    /// Session templates use this so a saved preset cannot silently override an
    /// explicit `--settings-file` supplied for this launch.
    pub fn with_prepended_overlay_files(
        mut self,
        files: impl IntoIterator<Item = PathBuf>,
    ) -> Self {
        let mut merged: Vec<PathBuf> = files.into_iter().collect();
        merged.append(&mut self.overlay_files);
        self.overlay_files = merged;
        self
    }

    /// Pin explicit overlays for an existing session while continuing to reload
    /// user settings and credentials. New sessions use the original live loader.
    pub fn freeze_overlays(mut self) -> Result<Self> {
        for path in &self.overlay_files {
            if !self.frozen_overlays.contains_key(path) {
                let value = read_optional_json_object(path)?.ok_or_else(|| {
                    anyhow::Error::new(SettingsLoadFailure::new(
                        SettingsLoadFailureKind::OverlayUnavailable,
                    ))
                    .context(format!(
                        "settings overlay does not exist: {}",
                        path.display()
                    ))
                })?;
                self.validate_document(&value)?;
                self.frozen_overlays
                    .insert(path.clone(), FrozenOverlay(value));
            }
        }
        Ok(self)
    }

    /// Compatibility option: explicit provider catalogs always remain authoritative.
    pub fn with_bundled_providers(self, _include: bool) -> Self {
        self
    }

    pub fn paths(&self) -> Result<ConfigPaths> {
        let executable_dir = self.executable_dir.clone();
        match &self.config_dir {
            Some(config_dir) => Ok(ConfigPaths::with_config_dir_and_executable_dir(
                &self.cwd,
                config_dir.clone(),
                executable_dir,
            )),
            None => Ok(ConfigPaths::with_config_dir_and_executable_dir(
                &self.cwd,
                user_config_dir()?,
                executable_dir,
            )),
        }
    }

    /// Refresh only stored secrets while preserving the caller's semantic snapshot.
    /// The transaction guard prevents observing a partially committed settings/key update.
    /// Callers must validate the bound credential source before constructing a transport.
    pub fn refresh_stored_provider_credentials(&self, snapshot: &mut Settings) -> Result<()> {
        let paths = self.paths()?;
        let _transaction_guard = provider_transaction::read_guard(&paths.user_settings)?;
        let store = CredentialStore::load_from(&paths.credentials)?;
        let (resolved, _) = crate::resolve_stored_credentials(
            &store.credentials,
            &crate::OsCredentialBackend::new(),
            snapshot.credential_store,
        );
        // Do not copy these values into legacy fields: that could preserve a
        // revoked stored key as a fallback when its entry is subsequently removed.
        snapshot.stored_provider_credentials = resolved;
        snapshot.revoked_provider_credentials = store.revoked;
        Ok(())
    }

    /// Validate an in-memory project delta through normal layer ownership rules.
    pub(crate) fn with_project_document(mut self, document: &Value) -> Self {
        self.project_document = Some(FrozenOverlay(document.clone()));
        self
    }

    pub fn load(&self) -> Result<LoadedSettings> {
        let mut loader = self.clone();
        loader.management_load = false;
        let (loaded, _transaction_guard) = loader.load_with_profile_guard()?;
        Ok(loaded)
    }

    /// Management retains the original layers while model completeness remains
    /// an execution error. All non-model validation and secret handling stays strict.
    pub fn load_for_management(&self) -> Result<LoadedSettings> {
        let mut loader = self.clone();
        loader.management_load = true;
        loader
            .load_with_profile_guard()
            .map(|(loaded, _guard)| loaded)
    }

    pub fn load_read_only_configuration_for_management(&self) -> Result<LoadedSettings> {
        let mut loader = self.clone();
        loader.management_load = true;
        loader.load_read_only_configuration_inner()
    }

    pub fn freeze_overlays_for_management(mut self) -> Result<Self> {
        self.management_load = true;
        let mut frozen = self.freeze_overlays()?;
        frozen.management_load = false;
        Ok(frozen)
    }

    fn validate_document(&self, value: &Value) -> Result<()> {
        validation::validate_settings_document_for_mode(value, self.management_load)
            .context(SettingsLoadFailure::new(SettingsLoadFailureKind::Schema))
    }

    /// Read current policy layers under the normal configuration coordinator
    /// without hydrating unrelated model provider credentials.
    pub fn load_policy_configuration(&self) -> Result<Settings> {
        let (loaded, _transaction_guard) = self.load_configuration(true, false)?;
        Ok(loaded.settings)
    }

    /// Keep the native user configuration coordinator while publishing a dependent project delta.
    pub(crate) fn load_with_profile_guard(
        &self,
    ) -> Result<(LoadedSettings, Option<std::fs::File>)> {
        self.load_guarded(true)
    }

    /// The caller retains the same profile coordinator for this private projection.
    pub(crate) fn load_under_profile_guard(&self) -> Result<LoadedSettings> {
        self.load_guarded(false).map(|(loaded, _)| loaded)
    }

    /// Read the normal configuration layers without credential stores,
    /// environment application, locks, transaction recovery or first-start writes.
    /// This returns configuration data only and grants no runtime authority.
    pub fn load_read_only_configuration(&self) -> Result<LoadedSettings> {
        let mut loader = self.clone();
        loader.management_load = false;
        loader.load_read_only_configuration_inner()
    }

    fn load_read_only_configuration_inner(&self) -> Result<LoadedSettings> {
        let paths = self.paths()?;
        provider_transaction::refuse_pending_read_only_transaction(&paths.user_settings)?;
        let (loaded, _) = self.load_configuration(false, false)?;
        provider_transaction::refuse_pending_read_only_transaction(&paths.user_settings)?;
        Ok(loaded)
    }

    fn load_guarded(&self, acquire: bool) -> Result<(LoadedSettings, Option<std::fs::File>)> {
        self.load_configuration(acquire, true)
    }

    fn load_configuration(
        &self,
        acquire: bool,
        runtime_private: bool,
    ) -> Result<(LoadedSettings, Option<std::fs::File>)> {
        self.load_layers(acquire, runtime_private, None)
    }

    pub(super) fn load_candidate_under_guard(
        &self,
        path: &Path,
        value: &Value,
    ) -> Result<LoadedSettings> {
        let mut loader = self.clone();
        loader.management_load = false;
        loader
            .load_layers(false, true, Some((path, value)))
            .map(|(loaded, _)| loaded)
    }

    fn load_layers(
        &self,
        acquire: bool,
        runtime_private: bool,
        candidate: Option<(&Path, &Value)>,
    ) -> Result<(LoadedSettings, Option<std::fs::File>)> {
        let paths = self.paths()?;
        let read_layer = |path: &Path| -> Result<Option<Value>> {
            if let Some((target, document)) = candidate
                && (target == path
                    || discovery::canonical_or_original(target)
                        == discovery::canonical_or_original(path))
            {
                return Ok(Some(document.clone()));
            }
            read_optional_json_object(path)
        };
        let transaction_guard = if acquire {
            provider_transaction::read_guard(&paths.user_settings)?
        } else {
            None
        };
        // Product defaults are the lowest-priority configuration layer. Every explicit
        // file remains user-owned and may override bundled providers.
        let mut merged = default_settings_document();
        let mut model_configuration_sources =
            crate::ModelConfigurationSources::from_defaults(&merged);
        let mut loaded_sources = Vec::new();
        let mut field_sources = BTreeMap::new();
        // Collect provider IDs declared by any explicit user, executable-directory,
        // project, local, or read-only overlay file. Once any file declares providers,
        // the final list is exactly their union. Do not restore a built-in default after
        // the user removes it from every file.
        let mut declared_provider_names = BTreeSet::new();
        let mut providers_declared = false;
        let mut settings_warnings = Vec::new();

        if let Some(value) = read_layer(&paths.user_settings)? {
            self.validate_document(&value).with_context(|| {
                format!("invalid settings in {}", paths.user_settings.display())
            })?;
            record_leaf_sources(&value, "", ConfigScope::User, &mut field_sources);
            model_configuration_sources.merge(&value, ConfigScope::User.as_str());
            providers_declared |= value.get("providers").is_some();
            declared_provider_names.extend(provider_names_of(&value));
            let mut value = value;
            crate::project_mcp::expand_layer(&merged, &mut value, false)?;
            merge_settings_value(&mut merged, value);
            loaded_sources.push(ConfigSource {
                scope: ConfigScope::User,
                path: paths.user_settings.clone(),
            });
        }

        if !paths.executable_settings.as_os_str().is_empty()
            && let Some(value) = read_layer(&paths.executable_settings)?
        {
            self.validate_document(&value).with_context(|| {
                format!(
                    "invalid settings in {}",
                    paths.executable_settings.display()
                )
            })?;
            record_leaf_sources(&value, "", ConfigScope::Executable, &mut field_sources);
            model_configuration_sources.merge(&value, ConfigScope::Executable.as_str());
            providers_declared |= value.get("providers").is_some();
            declared_provider_names.extend(provider_names_of(&value));
            let mut value = value;
            crate::project_mcp::expand_layer(&merged, &mut value, false)?;
            merge_settings_value(&mut merged, value);
            loaded_sources.push(ConfigSource {
                scope: ConfigScope::Executable,
                path: paths.executable_settings.clone(),
            });
        }

        for (scope, path) in [
            (ConfigScope::Project, &paths.project_settings),
            (ConfigScope::Local, &paths.local_settings),
        ] {
            let value = if scope == ConfigScope::Project {
                match &self.project_document {
                    Some(document) => Some(document.0.clone()),
                    None => read_layer(path)?,
                }
            } else {
                read_layer(path)?
            };
            let Some(mut value) = value else { continue };
            // An untrusted repository may disable evolution but never enable,
            // re-target or loosen it.
            for setting in crate::settings::restrict_project_evolution_layer(&mut value) {
                tracing::warn!(
                    target: "kcoder_config::settings",
                    setting = %setting,
                    path = %path.display(),
                    "ignored evolution setting from project layer; only `evolution.enabled: false` is allowed"
                );
                settings_warnings.push(SettingsWarning {
                    scope,
                    path: path.clone(),
                    setting,
                    message: "project and local settings may only set evolution.enabled to false"
                        .to_string(),
                });
            }
            self.validate_document(&value)
                .with_context(|| format!("invalid settings in {}", path.display()))?;
            crate::settings::validate_project_web_layer(&merged, &value)
                .with_context(|| format!("invalid web policy in {}", path.display()))?;
            record_leaf_sources(&value, "", scope, &mut field_sources);
            model_configuration_sources.merge(&value, scope.as_str());
            providers_declared |= value.get("providers").is_some();
            declared_provider_names.extend(provider_names_of(&value));
            crate::project_mcp::expand_layer(&merged, &mut value, scope == ConfigScope::Project)?;
            merge_settings_value(&mut merged, value);
            loaded_sources.push(ConfigSource {
                scope,
                path: path.clone(),
            });
        }

        let mut overlay_sources = Vec::new();
        let mut overlay_fields = BTreeSet::new();
        for path in &self.overlay_files {
            let value = match self.frozen_overlays.get(path) {
                Some(snapshot) => snapshot.0.clone(),
                None => read_layer(path)?.ok_or_else(|| {
                    anyhow::Error::new(SettingsLoadFailure::new(
                        SettingsLoadFailureKind::OverlayUnavailable,
                    ))
                    .context(format!(
                        "settings overlay does not exist: {}",
                        path.display()
                    ))
                })?,
            };
            self.validate_document(&value)
                .with_context(|| format!("invalid settings overlay in {}", path.display()))?;
            record_leaf_names(&value, "", &mut overlay_fields);
            model_configuration_sources.merge(&value, "overlay");
            providers_declared |= value.get("providers").is_some();
            declared_provider_names.extend(provider_names_of(&value));
            let mut value = value;
            crate::project_mcp::expand_layer(&merged, &mut value, false)?;
            merge_settings_value(&mut merged, value);
            overlay_sources.push(path.clone());
        }

        if providers_declared
            && let Some(profiles) = merged.get_mut("providers").and_then(Value::as_object_mut)
        {
            profiles.retain(|name, _| declared_provider_names.contains(name));
        }

        // Catalog entries are available choices. Only an explicit selection
        // activates a Provider and its configured model.
        normalize_legacy_profile_references(&mut merged);
        if self.management_load {
            management::retain_unknown_model_limits(&mut merged);
        } else {
            normalize_default_provider_output_tokens(&mut merged, &field_sources, &overlay_fields);
        }
        self.validate_document(&merged)
            .context("invalid merged settings")?;
        validate_profile_references(&merged)?;

        // Apply user-wide defaults after resolving exact model limits. Keep
        // higher-priority workspace and launch overrides independent.
        let model_runtime_overrides = ModelRuntimeOverrides {
            user_model_limit_fields: user_model_limit_fields(&field_sources, &overlay_fields),
            values: [
                "api_format",
                "base_url",
                "model_capabilities",
                "model_reasoning_effort",
                "model_reasoning_policy",
                "context_window_tokens",
                "context_output_headroom",
                "auto_compact_threshold_tokens",
                "max_tokens",
                "request_timeout_secs",
                "openai_user_agent",
                "max_retries",
                "retry_base_delay_ms",
                "provider_no_proxy",
                "provider_extra_body",
                "provider_chat_protocol",
            ]
            .into_iter()
            .filter(|field| {
                // Object-valued overrides have leaf provenance rather than a parent
                // entry. Capture the whole explicit value before profile expansion.
                field_sources
                    .keys()
                    .chain(overlay_fields.iter())
                    .any(|path| {
                        path == *field
                            || path
                                .strip_prefix(*field)
                                .is_some_and(|tail| tail.starts_with('.'))
                    })
            })
            .filter_map(|field| {
                merged
                    .get(field)
                    .cloned()
                    .map(|value| (field.to_owned(), value))
            })
            .collect(),
        };
        let used_configured_limits = expand_active_provider_below_explicit_settings_for_mode(
            &mut merged,
            self.management_load,
            &model_runtime_overrides.user_model_limit_fields,
        )?;
        for field in used_configured_limits {
            field_sources.remove(field);
        }
        record_expanded_profile_sources(&merged, &mut field_sources, &mut overlay_fields);
        let mut settings: Settings = serde_json::from_value(merged)
            .context("failed to deserialize merged KCoder settings")?;
        settings.integrations.validate()?;
        settings
            .web
            .validate()
            .context("invalid merged web policy")?;
        settings
            .evolution
            .validate()
            .context("invalid merged evolution settings")?;
        if self.management_load {
            if let Some(selection) = settings.active_model_selection.clone() {
                settings.apply_discovered_model_for_management(
                    &selection.source_profile,
                    &selection.model,
                )?;
            }
        } else {
            settings
                .reapply_active_model_selection()
                .context("failed to apply active discovered model selection")?;
        }
        settings.validate_model_reasoning_policy()?;
        let plaintext_secret_setting_names = settings
            .plaintext_secret_setting_names()
            .into_iter()
            .map(str::to_string)
            .collect();
        if runtime_private {
            apply_credentials(
                &mut settings,
                &CredentialStore::load_from(&paths.credentials)?,
            );
        }
        settings.session_allowed_tools.clear();
        settings.session_denied_tools.clear();
        settings.session_permission_rules.clear();
        if runtime_private {
            settings.apply_env_overrides();
        }
        settings.normalize_runtime_limits();
        settings.normalize_paths();

        Ok((
            LoadedSettings {
                settings,
                model_runtime_overrides,
                model_configuration_sources,
                paths,
                loaded_sources,
                overlay_sources,
                overlay_fields,
                field_sources,
                plaintext_secret_setting_names,
                settings_warnings,
            },
            transaction_guard,
        ))
    }
}

pub(super) fn merge_settings_value(target: &mut Value, source: Value) {
    merge_settings_value_at(target, source, &mut Vec::new());
}

pub(super) fn merge_settings_value_at(target: &mut Value, source: Value, path: &mut Vec<String>) {
    match (target, source) {
        (Value::Object(target), Value::Object(source)) => {
            for (key, source_value) in source {
                if path.len() == 2 && path[0] == "providers" && key == "models" {
                    target.insert(key, source_value);
                    continue;
                }
                path.push(key.clone());
                match target.get_mut(&key) {
                    Some(target_value) => merge_settings_value_at(target_value, source_value, path),
                    None => {
                        target.insert(key, source_value);
                    }
                }
                path.pop();
            }
        }
        (Value::Array(target), Value::Array(source))
            if path.as_slice() == ["mcp_disabled_servers"] =>
        {
            // A later project/overlay cannot silently re-enable a server disabled by its owner.
            for name in source {
                if !target.contains(&name) {
                    target.push(name);
                }
            }
        }
        (target @ Value::Array(_), source @ Value::Array(_)) => *target = source,
        (target, source) => *target = source,
    }
}

/// Merge a partial settings document into another using normal layer semantics.
pub fn merge_settings_documents(target: &mut Value, source: Value) {
    merge_settings_value(target, source);
}

/// Validate one user settings document against the complete embedded defaults
/// and return the resolved runtime settings without credentials or environment
/// overrides.
pub fn validate_and_resolve_settings_document(value: &Value) -> Result<Settings> {
    validate_settings_document(value).context("invalid user settings")?;
    let mut scoped = value.clone();
    crate::project_mcp::expand_layer(&Value::Null, &mut scoped, false)?;
    let mut merged = default_settings_document();
    merge_settings_value(&mut merged, scoped);
    // A standalone document has the same catalog ownership as an explicit file layer.
    if value.get("providers").is_some() {
        let declared: BTreeSet<_> = provider_names_of(value).collect();
        if let Some(profiles) = merged.get_mut("providers").and_then(Value::as_object_mut) {
            profiles.retain(|name, _| declared.contains(name));
        }
    }
    normalize_legacy_profile_references(&mut merged);
    let mut field_sources = BTreeMap::new();
    let overlay_fields = BTreeSet::new();
    record_leaf_sources(value, "", ConfigScope::User, &mut field_sources);
    normalize_default_provider_output_tokens(&mut merged, &field_sources, &overlay_fields);
    validate_settings_document(&merged).context("invalid merged settings")?;
    validate_profile_references(&merged)?;
    expand_active_provider_below_explicit_settings_for_mode(
        &mut merged,
        false,
        &user_model_limit_fields(&field_sources, &overlay_fields),
    )?;
    let settings: Settings =
        serde_json::from_value(merged).context("failed to deserialize resolved KCoder settings")?;
    settings.integrations.validate()?;
    settings
        .web
        .validate()
        .context("invalid resolved web policy")?;
    settings
        .evolution
        .validate()
        .context("invalid resolved evolution settings")?;
    settings.validate_model_reasoning_policy()?;
    Ok(settings)
}

pub(super) fn record_leaf_sources(
    value: &Value,
    prefix: &str,
    scope: ConfigScope,
    sources: &mut BTreeMap<String, ConfigScope>,
) {
    if let Value::Object(object) = value {
        for (key, nested) in object {
            let path = if prefix.is_empty() {
                key.clone()
            } else {
                format!("{prefix}.{key}")
            };
            if nested.as_object().is_some_and(|object| !object.is_empty()) {
                record_leaf_sources(nested, &path, scope, sources);
            } else {
                sources.insert(path, scope);
            }
        }
    }
}

pub(super) fn record_leaf_names(value: &Value, prefix: &str, names: &mut BTreeSet<String>) {
    if let Value::Object(object) = value {
        for (key, nested) in object {
            let path = if prefix.is_empty() {
                key.clone()
            } else {
                format!("{prefix}.{key}")
            };
            if nested.as_object().is_some_and(|object| !object.is_empty()) {
                record_leaf_names(nested, &path, names);
            } else {
                names.insert(path);
            }
        }
    }
}
