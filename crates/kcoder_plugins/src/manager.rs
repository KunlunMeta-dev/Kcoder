#[path = "manager_icons.rs"]
mod icons;
#[path = "manager_lifecycle.rs"]
mod lifecycle;
#[path = "manager_policy.rs"]
mod policy;
#[path = "manager_proxy.rs"]
mod proxy;
pub use policy::{
    PluginSkillPolicyConflict, PluginSkillPolicyUpdate, plugin_skill_policy_revision,
};
pub use proxy::PluginProxySettings;

use crate::{
    CompatibilityReport, InstallPolicy, InstalledPluginRecord, InstalledPluginSource,
    MarketplaceEntry, PluginId, PluginLoadDiagnostic, PluginRegistry, PluginSource, PluginStore,
    find_marketplace_manifest_path,
};
use anyhow::{Context, Result, bail};
use kcoder_config::{
    ConfigPaths, ConfigScope, FolderTrust, FolderTrustStore, PluginsSettings, SettingsLoader,
    update_scope,
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::time::Duration;

/// Sole public entry point for plugin installation state, discovery snapshots, and management operations.
#[derive(Debug)]
pub struct PluginManager {
    store: PluginStore,
    proxy_detection: std::sync::Mutex<Option<crate::ProxyDetection>>,
    pub(super) proxy_cache: std::sync::Mutex<crate::proxy_discovery::ProxyCache>,
    icon_cache: std::sync::Mutex<BTreeMap<String, String>>,
    config_paths: Option<ConfigPaths>,
    settings_cwd: PathBuf,
    effective_settings: Option<std::sync::RwLock<PluginsSettings>>,
    user_baseline: Option<std::sync::RwLock<UserPluginState>>,
}

#[derive(Debug, Default)]
struct UserPluginState {
    installed: BTreeMap<String, kcoder_config::PluginPolicySettings>,
    runtime_enabled: bool,
    marketplaces: BTreeMap<String, Value>,
    proxy: Option<String>,
    proxy_auto: bool,
    proxy_ports: Vec<u16>,
}

impl UserPluginState {
    fn read(paths: &ConfigPaths) -> Result<Self> {
        let document = kcoder_config::read_scope(paths, ConfigScope::User)?;
        let marketplaces = document
            .pointer("/plugins/marketplaces")
            .and_then(Value::as_object)
            .map(|values| {
                values
                    .iter()
                    .map(|(key, value)| (key.clone(), value.clone()))
                    .collect()
            })
            .unwrap_or_default();
        let proxy = document
            .pointer("/plugins/installation/proxy_url")
            .map(|value| serde_json::from_value::<Option<String>>(value.clone()))
            .transpose()?
            .flatten();
        let installed = document
            .pointer("/plugins/installed")
            .map(|value| serde_json::from_value(value.clone()))
            .transpose()?
            .unwrap_or_default();
        let runtime_enabled = document
            .pointer("/plugins/runtime/enabled")
            .map(|value| serde_json::from_value(value.clone()))
            .transpose()?
            .unwrap_or(true);
        let proxy_auto = document
            .pointer("/plugins/installation/auto_detect_proxy")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let proxy_ports = document
            .pointer("/plugins/installation/proxy_scan_ports")
            .map(|v| serde_json::from_value(v.clone()))
            .transpose()?
            .unwrap_or_default();
        Ok(Self {
            proxy_auto,
            proxy_ports,
            installed,
            runtime_enabled,
            marketplaces,
            proxy,
        })
    }
}

impl PluginManager {
    pub fn open_default() -> Result<Self> {
        let cwd = std::env::current_dir().context("failed to determine current directory")?;
        Self::open_default_for_cwd(&cwd)
    }

    pub fn open_default_for_cwd(cwd: &Path) -> Result<Self> {
        let loaded = SettingsLoader::new(cwd).load()?;
        Self::open_default_for_cwd_with_settings(cwd, loaded.paths, loaded.settings.plugins)
    }

    pub fn open_default_for_cwd_with_effective_settings(
        cwd: &Path,
        settings: PluginsSettings,
    ) -> Result<Self> {
        let paths = SettingsLoader::new(cwd).paths()?;
        Self::open_default_for_cwd_with_settings(cwd, paths, settings)
    }

    /// Inspect one explicit native profile without changing process environment or starting plugins.
    pub fn open_for_profile(
        cwd: &Path,
        config_dir: &Path,
        settings: PluginsSettings,
    ) -> Result<Self> {
        Self::open_default_for_cwd_with_settings(
            cwd,
            ConfigPaths::with_config_dir(cwd, config_dir.to_path_buf()),
            settings,
        )
    }

    fn open_default_for_cwd_with_settings(
        cwd: &Path,
        paths: ConfigPaths,
        settings: PluginsSettings,
    ) -> Result<Self> {
        let limits = &settings.installation;
        let store = PluginStore::open(&paths.config_dir.join("plugin_store"))?
            .with_limits(crate::InstallLimits {
                max_files: limits.max_files,
                max_total_bytes: limits.max_total_bytes,
                max_file_bytes: limits.max_file_bytes,
                ..crate::InstallLimits::default()
            })
            .with_operation_timeout(std::time::Duration::from_millis(limits.timeout_ms));
        let user_baseline = UserPluginState::read(&paths)?;
        Ok(Self {
            store,
            proxy_detection: Default::default(),
            proxy_cache: Default::default(),
            icon_cache: Default::default(),
            user_baseline: Some(std::sync::RwLock::new(user_baseline)),
            config_paths: Some(paths),
            settings_cwd: cwd.to_path_buf(),
            effective_settings: Some(std::sync::RwLock::new(settings)),
        })
    }

    pub fn open(store_root: &Path) -> Result<Self> {
        let config_dir = store_root
            .parent()
            .context("plugin store root has no configuration parent")?
            .to_path_buf();
        let settings_cwd =
            std::env::current_dir().context("failed to determine current directory")?;
        Ok(Self {
            store: PluginStore::open(store_root)?,
            proxy_detection: Default::default(),
            proxy_cache: Default::default(),
            icon_cache: Default::default(),
            config_paths: Some(ConfigPaths::with_config_dir(&settings_cwd, config_dir)),
            settings_cwd,
            effective_settings: None,
            user_baseline: None,
        })
    }

    pub fn from_store(store: PluginStore) -> Self {
        Self {
            store,
            proxy_detection: Default::default(),
            proxy_cache: Default::default(),
            icon_cache: Default::default(),
            config_paths: None,
            settings_cwd: PathBuf::new(),
            effective_settings: None,
            user_baseline: None,
        }
    }

    pub fn store(&self) -> &PluginStore {
        &self.store
    }

    pub fn icon(
        &self,
        cwd: &Path,
        project_trusted: bool,
        id: &PluginId,
        dark: bool,
    ) -> Result<Option<String>> {
        let settings = self.settings(cwd)?;
        if let Some(installed) =
            PluginRegistry::observe_managed(cwd, project_trusted, &self.store, &settings, id)?
            && let Some(icon) = crate::icon::read_icon(&installed.root, dark)?
        {
            let profile = self
                .store
                .root()
                .parent()
                .context("plugin store has no profile directory")?;
            let profile = kcoder_config::PrivateDirectory::open_existing(profile)?;
            let operation = installed
                .managed_operation_id
                .as_deref()
                .context("missing observed plugin version")?;
            let lease = installed
                .version_lease
                .as_ref()
                .context("missing observed plugin lease")?;
            if lease.verify_runtime_binding(&profile, &id.to_string(), operation)? {
                return self.materialize_icon(cwd, Some(icon));
            }
        }
        for market in self
            .marketplace_list_for(cwd, project_trusted, Some(id))?
            .marketplaces
        {
            for entry in market.plugins {
                if entry.plugin_id != *id {
                    continue;
                }
                if let PluginSource::Local { path } = &entry.source
                    && let Some(icon) = crate::icon::read_icon(path, dark)?
                {
                    return self.materialize_icon(cwd, Some(icon));
                }
                return self.materialize_icon(
                    cwd,
                    crate::icon::catalog_icon(entry.manifest_fallback.as_ref(), dark),
                );
            }
        }
        Ok(None)
    }

    pub fn list(&self, cwd: &Path, project_trusted: bool) -> Result<PluginListResult> {
        let settings = self.settings(cwd)?;
        let registry = PluginRegistry::observe(cwd, project_trusted, &self.store, &settings)?;
        let plugins = registry
            .plugins()
            .iter()
            .map(|plugin| {
                let record = registry.installed_record(&plugin.id);
                PluginListItem {
                    id: plugin.id.clone(),
                    name: plugin.name.clone(),
                    version: plugin.version.clone(),
                    description: plugin.description.clone(),
                    root: plugin.root.clone(),
                    enabled: plugin.enabled,
                    managed: plugin.managed,
                    source: record.map(|record| record.source.clone()),
                    operation_id: record.map(|record| record.operation_id.clone()),
                    file_count: record.map(|record| record.file_count),
                    total_bytes: record.map(|record| record.total_bytes),
                    compatibility: plugin.compatibility.clone(),
                    skill_roots: plugin
                        .manifest
                        .contributions
                        .skills
                        .iter()
                        .map(|resource| resource.absolute_path.clone())
                        .collect(),
                    prompt_skills: plugin
                        .prompt_entries
                        .iter()
                        .map(|entry| entry.summary(&plugin.id))
                        .collect(),
                    command_paths: plugin
                        .manifest
                        .contributions
                        .commands
                        .iter()
                        .map(|resource| resource.absolute_path.clone())
                        .collect(),
                    mcp_server_names: plugin
                        .mcp_configs
                        .iter()
                        .map(|server| server.name.clone())
                        .collect(),
                    hook_event_names: plugin
                        .hooks
                        .iter()
                        .map(|(event, _)| format!("{event:?}"))
                        .collect(),
                    hook_matcher_count: plugin.hooks.len(),
                    diagnostic_count: plugin.diagnostics.len(),
                }
            })
            .collect();
        Ok(PluginListResult {
            generation: registry.generation(),
            plugins,
            diagnostics: registry.diagnostics().to_vec(),
        })
    }

    pub fn effective_snapshot(
        &self,
        cwd: &Path,
        project_trusted: bool,
    ) -> Result<crate::EffectivePluginSnapshot> {
        let settings = self.settings(cwd)?;
        Ok(PluginRegistry::discover_with_store_and_settings(
            cwd,
            project_trusted,
            &self.store,
            &settings,
        )?
        .effective_snapshot())
    }

    pub fn read(
        &self,
        cwd: &Path,
        project_trusted: bool,
        plugin_id: &PluginId,
    ) -> Result<Option<PluginReadResult>> {
        let list = self.list(cwd, project_trusted)?;
        Ok(list
            .plugins
            .into_iter()
            .find(|plugin| plugin.id == plugin_id.to_string())
            .map(|plugin| PluginReadResult {
                generation: list.generation,
                diagnostics: list
                    .diagnostics
                    .into_iter()
                    .filter(|diagnostic| {
                        plugin.managed && diagnostic.root.starts_with(&plugin.root)
                    })
                    .collect(),
                plugin,
            }))
    }

    pub fn doctor(
        &self,
        cwd: &Path,
        project_trusted: bool,
        plugin_id: Option<&PluginId>,
    ) -> Result<PluginDoctorReport> {
        let list = self.list(cwd, project_trusted)?;
        let plugins = list
            .plugins
            .into_iter()
            .filter(|plugin| plugin_id.is_none_or(|id| plugin.id == id.to_string()))
            .collect::<Vec<_>>();
        if let Some(id) = plugin_id
            && plugins.is_empty()
        {
            bail!("plugin {id} was not found");
        }
        let diagnostics = if let Some(id) = plugin_id {
            if let Some(record) = self.store.read(id)? {
                let root = record.root(self.store.root());
                list.diagnostics
                    .into_iter()
                    .filter(|diagnostic| diagnostic.root.starts_with(&root))
                    .collect()
            } else {
                Vec::new()
            }
        } else {
            list.diagnostics
        };
        Ok(PluginDoctorReport {
            generation: list.generation,
            healthy: diagnostics.is_empty()
                && plugins.iter().all(|plugin| {
                    !matches!(
                        plugin.compatibility.level,
                        crate::CompatibilityLevel::Invalid
                            | crate::CompatibilityLevel::Incompatible
                    )
                }),
            plugins,
            diagnostics,
        })
    }

    pub fn install_local(&self, source: &Path) -> Result<InstalledPluginRecord> {
        self.install_local_with_cancellation(source, &crate::PluginCancellationToken::default())
    }

    pub fn install_local_with_cancellation(
        &self,
        source: &Path,
        cancellation: &crate::PluginCancellationToken,
    ) -> Result<InstalledPluginRecord> {
        if !self.settings(&self.settings_cwd)?.installation.allow_local {
            bail!("local plugin installation is disabled by settings");
        }
        self.store
            .install_local_with_cancellation(source, "local", cancellation)
    }

    pub fn marketplace_list(
        &self,
        cwd: &Path,
        project_trusted: bool,
    ) -> Result<MarketplaceListResult> {
        self.marketplace_list_for(cwd, project_trusted, None)
    }

    fn marketplace_list_for(
        &self,
        cwd: &Path,
        project_trusted: bool,
        selected: Option<&PluginId>,
    ) -> Result<MarketplaceListResult> {
        let configured = self.marketplace_values(cwd, project_trusted)?;
        let mut marketplaces = Vec::new();
        let mut diagnostics = Vec::new();
        let mut seen_paths = Vec::new();
        let canonical_cwd = dunce::canonicalize(cwd).unwrap_or_else(|_| cwd.to_path_buf());
        for (configured_id, value) in configured {
            if selected.is_some_and(|id| configured_id != id.marketplace_name()) {
                continue;
            }
            let parsed: ConfiguredMarketplaceSetting = match serde_json::from_value(value) {
                Ok(parsed) => parsed,
                Err(error) => {
                    diagnostics.push(MarketplaceDiagnostic {
                        marketplace_id: Some(configured_id),
                        path: None,
                        code: "invalid_marketplace_config".to_string(),
                        message: error.to_string(),
                    });
                    continue;
                }
            };
            if !parsed.enabled {
                continue;
            }
            let path = match parsed.source {
                ConfiguredMarketplaceSource::Local { path } => path,
                ConfiguredMarketplaceSource::Git { .. }
                | ConfiguredMarketplaceSource::Npm { .. } => {
                    diagnostics.push(MarketplaceDiagnostic {
                        marketplace_id: Some(configured_id),
                        path: None,
                        code: "marketplace_source_not_materialized".to_string(),
                        message: "Git/npm marketplace refresh is not available in the local phase"
                            .to_string(),
                    });
                    continue;
                }
            };
            match crate::marketplace::load_marketplace_manifest_for_store(&path, self.store.root())
            {
                Ok(marketplace)
                    if !self.marketplace_is_trusted(
                        &marketplace.root,
                        &canonical_cwd,
                        project_trusted,
                    ) =>
                {
                    diagnostics.push(MarketplaceDiagnostic {
                        marketplace_id: Some(configured_id),
                        path: Some(marketplace.path),
                        code: "project_marketplace_untrusted".to_string(),
                        message: "project marketplace is disabled until the folder is trusted"
                            .to_string(),
                    });
                }
                Ok(marketplace) if marketplace.name == configured_id => {
                    seen_paths.push(marketplace.path.clone());
                    let source_url = if crate::marketplace::is_managed_snapshot_root(
                        &marketplace.root,
                        self.store.root(),
                    )? {
                        (|| -> Result<Option<String>> {
                            let file =
                                kcoder_config::PrivateDirectory::open_existing(&marketplace.root)?
                                    .open_regular_file(std::ffi::OsStr::new(
                                        ".kcoder-marketplace-origin.json",
                                    ))?;
                            let mut bytes = Vec::new();
                            std::io::Read::read_to_end(
                                &mut std::io::Read::take(file, 8193),
                                &mut bytes,
                            )?;
                            if bytes.len() > 8192 {
                                bail!("marketplace origin metadata exceeds limit");
                            }
                            Ok(
                                match serde_json::from_slice::<InstalledPluginSource>(&bytes)? {
                                    InstalledPluginSource::Hosted { url, .. } => Some(url),
                                    InstalledPluginSource::Git { redacted_url, .. } => {
                                        Some(if redacted_url.starts_with("https://") {
                                            redacted_url
                                        } else {
                                            format!("file://{redacted_url}")
                                        })
                                    }
                                    _ => None,
                                },
                            )
                        })()
                        .unwrap_or_default()
                    } else {
                        None
                    };
                    let mut item = MarketplaceListItem::from_manifest(marketplace, true);
                    item.source_url = source_url;
                    marketplaces.push(item);
                }
                Ok(marketplace) => diagnostics.push(MarketplaceDiagnostic {
                    marketplace_id: Some(configured_id.clone()),
                    path: Some(marketplace.path),
                    code: "marketplace_name_mismatch".to_string(),
                    message: format!(
                        "configured marketplace {configured_id} declares name {}",
                        marketplace.name
                    ),
                }),
                Err(error) => diagnostics.push(MarketplaceDiagnostic {
                    marketplace_id: Some(configured_id),
                    path: Some(path),
                    code: "marketplace_load_failed".to_string(),
                    message: format!("{error:#}"),
                }),
            }
        }
        if project_trusted
            && let Some(path) = discover_project_marketplace(cwd)
            && !seen_paths.iter().any(|seen| seen == &path)
        {
            match crate::marketplace::load_marketplace_manifest_for_store(&path, self.store.root())
            {
                Ok(marketplace)
                    if selected.is_none_or(|id| marketplace.name == id.marketplace_name()) =>
                {
                    marketplaces.push(MarketplaceListItem::from_manifest(marketplace, false))
                }
                Ok(_) => {}
                Err(error) => diagnostics.push(MarketplaceDiagnostic {
                    marketplace_id: None,
                    path: Some(path),
                    code: "marketplace_load_failed".to_string(),
                    message: format!("{error:#}"),
                }),
            }
        }
        if selected.is_none_or(|id| id.marketplace_name() == crate::bundled::BUNDLED_MARKETPLACE_ID)
            && !marketplaces
                .iter()
                .any(|marketplace| marketplace.id == crate::bundled::BUNDLED_MARKETPLACE_ID)
        {
            marketplaces.push(MarketplaceListItem::from_manifest(
                crate::bundled::marketplace(),
                false,
            ));
        }
        for marketplace in &mut marketplaces {
            if let Some(id) = selected {
                marketplace.plugins.retain(|entry| entry.plugin_id == *id);
            }
            for entry in &mut marketplace.plugins {
                crate::marketplace_availability::apply_verified(self.store.root(), entry)?;
                let credential_scope = Self::marketplace_credential_scope(entry)?;
                let manifest = entry
                    .manifest_fallback
                    .get_or_insert_with(|| serde_json::json!({}));
                if !manifest.is_object() {
                    *manifest = serde_json::json!({});
                }
                let availability = manifest
                    .as_object_mut()
                    .unwrap()
                    .entry("installationAvailability")
                    .or_insert_with(|| serde_json::json!({}));
                if !availability.is_object() {
                    *availability = serde_json::json!({});
                }
                availability["credentialScope"] = serde_json::json!(credential_scope);
            }
        }
        for marketplace in &marketplaces {
            diagnostics.extend(marketplace.diagnostics.iter().map(|message| {
                MarketplaceDiagnostic {
                    marketplace_id: Some(marketplace.id.clone()),
                    path: Some(marketplace.path.clone()),
                    code: "marketplace_entry_unavailable".into(),
                    message: message.clone(),
                }
            }));
        }
        marketplaces.sort_by(|left, right| left.id.cmp(&right.id));
        Ok(MarketplaceListResult {
            generation: self.store.generation()?,
            marketplaces,
            diagnostics,
        })
    }

    /// Persist only a validated, credential-free proxy in this account's user settings.
    pub fn set_download_proxy(&self, value: &str) -> Result<()> {
        let value = value.trim();
        crate::validate_plugin_proxy(value)?;
        let paths = self
            .config_paths
            .as_ref()
            .context("plugin manager has no writable settings path")?;
        update_scope(paths, ConfigScope::User, |document| {
            let root = document
                .as_object_mut()
                .context("settings root must be an object")?;
            let installation = object_entry(object_entry(root, "plugins")?, "installation")?;
            if value.is_empty() {
                installation.remove("proxy_url");
            } else {
                installation.insert("proxy_url".into(), Value::String(value.into()));
            }
            Ok(())
        })?;
        self.update_cached_settings(|settings| {
            settings.installation.proxy_url = (!value.is_empty()).then(|| value.to_string());
        });
        Ok(())
    }

    pub fn marketplace_replace_source(
        &self,
        source: &str,
        id: &str,
        cwd: &Path,
        trusted: bool,
        cancellation: &crate::PluginCancellationToken,
    ) -> Result<String> {
        let settings = self.settings(cwd)?;
        let existing = settings
            .marketplaces
            .get(id)
            .context("marketplace is not configured")?;
        let setting: ConfiguredMarketplaceSetting = serde_json::from_value(existing.clone())?;
        let ConfiguredMarketplaceSource::Local { path } = setting.source else {
            bail!("marketplace source is not materialized");
        };
        if source.starts_with("https://") || source.starts_with("file://") {
            self.import_git_marketplace(source, Some(id), cwd, trusted, cancellation, Some(&path))
        } else {
            self.register_marketplace(id, Path::new(source), cwd, trusted, Some(&path))?;
            Ok(id.to_string())
        }
    }

    pub fn marketplace_add(&self, marketplace_id: &str, path: &Path) -> Result<()> {
        self.marketplace_add_with_trust(marketplace_id, path, &self.settings_cwd, true)
    }

    /// Import a validated immutable Git snapshot. Refresh publishes a new snapshot
    /// atomically and retains the previous one if download or validation fails.
    pub fn marketplace_add_git_with_cancellation(
        &self,
        source: &str,
        marketplace_id: Option<&str>,
        cwd: &Path,
        project_trusted: bool,
        cancellation: &crate::PluginCancellationToken,
    ) -> Result<String> {
        self.import_git_marketplace(
            source,
            marketplace_id,
            cwd,
            project_trusted,
            cancellation,
            None,
        )
    }

    fn import_git_marketplace(
        &self,
        source: &str,
        marketplace_id: Option<&str>,
        cwd: &Path,
        project_trusted: bool,
        cancellation: &crate::PluginCancellationToken,
        expected_path: Option<&Path>,
    ) -> Result<String> {
        let installation = self.settings(cwd)?.installation;
        let hosted = crate::hosted::is_catalog(source);
        if hosted && !installation.allow_http {
            bail!("HTTP marketplace imports are disabled by settings");
        }
        if !hosted && !installation.allow_git {
            bail!("Git marketplace imports are disabled by settings");
        }
        if !hosted && installation.require_git_sha {
            bail!(
                "Git marketplace imports require a pinned local checkout when require_git_sha is enabled"
            );
        }
        let deadline = std::time::Instant::now() + Duration::from_millis(installation.timeout_ms);
        let proxy = if source.starts_with("https://") {
            self.effective_download_proxy(&installation, source, deadline, cancellation)?
        } else {
            installation.proxy_url.clone()
        };
        let materialized = if hosted {
            crate::hosted::catalog(
                source,
                crate::InstallLimits {
                    max_files: installation.max_files,
                    max_total_bytes: installation.max_total_bytes,
                    max_file_bytes: installation.max_file_bytes,
                    ..Default::default()
                },
                proxy.as_deref(),
                deadline,
                cancellation,
            )?
        } else {
            crate::materialize::materialize_git(crate::materialize::GitMaterializeRequest {
                limits: crate::InstallLimits {
                    max_files: installation.max_files,
                    max_total_bytes: installation.max_total_bytes,
                    max_file_bytes: installation.max_file_bytes,
                    ..Default::default()
                },
                proxy_url: proxy.as_deref(),
                url: source,
                path: None,
                ref_name: None,
                sha: None,
                deadline,
                cancellation,
            })?
        };
        let manifest = crate::marketplace::load_marketplace_manifest_confined(&materialized.root)?;
        let id = marketplace_id.unwrap_or(&manifest.name).to_string();
        if id != manifest.name {
            bail!("marketplace id does not match the Git manifest name");
        }
        if let Some(expected) = expected_path {
            // Origin equality is only an optimization. A local source or damaged old
            // metadata must not prevent explicit replacement with a validated source.
            let previous_origin = (|| -> Result<InstalledPluginSource> {
                let previous = crate::marketplace::load_marketplace_manifest_for_store(
                    expected,
                    self.store.root(),
                )?;
                let file = kcoder_config::PrivateDirectory::open_existing(&previous.root)?
                    .open_regular_file(std::ffi::OsStr::new(".kcoder-marketplace-origin.json"))?;
                let mut bytes = Vec::new();
                std::io::Read::read_to_end(&mut std::io::Read::take(file, 8193), &mut bytes)?;
                if bytes.len() > 8192 {
                    bail!("marketplace origin metadata exceeds limit");
                }
                Ok(serde_json::from_slice(&bytes)?)
            })();
            if previous_origin.is_ok_and(|origin| origin == materialized.evidence) {
                return Ok(id);
            }
        }
        let limits = crate::InstallLimits {
            max_files: installation.max_files,
            max_total_bytes: installation.max_total_bytes,
            max_file_bytes: installation.max_file_bytes,
            ..Default::default()
        };
        self.store.with_marketplace_snapshot(
            &materialized.root,
            limits,
            deadline,
            cancellation,
            |snapshot| {
                let manifest = crate::marketplace::load_marketplace_manifest_confined(snapshot)?;
                kcoder_config::PrivateDirectory::open_existing(snapshot)?.atomic_replace(
                    std::ffi::OsStr::new(".kcoder-marketplace-origin.json"),
                    &serde_json::to_vec(&materialized.evidence)?,
                )?;
                self.register_marketplace(
                    &id,
                    &manifest.path,
                    cwd,
                    project_trusted,
                    expected_path,
                )?;
                Ok(id.clone())
            },
        )
    }

    /// Load the same target profile used for plugin installation decisions.
    pub fn folder_trust_store(&self) -> Result<FolderTrustStore> {
        let paths = self
            .config_paths
            .as_ref()
            .context("plugin configuration is unavailable")?;
        Ok(FolderTrustStore::load(&paths.config_dir))
    }

    /// Record explicit UI consent for exactly the selected local marketplace root.
    pub fn trust_marketplace_source_directory(&self, source: &Path) -> Result<()> {
        if !source.is_absolute() || !source.is_dir() {
            bail!("select an absolute local marketplace root directory to trust");
        }
        let selected = dunce::canonicalize(source)?;
        let marketplace =
            crate::marketplace::load_marketplace_manifest_for_store(&selected, self.store.root())?;
        if selected != marketplace.root {
            bail!("select the marketplace root directory to trust, not a manifest subdirectory");
        }
        let paths = self
            .config_paths
            .as_ref()
            .context("plugin configuration is unavailable")?;
        FolderTrustStore::load(&paths.config_dir).trust(&selected)
    }

    pub fn marketplace_add_with_trust(
        &self,
        marketplace_id: &str,
        path: &Path,
        cwd: &Path,
        project_trusted: bool,
    ) -> Result<()> {
        self.register_marketplace(marketplace_id, path, cwd, project_trusted, None)
    }

    fn register_marketplace(
        &self,
        marketplace_id: &str,
        path: &Path,
        cwd: &Path,
        project_trusted: bool,
        expected_path: Option<&Path>,
    ) -> Result<()> {
        PluginId::new("validation", marketplace_id).context("marketplace id is invalid")?;
        let marketplace =
            crate::marketplace::load_marketplace_manifest_for_store(path, self.store.root())?;
        let canonical_cwd = dunce::canonicalize(cwd).unwrap_or_else(|_| cwd.to_path_buf());
        if !self.marketplace_is_trusted(&marketplace.root, &canonical_cwd, project_trusted) {
            bail!(
                "project marketplace {} requires folder trust",
                marketplace.path.display()
            );
        }
        if marketplace.name != marketplace_id {
            bail!(
                "marketplace id {marketplace_id} does not match manifest name {}",
                marketplace.name
            );
        }
        let marketplace_path = marketplace.path;
        let configured_value = serde_json::to_value(ConfiguredMarketplaceSetting {
            enabled: true,
            source: ConfiguredMarketplaceSource::Local {
                path: marketplace_path,
            },
        })?;
        let paths = self
            .config_paths
            .as_ref()
            .context("plugin manager has no writable user settings path")?;
        update_scope(paths, ConfigScope::User, |document| {
            let root = document
                .as_object_mut()
                .context("settings root must be an object")?;
            let plugins = object_entry(root, "plugins")?;
            let marketplaces = object_entry(plugins, "marketplaces")?;
            if let Some(expected_path) = expected_path {
                let previous = marketplaces
                    .get(marketplace_id)
                    .context("marketplace was removed during refresh")?;
                let parsed: ConfiguredMarketplaceSetting =
                    serde_json::from_value(previous.clone())?;
                if !parsed.enabled
                    || !matches!(parsed.source, ConfiguredMarketplaceSource::Local { path } if path == expected_path)
                {
                    bail!(
                        "marketplace source changed during refresh; retry with the latest configuration"
                    );
                }
            } else if marketplaces.contains_key(marketplace_id) {
                bail!("marketplace {marketplace_id} is already configured");
            }
            marketplaces.insert(marketplace_id.to_string(), configured_value.clone());
            Ok(())
        })?;
        self.update_cached_settings(|settings| {
            settings
                .marketplaces
                .insert(marketplace_id.to_string(), configured_value);
        });
        Ok(())
    }

    pub fn marketplace_remove(&self, marketplace_id: &str) -> Result<bool> {
        PluginId::new("validation", marketplace_id).context("marketplace id is invalid")?;
        let paths = self
            .config_paths
            .as_ref()
            .context("plugin manager has no writable user settings path")?;
        let mut removed = false;
        update_scope(paths, ConfigScope::User, |document| {
            if let Some(marketplaces) = document
                .get_mut("plugins")
                .and_then(|plugins| plugins.get_mut("marketplaces"))
                .and_then(Value::as_object_mut)
            {
                removed = marketplaces.remove(marketplace_id).is_some();
            }
            Ok(())
        })?;
        if removed {
            self.update_cached_settings(|settings| {
                settings.marketplaces.remove(marketplace_id);
            });
        }
        Ok(removed)
    }

    pub fn marketplace_refresh(
        &self,
        cwd: &Path,
        project_trusted: bool,
        marketplace_id: Option<&str>,
    ) -> Result<MarketplaceListResult> {
        self.marketplace_refresh_with_cancellation(
            cwd,
            project_trusted,
            marketplace_id,
            &crate::PluginCancellationToken::default(),
        )
    }

    pub fn marketplace_refresh_with_cancellation(
        &self,
        cwd: &Path,
        project_trusted: bool,
        marketplace_id: Option<&str>,
        cancellation: &crate::PluginCancellationToken,
    ) -> Result<MarketplaceListResult> {
        let previous = self.marketplace_list(cwd, project_trusted)?;
        let mut failures = Vec::new();
        for market in previous
            .marketplaces
            .iter()
            .filter(|market| marketplace_id.is_none_or(|id| id == market.id))
        {
            cancellation.check()?;
            if !market.configured {
                continue;
            }
            let manifest = crate::marketplace::load_marketplace_manifest_for_store(
                &market.path,
                self.store.root(),
            )?;
            // Only managed immutable snapshots can trigger network refresh. User directories
            // cannot inject origin metadata into this path.
            if !crate::marketplace::is_managed_snapshot_root(&manifest.root, self.store.root())? {
                continue;
            }
            let origin_file = kcoder_config::PrivateDirectory::open_existing(&manifest.root)?
                .open_regular_file(std::ffi::OsStr::new(".kcoder-marketplace-origin.json"));
            let Ok(file) = origin_file else {
                continue;
            };
            let mut bytes = Vec::new();
            std::io::Read::read_to_end(&mut std::io::Read::take(file, 8193), &mut bytes)?;
            if bytes.len() > 8192 {
                bail!("marketplace origin metadata exceeds limit");
            }
            let origin: InstalledPluginSource = serde_json::from_slice(&bytes)?;
            if let InstalledPluginSource::Git { redacted_url, .. }
            | InstalledPluginSource::Hosted {
                url: redacted_url, ..
            } = origin
                && let Err(error) = self.import_git_marketplace(
                    &redacted_url,
                    Some(&market.id),
                    cwd,
                    project_trusted,
                    cancellation,
                    Some(&market.path),
                )
            {
                cancellation.check()?;
                failures.push(MarketplaceDiagnostic {
                    marketplace_id: Some(market.id.clone()),
                    path: Some(market.path.clone()),
                    code: "marketplace_refresh_failed".into(),
                    message: format!("Previous marketplace snapshot retained: {error:#}"),
                });
            }
        }
        let mut result = self.marketplace_list(cwd, project_trusted)?;
        result.diagnostics.extend(failures);
        if let Some(id) = marketplace_id {
            result
                .marketplaces
                .retain(|marketplace| marketplace.id == id);
            result
                .diagnostics
                .retain(|diagnostic| diagnostic.marketplace_id.as_deref() == Some(id));
            if result.marketplaces.is_empty() && result.diagnostics.is_empty() {
                bail!("marketplace {id} is not configured");
            }
        }
        Ok(result)
    }

    pub fn install_from_marketplace(
        &self,
        cwd: &Path,
        project_trusted: bool,
        marketplace_id: &str,
        plugin_name: &str,
    ) -> Result<InstalledPluginRecord> {
        self.install_from_marketplace_with_cancellation(
            cwd,
            project_trusted,
            marketplace_id,
            plugin_name,
            &crate::PluginCancellationToken::default(),
        )
    }

    pub fn install_from_marketplace_with_cancellation(
        &self,
        cwd: &Path,
        project_trusted: bool,
        marketplace_id: &str,
        plugin_name: &str,
        cancellation: &crate::PluginCancellationToken,
    ) -> Result<InstalledPluginRecord> {
        self.prepare_marketplace_plugin(
            cwd,
            project_trusted,
            marketplace_id,
            plugin_name,
            cancellation,
            &self.store,
            false,
            None,
        )
    }

    #[expect(
        clippy::too_many_arguments,
        reason = "Preparation binds source identity, target, trust and cancellation separately"
    )]
    fn prepare_marketplace_plugin(
        &self,
        cwd: &Path,
        project_trusted: bool,
        marketplace_id: &str,
        plugin_name: &str,
        cancellation: &crate::PluginCancellationToken,
        destination: &PluginStore,
        revalidate: bool,
        expected_entry: Option<MarketplaceEntry>,
    ) -> Result<InstalledPluginRecord> {
        cancellation.check()?;
        let installation = self.settings(cwd)?.installation;
        let deadline = std::time::Instant::now() + Duration::from_millis(installation.timeout_ms);
        let list = self.marketplace_list(cwd, project_trusted)?;
        let marketplace = list
            .marketplaces
            .into_iter()
            .find(|marketplace| marketplace.id == marketplace_id)
            .with_context(|| format!("marketplace {marketplace_id} is not available"))?;
        let entry = expected_entry
            .or_else(|| {
                marketplace
                    .plugins
                    .into_iter()
                    .find(|entry| entry.plugin_id.plugin_name() == plugin_name)
            })
            .with_context(|| {
                format!("plugin {plugin_name} was not found in marketplace {marketplace_id}")
            })?;
        match entry.install_policy {
            InstallPolicy::NotAvailable
                if !(revalidate && crate::marketplace_availability::retryable(&entry)) =>
            {
                bail!(
                    "plugin {} is not available for installation: {}",
                    entry.plugin_id,
                    crate::marketplace_availability::reason(&entry).unwrap_or("marketplace policy")
                )
            }
            InstallPolicy::InstalledByDefault
                if !matches!(&entry.source, PluginSource::Bundled { .. }) =>
            {
                bail!(
                    "third-party marketplace {} may not use installed_by_default",
                    marketplace_id
                )
            }
            InstallPolicy::InstalledByDefault => {}
            InstallPolicy::NotAvailable | InstallPolicy::Available => {}
        }
        let fallback = entry.manifest_fallback.as_ref();
        match entry.source {
            PluginSource::Trae { id, version } => {
                if !installation.allow_http {
                    bail!("HTTP plugin installation is disabled by settings");
                }
                let proxy = self.effective_download_proxy(
                    &installation,
                    crate::hosted::trae::CATALOG_URL,
                    deadline,
                    cancellation,
                )?;
                let materialized = crate::hosted::trae::install(
                    &id,
                    &version,
                    plugin_name,
                    crate::InstallLimits {
                        max_files: installation.max_files,
                        max_file_bytes: installation.max_file_bytes,
                        max_total_bytes: installation.max_total_bytes,
                        ..Default::default()
                    },
                    proxy.as_deref(),
                    deadline,
                    cancellation,
                )?;
                destination.install_marketplace_source(
                    &materialized.root,
                    entry.plugin_id,
                    materialized.evidence,
                    cancellation,
                    deadline,
                    fallback,
                )
            }
            PluginSource::Qoder { id } => {
                if !installation.allow_http {
                    bail!("HTTP plugin installation is disabled by settings");
                }
                let proxy = self.effective_download_proxy(
                    &installation,
                    crate::hosted::QODER_URL,
                    deadline,
                    cancellation,
                )?;
                let materialized = crate::hosted::install(
                    &id,
                    plugin_name,
                    crate::InstallLimits {
                        max_files: installation.max_files,
                        max_file_bytes: installation.max_file_bytes,
                        max_total_bytes: installation.max_total_bytes,
                        ..Default::default()
                    },
                    proxy.as_deref(),
                    deadline,
                    cancellation,
                )?;
                destination.install_marketplace_source(
                    &materialized.root,
                    entry.plugin_id,
                    materialized.evidence,
                    cancellation,
                    deadline,
                    fallback,
                )
            }
            PluginSource::Local { path } => {
                if !installation.allow_local {
                    bail!("local plugin installation is disabled by settings");
                }
                destination.install_marketplace_source(
                    &path,
                    entry.plugin_id.clone(),
                    InstalledPluginSource::Marketplace {
                        marketplace: marketplace_id.to_string(),
                        entry: plugin_name.to_string(),
                    },
                    cancellation,
                    deadline,
                    fallback,
                )
            }
            PluginSource::Git {
                url,
                path,
                ref_name,
                sha,
            } => {
                if !installation.allow_git {
                    bail!("Git plugin installation is disabled by settings");
                }
                if installation.require_git_sha && sha.is_none() {
                    bail!("Git plugin installation requires an exact SHA");
                }
                let proxy = if url.starts_with("https://") {
                    self.effective_download_proxy(&installation, &url, deadline, cancellation)?
                } else {
                    installation.proxy_url.clone()
                };
                let materialized = crate::materialize::materialize_git(
                    crate::materialize::GitMaterializeRequest {
                        limits: crate::InstallLimits {
                            max_files: installation.max_files,
                            max_total_bytes: installation.max_total_bytes,
                            max_file_bytes: installation.max_file_bytes,
                            ..Default::default()
                        },
                        proxy_url: proxy.as_deref(),
                        url: &url,
                        path: path.as_deref(),
                        ref_name: ref_name.as_deref(),
                        sha: sha.as_deref(),
                        deadline,
                        cancellation,
                    },
                )?;
                destination.install_marketplace_source(
                    &materialized.root,
                    entry.plugin_id,
                    materialized.evidence,
                    cancellation,
                    deadline,
                    fallback,
                )
            }
            PluginSource::Npm {
                package,
                version,
                registry,
                integrity,
            } => {
                if !installation.allow_npm {
                    bail!("npm plugin installation is disabled by settings");
                }
                let proxy = self.effective_download_proxy(
                    &installation,
                    registry
                        .as_deref()
                        .filter(|s| s.starts_with("https://"))
                        .unwrap_or("https://registry.npmjs.org/"),
                    deadline,
                    cancellation,
                )?;
                let materialized = crate::materialize::materialize_npm(
                    crate::materialize::NpmMaterializeRequest {
                        proxy_url: proxy.as_deref(),
                        package: &package,
                        version: version.as_deref(),
                        registry: registry.as_deref(),
                        expected_integrity: integrity.as_deref(),
                        require_integrity: installation.require_npm_integrity,
                        limits: crate::InstallLimits {
                            max_files: installation.max_files,
                            max_total_bytes: installation.max_total_bytes,
                            max_file_bytes: installation.max_file_bytes,
                            ..crate::InstallLimits::default()
                        },
                        deadline,
                        cancellation,
                    },
                )?;
                destination.install_marketplace_source(
                    &materialized.root,
                    entry.plugin_id,
                    materialized.evidence,
                    cancellation,
                    deadline,
                    fallback,
                )
            }
            PluginSource::Bundled { bundle, digest } => {
                let materialized = crate::bundled::materialize(&bundle, &digest)?;
                destination.install_marketplace_source(
                    &materialized.root,
                    entry.plugin_id,
                    materialized.evidence,
                    cancellation,
                    deadline,
                    fallback,
                )
            }
        }
    }

    pub fn uninstall(&self, plugin_id: &PluginId, purge_data: bool) -> Result<bool> {
        self.uninstall_with_cancellation(
            plugin_id,
            purge_data,
            &crate::PluginCancellationToken::default(),
        )
    }

    pub fn uninstall_with_cancellation(
        &self,
        plugin_id: &PluginId,
        purge_data: bool,
        cancellation: &crate::PluginCancellationToken,
    ) -> Result<bool> {
        let removed =
            self.store
                .uninstall_with_cancellation(plugin_id, purge_data, cancellation)?;
        if removed && let Some(paths) = &self.config_paths {
            update_scope(paths, ConfigScope::User, |document| {
                if plugin_id.to_string() == crate::COMPUTER_USE_PLUGIN_ID {
                    let root = document
                        .as_object_mut()
                        .context("settings root must be an object")?;
                    let plugins = object_entry(root, "plugins")?;
                    let installed = object_entry(plugins, "installed")?;
                    let policy = object_entry(installed, &plugin_id.to_string())?;
                    policy.insert("enabled".into(), Value::Bool(false));
                    return Ok(());
                }
                if let Some(installed) = document
                    .get_mut("plugins")
                    .and_then(|plugins| plugins.get_mut("installed"))
                    .and_then(Value::as_object_mut)
                {
                    if plugin_id.to_string() == crate::COMPUTER_USE_PLUGIN_ID {
                        installed
                            .insert(plugin_id.to_string(), serde_json::json!({"enabled":false}));
                    } else {
                        installed.remove(&plugin_id.to_string());
                    }
                }
                Ok(())
            })?;
            self.update_cached_settings(|settings| {
                if plugin_id.to_string() == crate::COMPUTER_USE_PLUGIN_ID {
                    settings
                        .installed
                        .entry(plugin_id.to_string())
                        .or_default()
                        .enabled = Some(false);
                } else {
                    settings.installed.remove(&plugin_id.to_string());
                }
            });
        }
        Ok(removed)
    }

    pub fn set_enabled(&self, plugin_id: &PluginId, enabled: bool) -> Result<bool> {
        let record = self
            .store
            .read(plugin_id)?
            .with_context(|| format!("plugin {plugin_id} is not installed"))?;
        let explicit = self
            .settings(&self.settings_cwd)?
            .installed
            .get(&plugin_id.to_string())
            .and_then(|policy| policy.enabled);
        let current = explicit.unwrap_or(record.enabled_by_default);
        let record_desktop_choice =
            plugin_id.to_string() == crate::COMPUTER_USE_PLUGIN_ID && enabled && explicit.is_none();
        if current == enabled && !record_desktop_choice {
            return Ok(false);
        }
        let paths = self
            .config_paths
            .as_ref()
            .context("plugin manager has no writable user settings path")?;
        update_scope(paths, ConfigScope::User, |document| {
            let root = document
                .as_object_mut()
                .context("settings root must be an object")?;
            let plugins = object_entry(root, "plugins")?;
            let installed = object_entry(plugins, "installed")?;
            let policy = object_entry(installed, &plugin_id.to_string())?;
            policy.insert("enabled".to_string(), Value::Bool(enabled));
            Ok(())
        })?;
        self.update_cached_settings(|settings| {
            settings
                .installed
                .entry(plugin_id.to_string())
                .or_default()
                .enabled = Some(enabled);
        });
        self.store.bump_generation()?;
        Ok(true)
    }

    /// Refresh current user policy before checking native desktop availability.
    pub fn computer_use_enabled(&self, cwd: &Path) -> Result<bool> {
        Ok(self.computer_use_policy_generation(cwd)?.is_some())
    }

    /// Report the generation of the same authoritative read that allowed desktop use.
    pub fn computer_use_policy_generation(&self, cwd: &Path) -> Result<Option<u64>> {
        crate::computer_use::computer_use_policy_generation_in_store(
            &self.settings(cwd)?,
            &self.store,
        )
    }

    fn settings(&self, cwd: &Path) -> Result<PluginsSettings> {
        if let Some(settings) = &self.effective_settings {
            let mut settings = settings
                .write()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if let (Some(paths), Some(baseline)) = (&self.config_paths, &self.user_baseline) {
                let current = UserPluginState::read(paths)?;
                let mut baseline = baseline
                    .write()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                // Apply only user-file changes to fields not shadowed by the effective
                // project/explicit overlay. Separate app-servers then observe the same
                // persisted network and marketplace changes without reintroducing
                // client-local state as the authority.
                if current.proxy != baseline.proxy
                    && settings.installation.proxy_url == baseline.proxy
                {
                    settings.installation.proxy_url = current.proxy.clone();
                }
                if current.proxy_auto != baseline.proxy_auto
                    && settings.installation.auto_detect_proxy == baseline.proxy_auto
                {
                    settings.installation.auto_detect_proxy = current.proxy_auto;
                }
                if current.proxy_ports != baseline.proxy_ports
                    && settings.installation.proxy_scan_ports == baseline.proxy_ports
                {
                    settings.installation.proxy_scan_ports = current.proxy_ports.clone();
                }
                for key in baseline
                    .marketplaces
                    .keys()
                    .chain(current.marketplaces.keys())
                {
                    let before = baseline.marketplaces.get(key);
                    let after = current.marketplaces.get(key);
                    if before != after && settings.marketplaces.get(key) == before {
                        if let Some(value) = after {
                            settings.marketplaces.insert(key.clone(), value.clone());
                        } else {
                            settings.marketplaces.remove(key);
                        }
                    }
                }
                if current.runtime_enabled != baseline.runtime_enabled
                    && settings.runtime.enabled == baseline.runtime_enabled
                {
                    settings.runtime.enabled = current.runtime_enabled;
                }
                for key in baseline.installed.keys().chain(current.installed.keys()) {
                    let before = baseline.installed.get(key);
                    let after = current.installed.get(key);
                    if before != after && settings.installed.get(key) == before {
                        if let Some(value) = after {
                            settings.installed.insert(key.clone(), value.clone());
                        } else {
                            settings.installed.remove(key);
                        }
                    }
                }
                *baseline = current;
            }
            return Ok(settings.clone());
        }
        let Some(paths) = &self.config_paths else {
            return Ok(PluginsSettings::default());
        };
        Ok(SettingsLoader::new(cwd)
            .with_config_dir(paths.config_dir.clone())
            .load()?
            .settings
            .plugins)
    }

    fn update_cached_settings(&self, update: impl FnOnce(&mut PluginsSettings)) {
        if let Some(settings) = &self.effective_settings {
            let mut settings = settings
                .write()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            update(&mut settings);
        }
    }

    fn marketplace_is_trusted(
        &self,
        marketplace_root: &Path,
        cwd: &Path,
        project_trusted: bool,
    ) -> bool {
        // User-managed snapshots are not project extensions, even when the
        // workspace is the user's home (an ancestor of the configuration dir).
        // Compare canonical direct parents, not lexical prefixes: nested project
        // folders and symlinks escaping the managed cache must remain gated.
        let managed_parent = dunce::canonicalize(self.store.root().join("marketplaces")).ok();
        let canonical_root = dunce::canonicalize(marketplace_root).ok();
        let managed_snapshot = managed_parent
            .as_deref()
            .is_some_and(|parent| canonical_root.as_deref().and_then(Path::parent) == Some(parent));
        if managed_snapshot
            || project_trusted
            || !marketplace_is_project_scoped(marketplace_root, cwd)
        {
            return true;
        }
        self.config_paths.as_ref().is_some_and(|paths| {
            FolderTrustStore::load(&paths.config_dir).check(marketplace_root)
                == FolderTrust::Trusted
        })
    }

    fn marketplace_values(
        &self,
        cwd: &Path,
        project_trusted: bool,
    ) -> Result<BTreeMap<String, Value>> {
        if project_trusted {
            return Ok(self.settings(cwd)?.marketplaces);
        }
        let Some(paths) = &self.config_paths else {
            return Ok(BTreeMap::new());
        };
        let user = kcoder_config::read_scope(paths, ConfigScope::User)?;
        Ok(user
            .get("plugins")
            .and_then(|plugins| plugins.get("marketplaces"))
            .cloned()
            .map(serde_json::from_value)
            .transpose()?
            .unwrap_or_default())
    }
}

