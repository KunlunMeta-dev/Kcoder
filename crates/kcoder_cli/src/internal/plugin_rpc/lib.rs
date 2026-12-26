//! App Server plugin requests and activation projection.

#[path = "../../plugin_credentials.rs"]
pub mod credentials;
#[path = "../../app_server/plugin_processor/install_operations.rs"]
mod install_operations;
#[path = "mcp_authorization.rs"]
pub mod mcp_authorization;
#[path = "../../app_server/mcp_configuration.rs"]
pub mod mcp_configuration;
#[path = "../../app_server/plugin_processor/private_setup.rs"]
mod private_setup;
pub use private_setup::RuntimeObservation;
#[path = "runtime_snapshot.rs"]
pub mod runtime_snapshot;

use anyhow::{Context, Result};
use kcoder_app_protocol::{
    JSONRPC_VERSION, MarketplaceAddParams, MarketplaceDiagnostic as ProtocolMarketplaceDiagnostic,
    MarketplaceListParams, MarketplaceListResult as ProtocolMarketplaceListResult,
    MarketplaceMutationResult, MarketplacePluginSource as ProtocolMarketplacePluginSource,
    MarketplacePluginSummary, MarketplaceRefreshParams, MarketplaceRemoveParams,
    MarketplaceSummary, PluginCompatibility as ProtocolPluginCompatibility,
    PluginCompatibilityIssue as ProtocolPluginCompatibilityIssue, PluginComponentSummary,
    PluginDiagnostic as ProtocolPluginDiagnostic, PluginEnableParams, PluginInstallParams,
    PluginListParams, PluginListResult as ProtocolPluginListResult, PluginMutationResult,
    PluginReadParams, PluginReadResult as ProtocolPluginReadResult,
    PluginSource as ProtocolPluginSource, PluginSummary, PluginUninstallParams, method,
};
use kcoder_plugins::{
    MarketplaceListResult, PluginId, PluginListItem, PluginManager, PluginSource,
};
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio::sync::Mutex;

#[derive(Clone)]
pub struct PluginProcessor {
    manager: Arc<PluginManager>,
    cwd: PathBuf,
    credentials_path: PathBuf,
    credential_mode: kcoder_config::CredentialStoreMode,
    write_gate: Arc<Mutex<()>>,
    cancellation: kcoder_plugins::PluginCancellationToken,
    install_operations: install_operations::InstallOperations,
}

impl PluginProcessor {
    pub fn open_with_profile(
        cwd: &Path,
        settings: kcoder_config::PluginsSettings,
        credentials_path: PathBuf,
        credential_mode: kcoder_config::CredentialStoreMode,
    ) -> Result<Self> {
        let manager = PluginManager::open_for_profile(
            cwd,
            credentials_path
                .parent()
                .context("Plugin credential profile directory unavailable")?,
            settings,
        )?;
        Ok(Self {
            manager: Arc::new(manager),
            cwd: cwd.to_path_buf(),
            credentials_path,
            credential_mode,
            write_gate: Arc::new(Mutex::new(())),
            cancellation: kcoder_plugins::PluginCancellationToken::default(),
            install_operations: Default::default(),
        })
    }

    pub fn cancel(&self) {
        self.cancellation.cancel();
    }

    fn project_trusted(&self) -> bool {
        kcoder_config::FolderTrustStore::trust_all_from_environment()
            || self
                .manager
                .folder_trust_store()
                .is_ok_and(|store| store.check(&self.cwd) == kcoder_config::FolderTrust::Trusted)
    }

    fn trust_list(&self) -> Result<kcoder_app_protocol::PluginTrustListResult, ProcessorError> {
        use kcoder_app_protocol::{PluginTrustAction, PluginTrustEntry, PluginTrustListResult};
        use kcoder_config::FolderTrust;
        let store = self
            .manager
            .folder_trust_store()
            .map_err(ProcessorError::operation)?;
        let effective = |path: &Path| {
            match store.check(path) {
                FolderTrust::Trusted => "trusted",
                FolderTrust::Never => "never",
                FolderTrust::Unknown => "untrusted",
            }
            .to_owned()
        };
        let mut entries = Vec::new();
        if let Some(home) = store.default_home() {
            entries.push(PluginTrustEntry {
                path: home.to_path_buf(),
                decision: PluginTrustAction::Trust,
                effective: effective(home),
                source: "default_home".to_owned(),
            });
        }
        entries.extend(
            store
                .explicit_decisions()
                .map(|(path, decision)| PluginTrustEntry {
                    path: path.to_path_buf(),
                    effective: effective(path),
                    source: "explicit".to_owned(),
                    decision: match decision {
                        FolderTrust::Trusted => PluginTrustAction::Trust,
                        FolderTrust::Never => PluginTrustAction::Never,
                        FolderTrust::Unknown => PluginTrustAction::Revoke,
                    },
                }),
        );
        Ok(PluginTrustListResult {
            entries,
            bypass_active: kcoder_config::FolderTrustStore::trust_all_from_environment(),
        })
    }

    pub fn handles(method_name: &str) -> bool {
        matches!(
            method_name,
            method::PLUGIN_LIST
                | method::PLUGIN_REVALIDATE
                | method::PLUGIN_ACTIVATION_READ
                | method::PLUGIN_CREDENTIALS_CONFIGURE
                | method::PLUGIN_TRUST_LIST
                | method::PLUGIN_TRUST_SET
                | method::PLUGIN_READ
                | method::PLUGIN_ICON
                | method::PLUGIN_PROXY_STATUS
                | method::PLUGIN_PROXY_CONFIGURE
                | method::PLUGIN_CANCEL_INSTALL
                | method::PLUGIN_INSTALL
                | method::PLUGIN_UNINSTALL
                | method::PLUGIN_ENABLE
                | method::PLUGIN_DISABLE
                | method::PLUGIN_SKILLS_SET_ENABLED
                | method::MARKETPLACE_LIST
                | method::MARKETPLACE_ADD
                | method::MARKETPLACE_REMOVE
                | method::MARKETPLACE_REFRESH
        )
    }

    pub async fn process(&self, id: Value, method_name: &str, params: Value) -> Value {
        let result = self.process_result(method_name, params).await;
        match result {
            Ok(result) => json!({
                "jsonrpc": JSONRPC_VERSION,
                "id": id,
                "result": result,
            }),
            Err(error) => error.response(id),
        }
    }

