//! The Studio connection owns at most one inert MCP registry. This is never
//! a grant, a desktop reservation or a cache of authorization decisions.
use super::AppServerEngineFactory;
use anyhow::Result;
use kcoder_config::PrivateTempDir;
use kcoder_mcp::desktop_prewarm::PreparedDesktop;
use kcoder_mcp::desktop_prewarm_slot::DesktopPrewarmSlot;
use std::{sync::Arc, time::Duration};

const PROJECT_IDLE_LIMIT: Duration = Duration::from_secs(15 * 60);
const WARMUP_LIMIT: Duration = Duration::from_secs(120);

pub(super) struct Candidate {
    pub worker: PreparedDesktop,
    pub temporary: PrivateTempDir,
}

#[derive(Default, Clone)]
pub(super) struct DesktopPrewarm(Arc<DesktopPrewarmSlot<Candidate>>);

impl std::fmt::Debug for DesktopPrewarm {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("DesktopPrewarm")
    }
}

impl DesktopPrewarm {
    pub(super) fn schedule(&self, factory: &AppServerEngineFactory, startup: bool) {
        let mode = std::env::var("KCODER_STUDIO_DESKTOP_MCP_PREWARM").ok();
        // Only the default local backend keeps one inert registry for the
        // connection lifetime. Other workspaces must not accumulate workers.
        let idle_limit = match mode.as_deref() {
            Some("startup") => None,
            Some("after-use") if !startup => Some(PROJECT_IDLE_LIMIT),
            _ => return,
        };
        let factory = factory.clone();
        self.0.schedule(
            async move {
                match prepare(factory).await {
                    Ok(candidate) => candidate,
                    Err(_) => {
                        tracing::debug!("Desktop prewarm unavailable; use authorized cold startup");
                        None
                    }
                }
            },
            WARMUP_LIMIT,
            idle_limit,
        );
    }

    pub(super) async fn claim(&self) -> Option<Candidate> {
        self.0.claim().await
    }
}

async fn prepare(factory: AppServerEngineFactory) -> Result<Option<Candidate>> {
    let inputs = tokio::task::spawn_blocking(move || -> Result<_> {
        let (settings, profile) = factory.desktop_status_settings()?;
        if !super::computer_use_status::inspect(settings, &profile)?.can_control {
            return Ok(None);
        }
        let executable = std::env::current_exe()?;
        let phase = kcoder_mcp::desktop_startup_timing::DesktopStartupPhase::begin(
            "prewarm_verification",
            None,
        );
        let runtime = kcoder_computer_use::packaged::installed_runtime(&executable);
        phase.finish(runtime.is_ok());
        let runtime = runtime?;
        if runtime.prewarm_inventory().is_none() {
            return Ok(None);
        }
        let temporary =
            kcoder_config::create_private_temp_dir_in(&profile, "kcoder-desktop-worker")?;
        Ok(Some((runtime, temporary)))
    })
    .await??;
    let Some((runtime, temporary)) = inputs else {
        return Ok(None);
    };
    let worker = PreparedDesktop::prepare(runtime, temporary.path()).await?;
    Ok(Some(Candidate { worker, temporary }))
}
