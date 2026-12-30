use kcoder_plugin_rpc::{PluginProcessor, RuntimeObservation};
use serde_json::Value;
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::Arc,
};
use tokio::sync::OnceCell;
use tokio_util::sync::CancellationToken;

struct Profile {
    cwd: PathBuf,
    settings: kcoder_config::PluginsSettings,
    credentials_path: PathBuf,
    credential_mode: kcoder_config::CredentialStoreMode,
}

/// A connection owns the same processor once its store can be opened.
#[derive(Clone)]
pub(super) struct PluginProcessorHandle {
    profile: Arc<Profile>,
    ready: Arc<OnceCell<PluginProcessor>>,
    cancellation: CancellationToken,
}

impl PluginProcessorHandle {
    pub(super) fn new(
        cwd: &Path,
        settings: kcoder_config::PluginsSettings,
        credentials_path: PathBuf,
        credential_mode: kcoder_config::CredentialStoreMode,
    ) -> Self {
        Self {
            profile: Arc::new(Profile {
                cwd: cwd.to_path_buf(),
                settings,
                credentials_path,
                credential_mode,
            }),
            ready: Arc::new(OnceCell::new()),
            cancellation: CancellationToken::new(),
        }
    }

    pub(super) fn cancel(&self) {
        self.cancellation.cancel();
        if let Some(processor) = self.ready.get() {
            processor.cancel();
        }
    }

    pub(super) async fn process_observed(
        &self,
        id: Value,
        method: &str,
        params: Value,
        observation: Option<RuntimeObservation>,
    ) -> Value {
        if self.cancellation.is_cancelled() {
            return super::error_response(id, -32000, "Plugin connection has closed");
        }
        let processor = self
            .ready
            .get_or_try_init(|| async {
                let profile = Arc::clone(&self.profile);
                tokio::task::spawn_blocking(move || {
                    PluginProcessor::open_with_profile(
                        &profile.cwd,
                        profile.settings.clone(),
                        profile.credentials_path.clone(),
                        profile.credential_mode,
                    )
                })
                .await?
            })
            .await;
        match processor {
            Ok(processor) if self.cancellation.is_cancelled() => {
                processor.cancel();
                super::error_response(id, -32000, "Plugin connection has closed")
            }
            Ok(processor) => {
                processor
                    .process_observed(id, method, params, observation)
                    .await
            }
            Err(error) => super::error_response(id, -32000, &format!("{error:#}")),
        }
    }
}

pub(super) fn capture(
    engine: &kcoder_engine::QueryEngine,
    plugin: &str,
    factory: &super::engine_factory::AppServerEngineFactory,
) -> RuntimeObservation {
    let registry = engine.observable_mcp_tools();
    let mut tools = BTreeMap::new();
    for name in registry.names() {
        if let Some(kcoder_tools::ToolSource::Plugin {
            plugin: owner,
            server,
            ..
        }) = registry.source(&name)
            && owner == plugin
        {
            *tools.entry(server.clone()).or_insert(0) += 1;
        }
    }
    let hooks = engine
        .hook_registry()
        .settings_hooks
        .iter()
        .filter_map(|(event, matcher)| {
            matcher
                .source
                .as_ref()
                .filter(|source| source.id == plugin)
                .map(|_| event.as_str().to_owned())
        })
        .collect();
    let snapshot = engine.plugin_snapshot();
    let attempts = snapshot
        .mcp_configs
        .iter()
        .map(|server| (&server.config, &server.source))
        .filter(|(_, source)| source.plugin_id == plugin)
        .filter_map(|(config, _)| {
            factory
                .mcp_connection_attempt_for_registry(config, &registry)
                .map(|status| (config.name.clone(), status))
        })
        .collect();
    RuntimeObservation {
        thread_id: engine.session_id(),
        generation: engine.plugin_snapshot().generation,
        tools,
        attempts,
        mcp_configs: snapshot
            .mcp_configs
            .iter()
            .map(|server| (&server.config, &server.source))
            .filter(|(_, source)| source.plugin_id == plugin)
            .map(|(config, _)| config.clone())
            .collect(),
        authorizations: BTreeMap::new(),
        skill_paths: engine
            .client_skill_catalog()
            .into_iter()
            .map(|skill| skill.path)
            .collect(),
        hooks,
        hook_observations: engine
            .hook_registry()
            .plugin_observations(plugin)
            .into_iter()
            .map(|observation| (observation.event.as_str().into(), observation))
            .collect(),
        hooks_disabled: engine.hook_registry().disabled,
    }
}