    // Keep plugin request futures instantiated in this crate.
    fn process_result<'a>(
        &'a self,
        method_name: &'a str,
        params: Value,
    ) -> std::pin::Pin<
        Box<dyn std::future::Future<Output = Result<Value, ProcessorError>> + Send + 'a>,
    > {
        Box::pin(self.process_result_inner(method_name, params))
    }

    async fn process_result_inner(
        &self,
        method_name: &str,
        params: Value,
    ) -> Result<Value, ProcessorError> {
        if private_setup::supports(method_name) {
            return self.private_request(method_name, params).await;
        }
        match method_name {
            method::PLUGIN_CANCEL_INSTALL => {
                let params: kcoder_app_protocol::PluginCancelInstallParams = parse_params(params)?;
                validate_attempt_id(Some(&params.install_attempt_id))?;
                let cancellation_requested = self
                    .install_operations
                    .cancel(&params.install_attempt_id)
                    .map_err(ProcessorError::operation)?;
                serialize_result(kcoder_app_protocol::PluginCancelInstallResult {
                    cancellation_requested,
                })
            }
            method::PLUGIN_PROXY_STATUS => {
                let _: kcoder_app_protocol::PluginProxyStatusParams = parse_params(params)?;
                let manager = Arc::clone(&self.manager);
                let cwd = self.cwd.clone();
                let state = tokio::task::spawn_blocking(move || manager.proxy_settings(&cwd))
                    .await
                    .map_err(ProcessorError::join)?
                    .map_err(ProcessorError::operation)?;
                serialize_result(proxy_settings_result(state))
            }
            method::PLUGIN_PROXY_CONFIGURE => {
                let params: kcoder_app_protocol::PluginProxyConfigureParams = parse_params(params)?;
                let _write = self.write_gate.lock().await;
                let manager = Arc::clone(&self.manager);
                let cwd = self.cwd.clone();
                let cancellation = self.cancellation.clone();
                let state = tokio::task::spawn_blocking(move || {
                    manager.configure_auto_proxy(
                        &cwd,
                        params.enabled,
                        params.probe_url.as_deref(),
                        &cancellation,
                    )
                })
                .await
                .map_err(ProcessorError::join)?
                .map_err(ProcessorError::operation)?;
                serialize_result(proxy_settings_result(state))
            }
            method::PLUGIN_TRUST_LIST => serialize_result(self.trust_list()?),
            method::PLUGIN_TRUST_SET => {
                let params: kcoder_app_protocol::PluginTrustSetParams = parse_params(params)?;
                if !params.path.is_absolute()
                    || (params.action == kcoder_app_protocol::PluginTrustAction::Trust
                        && !params.path.is_dir())
                {
                    return Err(ProcessorError::invalid_params(
                        "select an absolute target directory; granting trust requires an existing directory",
                    ));
                }
                let _write = self.write_gate.lock().await;
                let mut store = self
                    .manager
                    .folder_trust_store()
                    .map_err(ProcessorError::operation)?;
                match params.action {
                    kcoder_app_protocol::PluginTrustAction::Trust => store.trust(&params.path),
                    kcoder_app_protocol::PluginTrustAction::Revoke => store.revoke(&params.path),
                    kcoder_app_protocol::PluginTrustAction::Never => store.never(&params.path),
                }
                .map_err(ProcessorError::operation)?;
                serialize_result(self.trust_list()?)
            }
            method::PLUGIN_ICON => {
                let params: kcoder_app_protocol::PluginIconParams = parse_params(params)?;
                let id = params
                    .plugin_id
                    .parse::<PluginId>()
                    .map_err(|error| ProcessorError::invalid_params(error.to_string()))?;
                let manager = Arc::clone(&self.manager);
                let cwd = self.cwd.clone();
                let trusted = self.project_trusted();
                let url = tokio::task::spawn_blocking(move || {
                    manager.icon(&cwd, trusted, &id, params.dark)
                })
                .await
                .map_err(ProcessorError::join)?
                .map_err(ProcessorError::operation)?;
                serialize_result(kcoder_app_protocol::PluginIconResult { url })
            }
            method::PLUGIN_LIST => {
                let params: PluginListParams = parse_params(params)?;
                let result = self.plugin_list(params.all).await?;
                serialize_result(result)
            }
            method::PLUGIN_READ => {
                let params: PluginReadParams = parse_params(params)?;
                let plugin_id: PluginId = params
                    .plugin_id
                    .parse::<PluginId>()
                    .map_err(|error| ProcessorError::invalid_params(error.to_string()))?;
                let manager = Arc::clone(&self.manager);
                let cwd = self.cwd.clone();
                let project_trusted = self.project_trusted();
                let result = tokio::task::spawn_blocking(move || {
                    manager
                        .read(&cwd, project_trusted, &plugin_id)?
                        .with_context(|| format!("plugin {plugin_id} was not found"))
                })
                .await
                .map_err(ProcessorError::join)?
                .map_err(ProcessorError::operation)?;
                serialize_result(ProtocolPluginReadResult {
                    generation: result.generation,
                    plugin: plugin_summary(result.plugin),
                    diagnostics: result
                        .diagnostics
                        .into_iter()
                        .map(plugin_diagnostic)
                        .collect(),
                })
            }
            method::PLUGIN_INSTALL => {
                let params: PluginInstallParams = parse_params(params)?;
                validate_attempt_id(params.install_attempt_id.as_deref())?;
                let operation = self
                    .install_operations
                    .start(params.install_attempt_id.as_deref(), &self.cancellation)
                    .map_err(ProcessorError::operation)?;
                let write = self.write_gate.lock();
                tokio::pin!(write);
                let _write = loop {
                    if operation.token.is_cancelled() {
                        return Err(ProcessorError::operation(anyhow::anyhow!(
                            "plugin operation cancelled"
                        )));
                    }
                    tokio::select! {
                        guard = &mut write => break guard,
                        _ = tokio::time::sleep(std::time::Duration::from_millis(25)) => {}
                    }
                };
                let manager = Arc::clone(&self.manager);
                let cwd = self.cwd.clone();
                let project_trusted = self.project_trusted();
                let cancellation = operation.token.clone();
                let credentials_path = self.credentials_path.clone();
                let mode = self.credential_mode;
                let result = tokio::task::spawn_blocking(move || {
                    let record = match (params.path, params.marketplace_name, params.plugin_name) {
                        (Some(path), None, None) => {
                            manager.install_local_with_cancellation(&path, &cancellation)?
                        }
                        (None, Some(marketplace), Some(plugin)) => {
                            let entry = manager
                                .marketplace_list(&cwd, project_trusted)?
                                .marketplaces
                                .into_iter()
                                .find(|market| market.id == marketplace)
                                .and_then(|market| {
                                    market
                                        .plugins
                                        .into_iter()
                                        .find(|entry| entry.plugin_id.plugin_name() == plugin)
                                })
                                .context("plugin is not available in this marketplace")?;
                            let scope = PluginManager::marketplace_credential_scope(&entry)?;
                            let credentials =
                                crate::credentials::by_scope(&credentials_path, mode)?
                                    .remove(&scope)
                                    .unwrap_or_default();
                            let record = manager.install_from_marketplace_with_credentials(
                                &cwd,
                                project_trusted,
                                &marketplace,
                                &plugin,
                                &cancellation,
                                &credentials,
                            )?;
                            crate::credentials::bind_install(
                                &credentials_path,
                                &scope,
                                &record.operation_id,
                            )?;
                            record
                        }
                        _ => anyhow::bail!(
                            "plugin/install requires either path or marketplaceName plus pluginName"
                        ),
                    };
                    if record.plugin_id.to_string() == kcoder_plugins::COMPUTER_USE_PLUGIN_ID {
                        // This RPC is an explicit install action, unlike automatic
                        // bundle discovery at startup. Persist that selection.
                        manager.set_enabled(&record.plugin_id, true)?;
                    }
                    let plugin = manager
                        .read(&cwd, project_trusted, &record.plugin_id)?
                        .context("installed plugin was not visible in the published generation")?;
                    Ok::<_, anyhow::Error>(plugin)
                })
                .await
                .map_err(ProcessorError::join)?
                .map_err(ProcessorError::operation)?;
                serialize_result(PluginMutationResult {
                    generation: result.generation,
                    plugin: Some(plugin_summary(result.plugin)),
                    changed: true,
                })
            }
            method::PLUGIN_UNINSTALL => {
                let params: PluginUninstallParams = parse_params(params)?;
                let plugin_id: PluginId = params
                    .plugin_id
                    .parse::<PluginId>()
                    .map_err(|error| ProcessorError::invalid_params(error.to_string()))?;
                let _write = self.write_gate.lock().await;
                let manager = Arc::clone(&self.manager);
                let cancellation = self.cancellation.clone();
                let removed = tokio::task::spawn_blocking(move || {
                    manager.uninstall_with_cancellation(
                        &plugin_id,
                        params.purge_data,
                        &cancellation,
                    )
                })
                .await
                .map_err(ProcessorError::join)?
                .map_err(ProcessorError::operation)?;
                if !removed {
                    return Err(ProcessorError::not_found("plugin is not installed"));
                }
                serialize_result(PluginMutationResult {
                    generation: self
                        .manager
                        .store()
                        .generation()
                        .map_err(ProcessorError::operation)?,
                    plugin: None,
                    changed: true,
                })
            }
            method::PLUGIN_ENABLE | method::PLUGIN_DISABLE => {
                let params: PluginEnableParams = parse_params(params)?;
                let plugin_id: PluginId = params
                    .plugin_id
                    .parse::<PluginId>()
                    .map_err(|error| ProcessorError::invalid_params(error.to_string()))?;
                let enabled = method_name == method::PLUGIN_ENABLE;
                let _write = self.write_gate.lock().await;
                let manager = Arc::clone(&self.manager);
                let cwd = self.cwd.clone();
                let project_trusted = self.project_trusted();
                let result = tokio::task::spawn_blocking(move || {
                    let changed = manager.set_enabled(&plugin_id, enabled)?;
                    let plugin = manager
                        .read(&cwd, project_trusted, &plugin_id)?
                        .context("updated plugin was not visible")?;
                    Ok::<_, anyhow::Error>((changed, plugin))
                })
                .await
                .map_err(ProcessorError::join)?
                .map_err(ProcessorError::operation)?;
                serialize_result(PluginMutationResult {
                    generation: result.1.generation,
                    plugin: Some(plugin_summary(result.1.plugin)),
                    changed: result.0,
                })
            }
            method::PLUGIN_SKILLS_SET_ENABLED => {
                let params: kcoder_app_protocol::ExtensionPluginSkillsSetEnabledParams =
                    parse_params(params)?;
                let plugin_id: PluginId = params
                    .plugin_id
                    .parse::<PluginId>()
                    .map_err(|error| ProcessorError::invalid_params(error.to_string()))?;
                if params.expected_revision.as_deref().is_some_and(|revision| {
                    revision.len() != 64 || !revision.bytes().all(|byte| byte.is_ascii_hexdigit())
                }) {
                    return Err(ProcessorError::invalid_params(
                        "expectedRevision must be the 64-character skillPolicyRevision from extensions/inventory",
                    ));
                }
                let _write = self.write_gate.lock().await;
                let manager = Arc::clone(&self.manager);
                let id = plugin_id.clone();
                let update = tokio::task::spawn_blocking(move || {
                    manager.set_skills_enabled(
                        &id,
                        params.enabled,
                        params.expected_revision.as_deref(),
                    )
                })
                .await
                .map_err(ProcessorError::join)?
                .map_err(|error| {
                    if error.is::<kcoder_plugins::PluginSkillPolicyConflict>() {
                        ProcessorError {
                            rpc_code: -32049,
                            kind: kcoder_app_protocol::PLUGIN_SKILL_POLICY_CONFLICT,
                            message: "Plugin skill setting changed; reload before saving".into(),
                        }
                    } else {
                        let failure = ProcessorError::operation(error);
                        if failure.kind == "not_found" {
                            ProcessorError::not_found(failure.message)
                        } else {
                            failure
                        }
                    }
                })?;
                serialize_result(kcoder_app_protocol::ExtensionPluginSkillsResult {
                    plugin_id: plugin_id.to_string(),
                    skills_enabled: update.enabled,
                    revision: update.revision,
                    changed: update.changed,
                    generation: update.generation,
                    applies_to_new_conversations: true,
                })
            }
            method::MARKETPLACE_LIST => {
                let _: MarketplaceListParams = parse_params(params)?;
                let result = self.marketplace_list().await?;
                serialize_result(result)
            }
            method::MARKETPLACE_ADD => {
                let params: MarketplaceAddParams = parse_params(params)?;
                if params.source.starts_with("http://") {
                    return Err(ProcessorError::internal(
                        "unsupported_remote_marketplace",
                        "remote hosted marketplace APIs are not supported",
                    ));
                }
                let _write = self.write_gate.lock().await;
                let manager = Arc::clone(&self.manager);
                let source = params.source;
                let cwd = self.cwd.clone();
                let project_trusted = self.project_trusted();
                let cancellation = self.cancellation.clone();
                let result = tokio::task::spawn_blocking(move || {
                    if params.trust_source_directory.unwrap_or(false) {
                        manager.trust_marketplace_source_directory(Path::new(&source))?;
                    }
                    if let Some(proxy) = params.proxy_url.as_deref() {
                        manager.set_download_proxy(proxy)?;
                    }
                    if params.replace_existing.unwrap_or(false) {
                        return manager.marketplace_replace_source(
                            &source,
                            params
                                .marketplace_name
                                .as_deref()
                                .context("marketplace name is required for replacement")?,
                            &cwd,
                            project_trusted,
                            &cancellation,
                        );
                    }
                    if source.starts_with("https://") || source.starts_with("file://") {
                        return manager.marketplace_add_git_with_cancellation(
                            &source,
                            params.marketplace_name.as_deref(),
                            &cwd,
                            project_trusted,
                            &cancellation,
                        );
                    }
                    let source = PathBuf::from(source);
                    let marketplace = kcoder_plugins::load_marketplace_manifest(&source)?;
                    let marketplace_name = params
                        .marketplace_name
                        .unwrap_or_else(|| marketplace.name.clone());
                    manager.marketplace_add_with_trust(
                        &marketplace_name,
                        &marketplace.path,
                        &cwd,
                        project_trusted,
                    )?;
                    Ok::<_, anyhow::Error>(marketplace_name)
                })
                .await
                .map_err(ProcessorError::join)?
                .map_err(ProcessorError::operation)?;
                serialize_result(MarketplaceMutationResult {
                    generation: self
                        .manager
                        .store()
                        .generation()
                        .map_err(ProcessorError::operation)?,
                    marketplace_name: result,
                    changed: true,
                })
            }
            method::MARKETPLACE_REMOVE => {
                let params: MarketplaceRemoveParams = parse_params(params)?;
                let _write = self.write_gate.lock().await;
                let manager = Arc::clone(&self.manager);
                let marketplace_name = params.marketplace_name;
                let name_for_operation = marketplace_name.clone();
                let removed = tokio::task::spawn_blocking(move || {
                    manager.marketplace_remove(&name_for_operation)
                })
                .await
                .map_err(ProcessorError::join)?
                .map_err(ProcessorError::operation)?;
                if !removed {
                    return Err(ProcessorError::not_found("marketplace is not configured"));
                }
                serialize_result(MarketplaceMutationResult {
                    generation: self
                        .manager
                        .store()
                        .generation()
                        .map_err(ProcessorError::operation)?,
                    marketplace_name,
                    changed: true,
                })
            }
            method::MARKETPLACE_REFRESH => {
                let params: MarketplaceRefreshParams = parse_params(params)?;
                let _write = self.write_gate.lock().await;
                let manager = Arc::clone(&self.manager);
                let cwd = self.cwd.clone();
                let project_trusted = self.project_trusted();
                let cancellation = self.cancellation.clone();
                let result = tokio::task::spawn_blocking(move || {
                    manager.marketplace_refresh_with_cancellation(
                        &cwd,
                        project_trusted,
                        params.marketplace_name.as_deref(),
                        &cancellation,
                    )
                })
                .await
                .map_err(ProcessorError::join)?
                .map_err(ProcessorError::operation)?;
                serialize_result(marketplace_list_result(result))
            }
            _ => Err(ProcessorError::invalid_params("unsupported plugin method")),
        }
    }

    async fn plugin_list(
        &self,
        include_disabled: bool,
    ) -> Result<ProtocolPluginListResult, ProcessorError> {
        let manager = Arc::clone(&self.manager);
        let cwd = self.cwd.clone();
        let project_trusted = self.project_trusted();
        tokio::task::spawn_blocking(move || {
            let mut result = manager.list(&cwd, project_trusted)?;
            if !include_disabled {
                result.plugins.retain(|plugin| plugin.enabled);
            }
            Ok(ProtocolPluginListResult {
                generation: result.generation,
                plugins: result.plugins.into_iter().map(plugin_summary).collect(),
                diagnostics: result
                    .diagnostics
                    .into_iter()
                    .map(plugin_diagnostic)
                    .collect(),
            })
        })
        .await
        .map_err(ProcessorError::join)?
        .map_err(ProcessorError::operation)
    }

    async fn marketplace_list(&self) -> Result<ProtocolMarketplaceListResult, ProcessorError> {
        let manager = Arc::clone(&self.manager);
        let cwd = self.cwd.clone();
        let project_trusted = self.project_trusted();
        let path = self.credentials_path.clone();
        let mode = self.credential_mode;
        let result = tokio::task::spawn_blocking(move || {
            let credentials = crate::credentials::by_scope(&path, mode)?;
            manager.marketplace_list_with_credentials(&cwd, project_trusted, &credentials)
        })
        .await
        .map_err(ProcessorError::join)?
        .map_err(ProcessorError::operation)?;
        Ok(marketplace_list_result(result))
    }
}

