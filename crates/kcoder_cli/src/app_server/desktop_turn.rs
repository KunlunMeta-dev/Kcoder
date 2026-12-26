//! Turn-scoped composition of desktop tools. Called after the host has obtained
//! a DesktopSession; never installs tools globally or into subagent registries.
use anyhow::{Context, Result};
use kcoder_computer_use::session::DesktopSession;
use kcoder_engine::{DesktopTurnGuard, QueryEngine};
use kcoder_mcp::desktop_startup_timing::DesktopStartupPhase;
use kcoder_mcp::model::McpToolDefinition;
use std::sync::Arc;

pub(super) struct DesktopLaunch {
    pub factory: super::AppServerEngineFactory,
    pub prewarm: super::desktop_prewarm::DesktopPrewarm,
}

/// Keep alive for the foreground turn; finish must be awaited before reporting
/// the turn terminal. Drop is an abort fallback and does not prove cleanup.
pub(super) struct DesktopTurn {
    engine: QueryEngine,
    binding: Option<DesktopTurnGuard>,
    session: Arc<DesktopSession>,
    finished: bool,
    policy_watch: Option<tokio::task::JoinHandle<()>>,
    temporary: Option<kcoder_config::PrivateTempDir>,
    host: Option<Arc<kcoder_mcp::desktop_host::LocalDesktopHost>>,
    grant: Option<Arc<std::sync::Mutex<super::desktop_recovery::DesktopGrantState>>>,
}
enum DesktopPolicy {
    Allowed {
        manager: Arc<kcoder_plugins::PluginManager>,
        generation: u64,
    },
    Denied(&'static str),
}

impl DesktopTurn {
    pub(super) async fn prepare(
        engine: &QueryEngine,
        owner: kcoder_types::computer_use::DesktopOwner,
        launch: &DesktopLaunch,
        grant: Arc<std::sync::Mutex<super::desktop_recovery::DesktopGrantState>>,
        recovery: Option<&super::desktop_recovery::RecoveryTicket>,
        session_continuation: bool,
        conversation_authorization: bool,
    ) -> Result<Self> {
        if session_continuation {
            grant
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .validate_session_continuation(&owner)?;
        }
        let identity = engine.state.current_history_attempt_identity();
        let attempt_id = identity
            .as_ref()
            .map(|identity| identity.attempt_id.as_str());
        let waiting = DesktopStartupPhase::begin("prewarm_wait", attempt_id);
        let candidate = launch.prewarm.claim().await;
        waiting.finish(true);
        let configuration = launch.factory.clone();
        let cwd = engine.state.cwd().to_path_buf();
        let task_cwd = cwd.clone();
        let task_profile = engine
            .settings_persistence_path()
            .and_then(|path| path.parent().map(std::path::Path::to_path_buf));
        let phase = DesktopStartupPhase::begin("desktop_policy", attempt_id);
        let prepared = tokio::task::spawn_blocking(move || -> Result<DesktopPolicy> {
            let settings = configuration.current_settings()?;
            if !kcoder_plugins::computer_use_policy_allows(&settings.plugins) {
                return Ok(DesktopPolicy::Denied(
                    "Computer Use plugin is disabled or not installed",
                ));
            }
            if kcoder_plugins::computer_use_requires_explicit_enable(
                &settings.plugins,
                &settings.mcp_servers,
            ) {
                return Ok(DesktopPolicy::Denied(
                    "Windows-MCP is already configured; explicitly choose the built-in plugin before starting desktop control",
                ));
            }
            let paths = configuration.profile_paths()?;
            let task_profile = task_profile.context("Desktop task profile unavailable")?;
            if paths.config_dir != task_profile {
                return Ok(DesktopPolicy::Denied("Desktop task profile changed"));
            }
            let manager = Arc::new(kcoder_plugins::PluginManager::open_for_profile(
                &task_cwd,
                &paths.config_dir,
                settings.plugins.clone(),
            )?);
            let Some(generation) = manager.computer_use_policy_generation(&task_cwd)? else {
                return Ok(DesktopPolicy::Denied(
                    "Computer Use plugin is disabled or not installed",
                ));
            };
            Ok(DesktopPolicy::Allowed { manager, generation })
        })
        .await
        .map_err(anyhow::Error::from)
        .and_then(std::convert::identity);
        phase.finish(matches!(prepared, Ok(DesktopPolicy::Allowed { .. })));
        let (manager, policy_generation) = match prepared? {
            DesktopPolicy::Allowed {
                manager,
                generation,
            } => (manager, generation),
            DesktopPolicy::Denied(reason) => {
                return Err(grant
                    .lock()
                    .unwrap_or_else(|error| error.into_inner())
                    .reject_desktop_policy(&owner, anyhow::anyhow!(reason), session_continuation));
            }
        };
        {
            let mut authorization = grant.lock().unwrap_or_else(|error| error.into_inner());
            if session_continuation {
                authorization.check_session_policy_generation(&owner, policy_generation)?;
            } else if recovery.is_some() {
                authorization.check_policy_generation(policy_generation)?;
            } else {
                authorization.capture_policy_generation(policy_generation);
            }
        }
        // Verify package and temporary-directory readiness before recording a
        // control receipt. These checks cannot start a desktop-capable process.
        let phase = DesktopStartupPhase::begin("runtime_verification", attempt_id);
        let runtime = Self::verify_packaged_runtime().await;
        phase.finish(runtime.is_ok());
        let runtime = runtime?;
        let (warm, temporary) = match candidate {
            Some(candidate) if candidate.worker.matches(&runtime) => {
                (Some(candidate.worker), candidate.temporary)
            }
            _ => (
                None,
                kcoder_config::create_private_temp_dir("kcoder-desktop-worker")?,
            ),
        };
        let generation = grant
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .begin_turn_with_session(
                &owner,
                recovery,
                session_continuation,
                conversation_authorization,
            )?;
        let mut turn =
            Self::start_local_authorized(engine, &runtime, temporary.path(), owner.clone(), warm)
                .await?;
        if runtime.prewarm_inventory().is_some() {
            launch.prewarm.schedule(&launch.factory, false);
        }
        let host = turn
            .host
            .as_ref()
            .context("Desktop host was not retained")?
            .clone();
        let attached = grant
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .attach_host(&owner, generation, host.clone());
        if let Err(error) = attached {
            host.stop().await?;
            return Err(error);
        }
        if recovery.is_some() || session_continuation {
            turn.session.require_current_observation();
        }
        if recovery.is_some() {
            // Recovery restores observation only. Failed input is never exposed
            // to the model as an executable action in this control turn.
            let definitions = host
                .tools
                .iter()
                .filter(|definition| {
                    matches!(
                        definition.name.as_str(),
                        "Snapshot" | "Screenshot" | "DisplayInventory"
                    )
                })
                .cloned()
                .collect();
            turn.binding.take();
            let mut observed = Self::attach(engine, turn.session.clone(), definitions)?;
            observed.host = turn.host.take();
            turn.finished = true;
            turn = observed;
        }
        turn.grant = Some(grant.clone());
        turn.temporary = Some(temporary);
        let session = turn.session.clone();
        let revoker = turn.binding.as_ref().unwrap().revoker();
        turn.policy_watch = Some(tokio::spawn(async move {
            let mut interval = tokio::time::interval(std::time::Duration::from_millis(500));
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                interval.tick().await;
                let manager = manager.clone();
                let cwd = cwd.clone();
                let enabled = tokio::task::spawn_blocking(move || {
                    manager.computer_use_policy_generation(&cwd)
                })
                .await
                .map_err(anyhow::Error::from)
                .and_then(std::convert::identity);
                let valid = grant
                    .lock()
                    .unwrap_or_else(|error| error.into_inner())
                    .keep_worker_for_policy(&owner, generation, enabled);
                if !valid {
                    revoker.revoke();
                    // The owned host can release its worker even when the client pipe is broken.
                    let result = host.stop().await;
                    grant
                        .lock()
                        .unwrap_or_else(|error| error.into_inner())
                        .confirm_cleanup_for_session(
                            &session,
                            if result.is_ok() {
                                kcoder_app_protocol::ComputerUseCleanupState::Confirmed
                            } else {
                                kcoder_app_protocol::ComputerUseCleanupState::Failed
                            },
                            true,
                        );
                    if let Err(error) = result {
                        tracing::warn!(?error, "desktop plugin revocation cleanup failed");
                    }
                    break;
                }
            }
        }));
        Ok(turn)
    }

