//! Compose the authenticated recovery process before the worker may inject input.
use anyhow::Result;
use kcoder_computer_use::{
    recovery_bootstrap::RecoveryBootstrap, windows_pipe::PipeEndpoint,
    windows_recovery_client::PreparedRecovery, windows_recovery_task,
};
use std::{ffi::OsStr, future::Future};
use tokio::net::windows::named_pipe::NamedPipeServer;

struct PendingTask {
    pipe: String,
    armed: bool,
}
impl Drop for PendingTask {
    fn drop(&mut self) {
        if self.armed
            && let Ok(runtime) = tokio::runtime::Handle::try_current()
        {
            let pipe = self.pipe.clone();
            // No worker has been authorized at this stage. Do not leave an
            // inert registration after ordinary preparation cancellation.
            runtime.spawn(async move {
                let _ = windows_recovery_task::unregister(&pipe).await;
            });
        }
    }
}

pub async fn prepare(input_tag: u32) -> Result<PreparedRecovery<NamedPipeServer>> {
    let endpoint = PipeEndpoint::create()?;
    let bootstrap = RecoveryBootstrap::new(endpoint.name().into(), std::process::id())?;
    let temporary = kcoder_config::create_private_temp_dir("kcoder-desktop-recovery")?;
    let directory = kcoder_config::PrivateDirectory::open_existing(temporary.path())?;
    directory.atomic_replace(
        OsStr::new("recovery-bootstrap.json"),
        &bootstrap.encode_private()?,
    )?;
    let mut pending = PendingTask {
        pipe: bootstrap.pipe().into(),
        armed: true,
    };
    let executable = std::env::current_exe()?;
    let bootstrap_path = temporary.path().join("recovery-bootstrap.json");
    let prepared = wait_for_recovery_start(
        windows_recovery_task::start(&executable, &bootstrap_path, bootstrap.pipe()),
        async {
            let (pipe, peer) = endpoint.accept_recovery(&bootstrap).await?;
            PreparedRecovery::observe(pipe, peer, input_tag).await
        },
    )
    .await?;
    // Observing proves the child consumed the bootstrap and started its input
    // observer. The private directory is no longer needed; the child unregisters
    // its task after channel loss or acknowledged cleanup.
    pending.armed = false;
    Ok(prepared)
}

async fn wait_for_recovery_start<T>(
    launch: impl Future<Output = Result<()>>,
    observe: impl Future<Output = Result<T>>,
) -> Result<T> {
    // The recovery child can authenticate before the Task Scheduler launcher
    // has exited. The worker still waits for both receipts.
    tokio::pin!(launch, observe);
    tokio::select! {
        launched = &mut launch => {
            launched?;
            observe.await
        }
        observed = &mut observe => {
            // If observation failed, let the launcher settle registration
            // before the caller's owned cleanup runs.
            launch.await?;
            observed
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{future::pending, time::Duration};
    use tokio::sync::oneshot;

    #[tokio::test]
    async fn observation_can_finish_while_launcher_is_still_running() {
        let (connected_tx, connected_rx) = oneshot::channel();
        let prepared = tokio::time::timeout(
            Duration::from_secs(1),
            wait_for_recovery_start(async { Ok(connected_rx.await?) }, async {
                connected_tx.send(()).unwrap();
                Ok("authenticated")
            }),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(prepared, "authenticated");
    }

    #[tokio::test]
    async fn launcher_failure_does_not_wait_for_a_connection() {
        let error = tokio::time::timeout(
            Duration::from_secs(1),
            wait_for_recovery_start::<()>(async { anyhow::bail!("launch failed") }, pending()),
        )
        .await
        .unwrap()
        .unwrap_err();
        assert_eq!(error.to_string(), "launch failed");
    }
}