fn parse_params<T: DeserializeOwned>(params: Value) -> Result<T, ProcessorError> {
    serde_json::from_value(params)
        .map_err(|error| ProcessorError::invalid_params(error.to_string()))
}

fn serialize_result(value: impl serde::Serialize) -> Result<Value, ProcessorError> {
    serde_json::to_value(value)
        .map_err(|error| ProcessorError::internal("serialization_failed", error.to_string()))
}

fn validate_attempt_id(value: Option<&str>) -> Result<(), ProcessorError> {
    if value.is_some_and(|value| {
        value.is_empty()
            || value.len() > 128
            || value.chars().any(|character| character.is_control())
    }) {
        return Err(ProcessorError::invalid_params(
            "installAttemptId must be 1..=128 printable characters",
        ));
    }
    Ok(())
}

fn plugin_components(
    plugin: &PluginListItem,
    issues: &mut Vec<ProtocolPluginCompatibilityIssue>,
) -> Vec<PluginComponentSummary> {
    let mut components = Vec::new();
    for root in &plugin.skill_roots {
        let entries = match kcoder_skills::skill_entry_paths(root) {
            Ok(entries) => entries,
            Err(error) => {
                tracing::warn!(path = %root.display(), %error, "Cannot inspect plugin skills");
                issues.push(ProtocolPluginCompatibilityIssue {
                    code: "skill_discovery_failed".into(),
                    capability: Some("skills".into()),
                    message: format!(
                        "Cannot inspect declared skill root {}: {error:#}",
                        root.display()
                    ),
                });
                continue;
            }
        };
        for path in entries {
            match kcoder_skills::parse_skill_file(&path) {
                Ok(skill) => components.push(PluginComponentSummary {
                    kind: "skill".into(),
                    name: skill.name,
                    path: Some(path),
                    description: Some(skill.description),
                }),
                Err(error) => {
                    tracing::warn!(path = %path.display(), %error, "Cannot inspect plugin skill");
                    issues.push(ProtocolPluginCompatibilityIssue {
                        code: "invalid_skill_file".into(),
                        capability: Some("skills".into()),
                        message: format!("Cannot load skill {}: {error:#}", path.display()),
                    });
                }
            }
        }
    }
    for entry in &plugin.prompt_skills {
        components.push(PluginComponentSummary {
            kind: "skill".into(),
            name: entry.name.clone(),
            path: Some(entry.source.clone()),
            description: Some(format!("{} (plugin {})", entry.description, entry.kind)),
        });
    }
    for path in &plugin.command_paths {
        components.push(PluginComponentSummary {
            kind: "command".into(),
            name: path
                .file_stem()
                .unwrap_or_default()
                .to_string_lossy()
                .into_owned(),
            path: Some(path.clone()),
            description: None,
        });
    }
    // Inventory never returns MCP credentials, environment values, or hook commands.
    for (kind, names) in [
        ("mcp", &plugin.mcp_server_names),
        ("hook", &plugin.hook_event_names),
    ] {
        for name in names {
            components.push(PluginComponentSummary {
                kind: kind.into(),
                name: name.clone(),
                path: None,
                description: None,
            });
        }
    }
    components.sort_by(|left, right| {
        (&left.kind, &left.name, &left.path).cmp(&(&right.kind, &right.name, &right.path))
    });
    components.dedup();
    components
}