    async fn verify_packaged_runtime() -> Result<kcoder_computer_use::runtime::VerifiedRuntime> {
        let executable = std::env::current_exe()?;
        let started = std::time::Instant::now();
        let runtime = tokio::task::spawn_blocking(move || {
            kcoder_computer_use::packaged::installed_runtime(&executable)
        })
        .await??;
        tracing::info!(
            elapsed_ms = started.elapsed().as_millis() as u64,
            "desktop runtime verification completed"
        );
        Ok(runtime)
    }

    pub(super) async fn start_local_authorized(
        engine: &QueryEngine,
        runtime: &kcoder_computer_use::runtime::VerifiedRuntime,
        temporary_directory: &std::path::Path,
        owner: kcoder_types::computer_use::DesktopOwner,
        warm: Option<kcoder_mcp::desktop_prewarm::PreparedDesktop>,
    ) -> Result<Self> {
        anyhow::ensure!(
            owner.thread_id == engine.session_id(),
            "desktop request belongs to a different thread"
        );
        let host = kcoder_mcp::desktop_host::LocalDesktopHost::start_authorized_with_prewarm(
            runtime,
            temporary_directory,
            owner,
            warm,
        )
        .await?;
        match Self::attach(engine, host.session.clone(), host.tools.clone()) {
            Ok(mut turn) => {
                turn.host = Some(Arc::new(host));
                Ok(turn)
            }
            Err(error) => {
                host.stop().await?;
                Err(error)
            }
        }
    }

