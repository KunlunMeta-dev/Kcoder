//! Retire only an original local Studio host with one recoverable standalone conversation.
use super::*;
use native_component_parent::NativeComponentParentAuthority;

pub(super) struct GatewayOwner {
    parent: Arc<dyn NativeComponentParentAuthority>,
    input_quiet: Box<dyn Fn() -> bool + Send + Sync>,
    #[cfg(target_os = "linux")]
    parent_process: std::os::fd::OwnedFd,
}

impl std::fmt::Debug for GatewayOwner {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("GatewayOwner { original_local_parent }")
    }
}

impl GatewayOwner {
    pub(super) fn capture(
        parent: Arc<dyn NativeComponentParentAuthority>,
        input_quiet: impl Fn() -> bool + Send + Sync + 'static,
    ) -> Result<Self> {
        ensure!(
            matches!(
                parent.administrative_workspace_binding()?.1,
                kcoder_app_protocol::RetentionPrincipalV1::LocalOs
            ),
            "local parent required"
        );
        #[cfg(target_os = "linux")]
        let parent_process = {
            use std::os::fd::FromRawFd;
            let pid = unsafe { libc::getppid() };
            ensure!(pid > 1, "parent unavailable");
            let raw = unsafe { libc::syscall(libc::SYS_pidfd_open, pid, 0) };
            ensure!(raw >= 0, "parent unavailable");
            // SAFETY: pidfd_open returned a fresh descriptor owned by this process.
            let held = unsafe { std::os::fd::OwnedFd::from_raw_fd(raw as i32) };
            ensure!(unsafe { libc::getppid() } == pid, "parent changed");
            held
        };
        Ok(Self {
            parent,
            input_quiet: Box::new(input_quiet),
            #[cfg(target_os = "linux")]
            parent_process,
        })
    }

    fn verify(&self, state: &ConnectionState, workspace: &QueryEngine) -> Result<()> {
        ensure!(
            state.initialized
                && state.direct_task_stdio
                && !state.client_transport_only
                && !state.native_source_dispatch
                && state.native_source_accepted.is_none()
                && state.request_origin == request_origin::RequestOrigin::ClientFrame
                && !state.input_ended.is_cancelled()
                && (self.input_quiet)(),
            "owner unavailable"
        );
        #[cfg(target_os = "linux")]
        {
            use std::os::fd::AsRawFd;
            let mut poll = libc::pollfd {
                fd: self.parent_process.as_raw_fd(),
                events: libc::POLLIN,
                revents: 0,
            };
            // SAFETY: poll receives one live descriptor and writable event storage.
            ensure!(unsafe { libc::poll(&mut poll, 1, 0) } == 0, "parent ended");
        }
        let native = state
            .integration_context
            .as_ref()
            .context("missing context")?;
        ensure!(
            native.scope().organization_id.is_none(),
            "personal scope required"
        );
        native.verify()?;
        let root = kcoder_config::PrivateDirectory::open_existing(native.workspace_path()?)?;
        self.parent
            .verify_native_component_roots(native.profile()?, &root)?;
        state
            .integration_connectivity_resources
            .as_ref()
            .context("missing component")?
            .verify_context(native)?;
        let enabled = workspace
            .settings
            .try_read()
            .map_err(|_| anyhow::anyhow!("settings busy"))?
            .integrations
            .connectivity
            .enabled;
        ensure!(
            enabled == state.native_scope_host.is_some(),
            "component owner changed"
        );
        if let Some(scope) = &state.native_scope_host {
            ensure!(scope.gateway_transport_open()?, "gateway required");
            scope.verify()?;
            self.parent
                .verify_native_component_roots(scope.native().profile()?, &root)?;
        }
        Ok(())
    }
}

pub(super) async fn retire(
    state: &ConnectionState,
    threads: &ThreadManager,
    workspace: &QueryEngine,
    automations: &mut project_automations::ProjectAutomations,
) -> Result<String, &'static str> {
    const HOST: &str = "persistentHost";
    const BUSY: &str = "resources";
    let owner = state.standalone_idle.as_ref().ok_or(HOST)?;
    owner.verify(state, workspace).map_err(|_| HOST)?;
    if !state.standalone_transport_quiet
        || !state.deferred_user_turns.is_empty()
        || state.ready_user_turn.is_some()
        || !state.deferred_thread_resumes.is_empty()
        || state.ready_thread_resume.is_some()
        || !state.desktop_recovery_tasks.is_empty()
        || !state.desktop_recovery_ready.is_empty()
        || state.private_desktop_recovery.is_some()
        || state.native_remote_host_client.is_some()
        || !state
            .mcp_app_pending_approvals
            .try_lock()
            .is_ok_and(|pending| pending.is_empty())
        || !state
            .mcp_app_pending_questions
            .try_lock()
            .is_ok_and(|pending| pending.is_empty())
    {
        return Err(BUSY);
    }
    #[cfg(target_os = "linux")]
    if !state.native_interrupts.standalone_quiet() || state.native_acp_receiver_binding.is_some() {
        return Err(BUSY);
    }
    let main = state
        .native_scope_host
        .as_ref()
        .map(|scope| {
            scope
                .reserve_standalone_idle()
                .map_err(|_| HOST)?
                .ok_or(HOST)
        })
        .transpose()?;
    let reservation = threads.try_reserve_workspace_idle_with_reason(workspace)?;
    let id = thread_metadata::standalone_chat_owner(workspace).map_err(|_| HOST)?;
    threads.checkpoint_standalone(&id).await.map_err(|_| BUSY)?;
    if thread_metadata::standalone_chat_owner(workspace).map_err(|_| HOST)? != id {
        return Err(HOST);
    }
    let peer = threads
        .observe_cold_idle()
        .await
        .map_err(|_| "peer_wake_observation")?;
    if !peer.standalone_quiet() {
        return Err("peer_wake_handoff");
    }
    let gate = state
        .integration_runtime
        .as_ref()
        .and_then(|runtime| runtime.reserve_unused())
        .ok_or(BUSY)?;
    owner.verify(state, workspace).map_err(|_| HOST)?;
    let _automation = automations.reserve_standalone_idle().ok_or("automations")?;
    peer.commit(|| {
        reservation.commit();
        gate.commit();
        if let Some(main) = main {
            main.commit();
        }
    })
    .map_err(|_| "peer_wake_observation")?;
    Ok(id)
}