fn proxy_settings_result(
    state: kcoder_plugins::PluginProxySettings,
) -> kcoder_app_protocol::PluginProxySettingsResult {
    let status = if !state.auto_detect {
        "disabled"
    } else {
        match &state.detection {
            None => "idle",
            Some(scan) if scan.proxy_url.is_some() => "detected",
            Some(scan) if scan.timed_out => "timed_out",
            Some(scan) if scan.limited => "limited",
            Some(_) => "not_found",
        }
    };
    kcoder_app_protocol::PluginProxySettingsResult {
        auto_detect: state.auto_detect,
        configured_url: state.configured_url,
        detected_url: state
            .detection
            .as_ref()
            .and_then(|scan| scan.proxy_url.clone()),
        checked_ports: state
            .detection
            .as_ref()
            .map_or(0, |scan| scan.checked_ports),
        status: status.into(),
        source: state.detection.as_ref().and_then(|scan| {
            matches!(scan.source, "cache" | "scan" | "configured").then(|| scan.source.to_owned())
        }),
        target_hosts: state
            .detection
            .as_ref()
            .map(|scan| scan.target_hosts.clone()),
        checked_candidates: state.detection.as_ref().map(|scan| scan.checked_candidates),
        quick_checks: state.detection.as_ref().map(|scan| scan.quick_checks),
        cache_age_ms: state.detection.as_ref().and_then(|scan| scan.cache_age_ms),
        duration_ms: state.detection.as_ref().map(|scan| scan.duration_ms),
    }
}

