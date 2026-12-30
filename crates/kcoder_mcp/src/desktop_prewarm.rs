//! One inert, single-use Python interpreter. It cannot accept MCP calls until the
//! normal turn owner binds the desktop Job and attaches the recovery supervisor.
use crate::desktop_startup_timing::DesktopStartupPhase;
use anyhow::{Context, Result, ensure};
use kcoder_computer_use::{
    launch::worker_command, runtime::VerifiedRuntime, windows_process::JobChild,
};
use std::{
    io::Read,
    path::{Path, PathBuf},
    time::Duration,
};

const READY: &[u8] = b"KCODER_MCP_READY_V1\n";

pub struct PreparedDesktop {
    child: JobChild,
    root: PathBuf,
    inventory: String,
}

impl PreparedDesktop {
    pub async fn prepare(runtime: VerifiedRuntime, temporary: &Path) -> Result<Self> {
        let phase = DesktopStartupPhase::begin("mcp_prewarm", None);
        let inventory = runtime
            .prewarm_inventory()
            .context("unsupported desktop prewarm")?
            .to_owned();
        let mut command = worker_command(&runtime, temporary)?;
        command.arg("--kcoder-mcp-prewarm-v1");
        let mut child = JobChild::spawn_preloaded(&command)?;
        // The reader owns only the pipe, never a Job handle. Cancelling this
        // future closes the Job and unblocks the reader even before readiness.
        let mut stdout = child.stdout.take().context("missing desktop stdout")?;
        let mut stderr = child.stderr.take().context("missing desktop stderr")?;
        std::thread::Builder::new()
            .name("desktop-prewarm-log".into())
            .spawn(move || {
                let _ = std::io::copy(&mut stderr, &mut std::io::sink());
            })?;
        let (send, receive) = tokio::sync::oneshot::channel();
        std::thread::Builder::new()
            .name("desktop-prewarm-ready".into())
            .spawn(move || {
                let mut marker = [0u8; READY.len()];
                if stdout.read_exact(&mut marker).is_ok() && marker == READY {
                    let _ = send.send(stdout);
                }
            })?;
        child.stdout = Some(
            tokio::time::timeout(Duration::from_secs(100), receive)
                .await
                .context("desktop prewarm timed out")?
                .context("desktop prewarm not acknowledged")?,
        );
        ensure!(child.is_running()?, "desktop preload exited");
        phase.finish(true);
        Ok(Self {
            child,
            root: runtime.root().to_owned(),
            inventory,
        })
    }

    pub fn matches(&self, runtime: &VerifiedRuntime) -> bool {
        self.root == runtime.root()
            && runtime.prewarm_inventory() == Some(self.inventory.as_str())
            && self.child.is_running().unwrap_or(false)
    }

    pub(crate) fn bind(
        mut self,
        runtime: &VerifiedRuntime,
        reservation: &kcoder_computer_use::windows_exclusive::DesktopReservation,
    ) -> Result<Option<JobChild>> {
        ensure!(
            self.matches(runtime),
            "desktop preload no longer matches this installation"
        );
        if self.child.bind_desktop_job(reservation).is_err() {
            // Some parent Jobs forbid nesting. Fall back only before activation,
            // after independently confirming the entire inert tree has exited.
            self.child.terminate_and_wait(Duration::from_secs(5))?;
            return Ok(None);
        }
        Ok(Some(self.child))
    }
}