    pub(super) fn attach(
        engine: &QueryEngine,
        session: Arc<DesktopSession>,
        definitions: Vec<McpToolDefinition>,
    ) -> Result<Self> {
        let (scoped, binding) =
            super::desktop_attachment::attach(engine, session.clone(), definitions)?;
        Ok(Self {
            engine: scoped,
            binding: Some(binding),
            session,
            finished: false,
            policy_watch: None,
            temporary: None,
            host: None,
            grant: None,
        })
    }
    pub(super) fn engine(&self) -> &QueryEngine {
        &self.engine
    }
    pub(super) fn subscribe_state(
        &self,
    ) -> tokio::sync::watch::Receiver<kcoder_types::computer_use::DesktopSessionState> {
        self.session.subscribe_state()
    }
    pub(super) fn grant(
        &self,
    ) -> Option<Arc<std::sync::Mutex<super::desktop_recovery::DesktopGrantState>>> {
        self.grant.clone()
    }
    pub(super) fn subscribe_diagnostics(
        &self,
    ) -> tokio::sync::watch::Receiver<Option<kcoder_computer_use::session::OperationDiagnostic>>
    {
        self.session.subscribe_diagnostics()
    }
    pub(super) async fn finish(mut self) -> Result<()> {
        // Revoke already-issued contexts before waiting for OS cleanup.
        if let Some(watch) = self.policy_watch.take() {
            watch.abort();
        }
        self.binding.take();
        if let Some(grant) = self.grant.as_ref() {
            grant
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .expire_per_turn_grant(&self.session.owner().turn_id);
        }
        let result = if let Some(host) = self.host.as_ref() {
            host.stop().await
        } else {
            self.session
                .stop()
                .await
                .map_err(|error| anyhow::anyhow!("desktop cleanup failed: {error:?}"))
        };
        if let Some(grant) = self.grant.as_ref() {
            grant
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .confirm_cleanup_for_session(
                    &self.session,
                    if result.is_ok() {
                        kcoder_app_protocol::ComputerUseCleanupState::Confirmed
                    } else {
                        kcoder_app_protocol::ComputerUseCleanupState::Failed
                    },
                    true,
                );
        }
        self.finished = true;
        result
    }
}
impl Drop for DesktopTurn {
    fn drop(&mut self) {
        if let Some(watch) = self.policy_watch.take() {
            watch.abort();
        }
        self.binding.take();
        if !self.finished {
            let session = self.session.clone();
            let temporary = self.temporary.take();
            let host = self.host.take();
            let grant = self.grant.take();
            if let Some(grant) = grant.as_ref() {
                grant
                    .lock()
                    .unwrap_or_else(|error| error.into_inner())
                    .expire_per_turn_grant(&session.owner().turn_id);
            }

            if let Ok(runtime) = tokio::runtime::Handle::try_current() {
                runtime.spawn(async move {
                    let result = if let Some(host) = host {
                        host.stop().await
                    } else {
                        session
                            .stop()
                            .await
                            .map_err(|error| anyhow::anyhow!("desktop cleanup failed: {error:?}"))
                    };
                    if let Some(grant) = grant {
                        grant
                            .lock()
                            .unwrap_or_else(|error| error.into_inner())
                            .confirm_cleanup_for_session(
                                &session,
                                if result.is_ok() {
                                    kcoder_app_protocol::ComputerUseCleanupState::Confirmed
                                } else {
                                    kcoder_app_protocol::ComputerUseCleanupState::Failed
                                },
                                true,
                            );
                    }
                    drop(temporary);
                });
            }
        }
    }
}