fn plugin_summary(plugin: PluginListItem) -> PluginSummary {
    let mut skill_issues = Vec::new();
    let components = plugin_components(&plugin, &mut skill_issues);
    let skill_issue_count = skill_issues.len();
    PluginSummary {
        id: plugin.id,
        name: plugin.name,
        version: plugin.version,
        description: plugin.description,
        root: plugin.root,
        enabled: plugin.enabled,
        managed: plugin.managed,
        source: plugin.source.map(|source| match source {
            kcoder_plugins::InstalledPluginSource::Hosted { url, sha256 } => {
                ProtocolPluginSource::Hosted { url, sha256 }
            }
            kcoder_plugins::InstalledPluginSource::Local { canonical_path } => {
                ProtocolPluginSource::Local { canonical_path }
            }
            kcoder_plugins::InstalledPluginSource::Marketplace { marketplace, entry } => {
                ProtocolPluginSource::Marketplace { marketplace, entry }
            }
            kcoder_plugins::InstalledPluginSource::Git {
                redacted_url,
                resolved_sha,
            } => ProtocolPluginSource::Git {
                redacted_url,
                resolved_sha,
            },
            kcoder_plugins::InstalledPluginSource::Npm { package, integrity } => {
                ProtocolPluginSource::Npm { package, integrity }
            }
            kcoder_plugins::InstalledPluginSource::Bundled { bundle, digest } => {
                ProtocolPluginSource::Bundled { bundle, digest }
            }
        }),
        operation_id: plugin.operation_id,
        file_count: plugin.file_count,
        total_bytes: plugin.total_bytes,
        compatibility: ProtocolPluginCompatibility {
            level: if skill_issue_count > 0 {
                "partially_supported".into()
            } else {
                plugin.compatibility.level.as_str().to_string()
            },
            supported_capabilities: plugin.compatibility.supported_capabilities,
            deferred_capabilities: plugin.compatibility.deferred_capabilities,
            issues: plugin
                .compatibility
                .issues
                .into_iter()
                .map(|issue| ProtocolPluginCompatibilityIssue {
                    code: issue.code,
                    capability: issue.capability,
                    message: issue.message,
                })
                .chain(skill_issues)
                .collect(),
        },
        components,
        hook_matcher_count: plugin.hook_matcher_count,
        diagnostic_count: plugin.diagnostic_count + skill_issue_count,
    }
}

fn plugin_diagnostic(diagnostic: kcoder_plugins::PluginLoadDiagnostic) -> ProtocolPluginDiagnostic {
    ProtocolPluginDiagnostic {
        root: diagnostic.root,
        code: diagnostic.code,
        message: diagnostic.message,
    }
}