fn object_entry<'a>(
    object: &'a mut Map<String, Value>,
    name: &str,
) -> Result<&'a mut Map<String, Value>> {
    let value = object
        .entry(name.to_string())
        .or_insert_with(|| Value::Object(Map::new()));
    value
        .as_object_mut()
        .with_context(|| format!("settings field {name} must be an object"))
}

fn discover_project_marketplace(cwd: &Path) -> Option<PathBuf> {
    cwd.ancestors().find_map(find_marketplace_manifest_path)
}

fn marketplace_is_project_scoped(root: &Path, cwd: &Path) -> bool {
    root.starts_with(cwd) || cwd.starts_with(root)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct ConfiguredMarketplaceSetting {
    #[serde(default = "default_enabled")]
    enabled: bool,
    source: ConfiguredMarketplaceSource,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case", tag = "type")]
enum ConfiguredMarketplaceSource {
    Local {
        path: PathBuf,
    },
    Git {
        url: String,
        #[serde(default)]
        ref_name: Option<String>,
        #[serde(default)]
        sha: Option<String>,
    },
    Npm {
        package: String,
        #[serde(default)]
        version: Option<String>,
        #[serde(default)]
        registry: Option<String>,
        #[serde(default)]
        integrity: Option<String>,
    },
}

fn default_enabled() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PluginListItem {
    pub id: String,
    pub name: String,
    pub version: Option<String>,
    pub description: Option<String>,
    pub root: PathBuf,
    pub enabled: bool,
    pub managed: bool,
    pub source: Option<InstalledPluginSource>,
    pub operation_id: Option<String>,
    pub file_count: Option<usize>,
    pub total_bytes: Option<u64>,
    pub compatibility: CompatibilityReport,
    #[serde(default)]
    pub skill_roots: Vec<PathBuf>,
    #[serde(default)]
    pub command_paths: Vec<PathBuf>,
    #[serde(default)]
    pub prompt_skills: Vec<crate::PromptSummary>,
    #[serde(default)]
    pub mcp_server_names: Vec<String>,
    #[serde(default)]
    pub hook_event_names: Vec<String>,
    pub hook_matcher_count: usize,
    pub diagnostic_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PluginListResult {
    pub generation: u64,
    pub plugins: Vec<PluginListItem>,
    pub diagnostics: Vec<PluginLoadDiagnostic>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PluginReadResult {
    pub generation: u64,
    pub plugin: PluginListItem,
    pub diagnostics: Vec<PluginLoadDiagnostic>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PluginDoctorReport {
    pub generation: u64,
    pub healthy: bool,
    pub plugins: Vec<PluginListItem>,
    pub diagnostics: Vec<PluginLoadDiagnostic>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MarketplaceListItem {
    pub source_url: Option<String>,
    pub diagnostics: Vec<String>,
    pub id: String,
    pub path: PathBuf,
    pub display_name: Option<String>,
    pub configured: bool,
    pub plugins: Vec<MarketplaceEntry>,
}

impl MarketplaceListItem {
    fn from_manifest(manifest: crate::MarketplaceManifest, configured: bool) -> Self {
        Self {
            source_url: None,
            diagnostics: manifest.diagnostics,
            id: manifest.name,
            path: manifest.path,
            display_name: manifest.display_name,
            configured,
            plugins: manifest.plugins,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MarketplaceDiagnostic {
    pub marketplace_id: Option<String>,
    pub path: Option<PathBuf>,
    pub code: String,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MarketplaceListResult {
    pub generation: u64,
    pub marketplaces: Vec<MarketplaceListItem>,
    pub diagnostics: Vec<MarketplaceDiagnostic>,
}

#[cfg(test)]
mod tests;