fn marketplace_list_result(result: MarketplaceListResult) -> ProtocolMarketplaceListResult {
    ProtocolMarketplaceListResult {
        generation: result.generation,
        marketplaces: result
            .marketplaces
            .into_iter()
            .map(|marketplace| MarketplaceSummary {
                source_url: marketplace.source_url,
                id: marketplace.id,
                path: marketplace.path,
                display_name: marketplace.display_name,
                configured: marketplace.configured,
                plugins: marketplace
                    .plugins
                    .into_iter()
                    .map(|plugin| MarketplacePluginSummary {
                        plugin_id: plugin.plugin_id.to_string(),
                        source: match plugin.source {
                            PluginSource::Trae { id, version } => {
                                ProtocolMarketplacePluginSource::Trae { id, version }
                            }
                            PluginSource::Qoder { id } => {
                                ProtocolMarketplacePluginSource::Qoder { id }
                            }
                            PluginSource::Local { path } => {
                                ProtocolMarketplacePluginSource::Local { path }
                            }
                            PluginSource::Git {
                                url,
                                path,
                                ref_name,
                                sha,
                            } => ProtocolMarketplacePluginSource::Git {
                                url,
                                path,
                                ref_name,
                                sha,
                            },
                            PluginSource::Npm {
                                package,
                                version,
                                registry,
                                integrity,
                            } => ProtocolMarketplacePluginSource::Npm {
                                package,
                                version,
                                registry,
                                integrity,
                            },
                            PluginSource::Bundled { bundle, digest } => {
                                ProtocolMarketplacePluginSource::Bundled { bundle, digest }
                            }
                        },
                        version: plugin.version,
                        install_policy: plugin.install_policy.as_str().to_string(),
                        auth_policy: plugin.auth_policy.as_str().to_string(),
                        manifest_fallback: plugin.manifest_fallback,
                    })
                    .collect(),
            })
            .collect(),
        diagnostics: result
            .diagnostics
            .into_iter()
            .map(|diagnostic| ProtocolMarketplaceDiagnostic {
                marketplace_id: diagnostic.marketplace_id,
                path: diagnostic.path,
                code: diagnostic.code,
                message: diagnostic.message,
            })
            .collect(),
    }
}

struct ProcessorError {
    rpc_code: i64,
    kind: &'static str,
    message: String,
}

impl ProcessorError {
    fn invalid_params(message: impl Into<String>) -> Self {
        Self {
            rpc_code: -32602,
            kind: "invalid_params",
            message: message.into(),
        }
    }

    fn not_found(message: impl Into<String>) -> Self {
        Self {
            rpc_code: -32054,
            kind: "not_found",
            message: message.into(),
        }
    }

    fn internal(kind: &'static str, message: impl Into<String>) -> Self {
        Self {
            rpc_code: -32050,
            kind,
            message: message.into(),
        }
    }

    fn join(error: tokio::task::JoinError) -> Self {
        Self::internal("infrastructure_error", error.to_string())
    }

    fn operation(error: anyhow::Error) -> Self {
        let message = format!("{error:#}");
        let lowercase = message.to_ascii_lowercase();
        let network_operation = lowercase.contains("failed to clone plugin git source")
            || lowercase.contains("failed to fetch pinned plugin git revision")
            || lowercase.starts_with("git ")
            || lowercase.starts_with("curl ")
            || lowercase.starts_with("invalid plugin proxy")
            || lowercase.contains("failed to download npm plugin package");
        let kind = if error.is::<kcoder_plugins::PluginInUseError>() {
            "busy"
        } else if let Some(kind) = network_operation
            .then(|| kcoder_plugins::plugin_network_error_kind(&message))
            .flatten()
        {
            kind
        } else if lowercase.contains("no working plugin proxy was verified") {
            "proxy_failed"
        } else if lowercase.contains("plugin_credential_store_unavailable") {
            "credential_store_unavailable"
        } else if lowercase.contains("plugin_scope_changed") {
            "plugin_scope_changed"
        } else if lowercase.contains("unsupported plugin schema") {
            "unsupported_schema"
        } else if lowercase.contains("manifest") {
            "invalid_manifest"
        } else if lowercase.contains("disabled by settings")
            || lowercase.contains("not available for installation")
        {
            "policy_denied"
        } else if lowercase.contains("timed out") {
            "timeout"
        } else if lowercase.contains("cancelled") {
            "cancelled"
        } else if lowercase.contains("rollback also failed") {
            "rollback_failed"
        } else if lowercase.contains("not found") || lowercase.contains("not installed") {
            "not_found"
        } else if lowercase.contains("lock") {
            "busy"
        } else {
            "plugin_operation_failed"
        };
        Self::internal(kind, message)
    }

    fn response(self, id: Value) -> Value {
        json!({
            "jsonrpc": JSONRPC_VERSION,
            "id": id,
            "error": {
                "code": self.rpc_code,
                "message": self.message,
                "data": {
                    "kind": self.kind,
                }
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn proxy_diagnostics_preserve_actual_cache_and_target_measurements() {
        let result = proxy_settings_result(kcoder_plugins::PluginProxySettings {
            auto_detect: true,
            configured_url: None,
            detection: Some(kcoder_plugins::ProxyDetection {
                proxy_url: Some("http://127.0.0.1:18901".into()),
                checked_ports: 3,
                target_hosts: vec!["https://plugins.example".into()],
                source: "cache",
                checked_candidates: 2,
                quick_checks: 1,
                cache_age_ms: Some(123),
                duration_ms: 24,
                ..Default::default()
            }),
        });
        assert_eq!(result.status, "detected");
        assert_eq!(result.source.as_deref(), Some("cache"));
        assert_eq!(
            result.target_hosts,
            Some(vec!["https://plugins.example".into()])
        );
        assert_eq!(result.checked_candidates, Some(2));
        assert_eq!(result.quick_checks, Some(1));
        assert_eq!(result.cache_age_ms, Some(123));
        assert_eq!(result.duration_ms, Some(24));
        let idle = proxy_settings_result(kcoder_plugins::PluginProxySettings {
            auto_detect: false,
            configured_url: None,
            detection: None,
        });
        assert!(idle.source.is_none());
        assert!(idle.duration_ms.is_none());
    }

    #[test]
    fn hosted_download_failures_keep_actionable_network_kind() {
        let failed = ProcessorError::operation(anyhow::anyhow!(
            "curl exited with exit code: 7: Failed to connect to qoder.com"
        ));
        assert_eq!(failed.kind, "network_unreachable");
        let failed = ProcessorError::operation(anyhow::anyhow!(
            "No working plugin proxy was verified after checking 3 ports"
        ));
        assert_eq!(failed.kind, "proxy_failed");
    }

    #[test]
    fn in_use_plugin_error_has_a_stable_rpc_kind() {
        let response =
            ProcessorError::operation(kcoder_plugins::PluginInUseError.into()).response(json!(1));
        assert_eq!(response["error"]["data"]["kind"], "busy");
    }

    #[tokio::test]
    async fn trust_management_uses_target_profile_and_revokes_live_processor_trust() {
        let temp = tempfile::tempdir().unwrap();
        let config = temp.path().join("profile");
        let cwd = temp.path().join("workspace");
        std::fs::create_dir_all(&cwd).unwrap();
        let cwd = std::fs::canonicalize(&cwd).unwrap();
        let mut trust_store = kcoder_config::FolderTrustStore::load(&config);
        trust_store.revoke(&cwd).unwrap();
        assert_eq!(trust_store.check(&cwd), kcoder_config::FolderTrust::Unknown);
        let processor = PluginProcessor {
            manager: Arc::new(PluginManager::open(&config.join("plugin_store")).unwrap()),
            cwd: cwd.clone(),
            credentials_path: temp.path().join("credentials.json"),
            credential_mode: kcoder_config::CredentialStoreMode::File,
            write_gate: Arc::new(Mutex::new(())),
            cancellation: kcoder_plugins::PluginCancellationToken::default(),
            install_operations: Default::default(),
        };
        let denied = processor
            .process(
                json!(1),
                method::PLUGIN_TRUST_SET,
                json!({"path":"relative", "action":"trust"}),
            )
            .await;
        assert_eq!(denied["error"]["code"], -32602);
        for (id, action, expected) in [
            (2, "trust", true),
            (3, "revoke", false),
            (4, "never", false),
            (5, "trust", true),
        ] {
            let result = processor
                .process(
                    json!(id),
                    method::PLUGIN_TRUST_SET,
                    json!({"path":cwd, "action":action}),
                )
                .await;
            assert!(result.get("error").is_none(), "{result}");
            assert_eq!(processor.project_trusted(), expected);
            assert!(
                result["result"]["entries"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|entry| {
                        let entry_path = entry["path"]
                            .as_str()
                            .and_then(|path| std::fs::canonicalize(path).ok());
                        entry_path.as_ref() == Some(&cwd)
                            && entry["source"] == "explicit"
                            && entry["decision"] == action
                    })
            );
        }
        assert!(config.join("trusted-folders.json").exists());
        assert!(!temp.path().join("trusted-folders.json").exists());
    }

    #[tokio::test]
    async fn marketplace_directory_trust_requires_explicit_consent_and_stays_scoped() {
        let temp = TempDir::new().unwrap();
        let config = temp.path().join("config");
        let source = temp.path().join("market");
        std::fs::create_dir_all(source.join(".claude-plugin")).unwrap();
        let mut trust_store = kcoder_config::FolderTrustStore::load(&config);
        trust_store.revoke(temp.path()).unwrap();
        assert_eq!(
            trust_store.check(temp.path()),
            kcoder_config::FolderTrust::Unknown
        );
        let trust_file = config.join("trusted-folders.json");
        let trust_before_invalid_requests = std::fs::read(&trust_file).unwrap();
        let manifest = source.join(".claude-plugin/marketplace.json");
        std::fs::write(&manifest, r#"{"name":"team","plugins":[]}"#).unwrap();
        let processor = PluginProcessor {
            manager: Arc::new(PluginManager::open(&config.join("plugin_store")).unwrap()),
            cwd: temp.path().to_path_buf(),
            credentials_path: temp.path().join("credentials.json"),
            credential_mode: kcoder_config::CredentialStoreMode::File,
            write_gate: Arc::new(Mutex::new(())),
            cancellation: kcoder_plugins::PluginCancellationToken::default(),
            install_operations: Default::default(),
        };
        let denied = processor
            .process(json!(1), method::MARKETPLACE_ADD, json!({"source":source}))
            .await;
        assert!(denied.get("error").is_some());
        for invalid in [
            manifest.to_string_lossy().to_string(),
            "https://github.com/org/repo".into(),
            temp.path().to_string_lossy().to_string(),
        ] {
            let denied = processor
                .process(
                    json!(2),
                    method::MARKETPLACE_ADD,
                    json!({"source":invalid,"trustSourceDirectory":true}),
                )
                .await;
            assert!(denied.get("error").is_some());
            assert_eq!(
                std::fs::read(&trust_file).unwrap(),
                trust_before_invalid_requests
            );
        }
        let accepted = processor
            .process(
                json!(3),
                method::MARKETPLACE_ADD,
                json!({"source":source,"trustSourceDirectory":true}),
            )
            .await;
        assert_eq!(accepted["result"]["marketplaceName"], "team", "{accepted}");
        let trust = kcoder_config::FolderTrustStore::load(&config);
        assert_eq!(trust.check(&source), kcoder_config::FolderTrust::Trusted);
        assert_eq!(
            trust.check(temp.path()),
            kcoder_config::FolderTrust::Unknown
        );
        let listed = processor
            .process(json!(4), method::MARKETPLACE_LIST, json!({}))
            .await;
        assert!(
            listed["result"]["marketplaces"]
                .as_array()
                .unwrap()
                .iter()
                .any(|market| market["id"] == "team")
        );
    }

    #[tokio::test]
    async fn processor_installs_lists_disables_and_uninstalls_local_plugin() {
        let temp = TempDir::new().unwrap();
        let config_dir = temp.path().join("config");
        let source = temp.path().join("source");
        std::fs::create_dir_all(source.join(".codex-plugin")).unwrap();
        std::fs::write(
            source.join(".codex-plugin/plugin.json"),
            r#"{"name":"app-demo","version":"1.0.0"}"#,
        )
        .unwrap();
        let manager = PluginManager::open(&config_dir.join("plugin_store")).unwrap();
        let processor = PluginProcessor {
            manager: Arc::new(manager),
            cwd: temp.path().to_path_buf(),
            credentials_path: temp.path().join("credentials.json"),
            credential_mode: kcoder_config::CredentialStoreMode::File,
            write_gate: Arc::new(Mutex::new(())),
            cancellation: kcoder_plugins::PluginCancellationToken::default(),
            install_operations: Default::default(),
        };

        let installed = processor
            .process(json!(1), method::PLUGIN_INSTALL, json!({"path": source}))
            .await;
        assert_eq!(installed["result"]["generation"], 1);
        assert_eq!(installed["result"]["plugin"]["id"], "app-demo@local");

        let disabled = processor
            .process(
                json!(2),
                method::PLUGIN_DISABLE,
                json!({"pluginId": "app-demo@local"}),
            )
            .await;
        assert_eq!(disabled["result"]["generation"], 2);
        assert_eq!(disabled["result"]["plugin"]["enabled"], false);

        let removed = processor
            .process(
                json!(3),
                method::PLUGIN_UNINSTALL,
                json!({"pluginId": "app-demo@local", "purgeData": true}),
            )
            .await;
        assert_eq!(removed["result"]["generation"], 3);
        assert_eq!(removed["result"]["changed"], true);
    }

    #[tokio::test]
    async fn processor_returns_stable_error_kind_for_invalid_id() {
        let temp = TempDir::new().unwrap();
        let processor = PluginProcessor {
            manager: Arc::new(PluginManager::open(&temp.path().join("plugin_store")).unwrap()),
            cwd: temp.path().to_path_buf(),
            credentials_path: temp.path().join("credentials.json"),
            credential_mode: kcoder_config::CredentialStoreMode::File,
            write_gate: Arc::new(Mutex::new(())),
            cancellation: kcoder_plugins::PluginCancellationToken::default(),
            install_operations: Default::default(),
        };

        let response = processor
            .process(
                json!("bad"),
                method::PLUGIN_READ,
                json!({"pluginId": "../escape"}),
            )
            .await;

        assert_eq!(response["error"]["code"], -32602);
        assert_eq!(response["error"]["data"]["kind"], "invalid_params");
    }

    #[tokio::test]
    async fn cancel_rpc_stops_a_queued_install_without_poisoning_the_processor() {
        let temp = TempDir::new().unwrap();
        let source = temp.path().join("source");
        std::fs::create_dir_all(source.join(".codex-plugin")).unwrap();
        std::fs::write(
            source.join(".codex-plugin/plugin.json"),
            r#"{"name":"queued","version":"1.0.0"}"#,
        )
        .unwrap();
        let processor = PluginProcessor {
            manager: Arc::new(PluginManager::open(&temp.path().join("plugin_store")).unwrap()),
            cwd: temp.path().to_path_buf(),
            credentials_path: temp.path().join("credentials.json"),
            credential_mode: kcoder_config::CredentialStoreMode::File,
            write_gate: Arc::new(Mutex::new(())),
            cancellation: Default::default(),
            install_operations: Default::default(),
        };
        let gate = processor.write_gate.lock().await;
        let worker = processor.clone();
        let source_copy = source.clone();
        let task = tokio::spawn(async move {
            worker
                .process(
                    json!(1),
                    method::PLUGIN_INSTALL,
                    json!({"path":source_copy,"installAttemptId":"queued-attempt"}),
                )
                .await
        });
        tokio::task::yield_now().await;
        let response = processor
            .process(
                json!(2),
                method::PLUGIN_CANCEL_INSTALL,
                json!({"installAttemptId":"queued-attempt"}),
            )
            .await;
        assert_eq!(response["result"]["cancellationRequested"], true);
        let finished = tokio::time::timeout(std::time::Duration::from_secs(1), task)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(finished["error"]["data"]["kind"], "cancelled");
        drop(gate);
        let finished = processor
            .process(
                json!(3),
                method::PLUGIN_INSTALL,
                json!({"path":source,"installAttemptId":"next-attempt"}),
            )
            .await;
        assert!(
            finished.get("result").is_some(),
            "next install must remain usable"
        );
        let response = processor
            .process(
                json!(4),
                method::PLUGIN_CANCEL_INSTALL,
                json!({"installAttemptId":"next-attempt"}),
            )
            .await;
        assert_eq!(response["result"]["cancellationRequested"], false);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn processor_cancellation_stops_install_without_publishing_state() {
        let temp = TempDir::new().unwrap();
        let source = temp.path().join("source");
        std::fs::create_dir_all(source.join(".codex-plugin")).unwrap();
        std::fs::write(
            source.join(".codex-plugin/plugin.json"),
            r#"{"name":"cancel-demo","version":"1.0.0"}"#,
        )
        .unwrap();
        for index in 0..32 {
            let file = std::fs::File::create(source.join(format!("payload-{index}"))).unwrap();
            file.set_len(1024 * 1024).unwrap();
        }
        let processor = PluginProcessor {
            manager: Arc::new(PluginManager::open(&temp.path().join("plugin_store")).unwrap()),
            cwd: temp.path().to_path_buf(),
            credentials_path: temp.path().join("credentials.json"),
            credential_mode: kcoder_config::CredentialStoreMode::File,
            write_gate: Arc::new(Mutex::new(())),
            cancellation: kcoder_plugins::PluginCancellationToken::default(),
            install_operations: Default::default(),
        };
        let task_processor = processor.clone();
        let task = tokio::spawn(async move {
            task_processor
                .process(json!(1), method::PLUGIN_INSTALL, json!({"path": source}))
                .await
        });
        tokio::task::yield_now().await;
        processor.cancel();

        let response = task.await.unwrap();

        assert_eq!(response["error"]["data"]["kind"], "cancelled");
        assert!(
            processor
                .manager
                .store()
                .installed_plugins()
                .unwrap()
                .is_empty()
        );
    }

    #[tokio::test]
    async fn processor_rejects_remote_hosted_marketplace_explicitly() {
        let temp = TempDir::new().unwrap();
        let processor = PluginProcessor {
            manager: Arc::new(PluginManager::open(&temp.path().join("plugin_store")).unwrap()),
            cwd: temp.path().to_path_buf(),
            credentials_path: temp.path().join("credentials.json"),
            credential_mode: kcoder_config::CredentialStoreMode::File,
            write_gate: Arc::new(Mutex::new(())),
            cancellation: kcoder_plugins::PluginCancellationToken::default(),
            install_operations: Default::default(),
        };

        let response = processor
            .process(
                json!(1),
                method::MARKETPLACE_ADD,
                json!({"source": "http://example.invalid/hosted"}),
            )
            .await;

        assert_eq!(
            response["error"]["data"]["kind"],
            "unsupported_remote_marketplace"
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn processor_serializes_concurrent_plugin_store_writes() {
        let temp = TempDir::new().unwrap();
        let source = temp.path().join("source");
        std::fs::create_dir_all(source.join(".codex-plugin")).unwrap();
        std::fs::write(
            source.join(".codex-plugin/plugin.json"),
            r#"{"name":"serialized-demo","version":"1.0.0"}"#,
        )
        .unwrap();
        let processor = PluginProcessor {
            manager: Arc::new(PluginManager::open(&temp.path().join("plugin_store")).unwrap()),
            cwd: temp.path().to_path_buf(),
            credentials_path: temp.path().join("credentials.json"),
            credential_mode: kcoder_config::CredentialStoreMode::File,
            write_gate: Arc::new(Mutex::new(())),
            cancellation: kcoder_plugins::PluginCancellationToken::default(),
            install_operations: Default::default(),
        };

        let first = processor.process(json!(1), method::PLUGIN_INSTALL, json!({"path": source}));
        let second = processor.process(json!(2), method::PLUGIN_INSTALL, json!({"path": source}));
        let (first, second) = tokio::join!(first, second);
        let mut generations = [
            first["result"]["generation"].as_u64().unwrap(),
            second["result"]["generation"].as_u64().unwrap(),
        ];
        generations.sort_unstable();

        assert_eq!(generations, [1, 2]);
        assert_eq!(processor.manager.store().generation().unwrap(), 2);
        assert_eq!(
            processor.manager.store().installed_plugins().unwrap().len(),
            1
        );
    }
}
