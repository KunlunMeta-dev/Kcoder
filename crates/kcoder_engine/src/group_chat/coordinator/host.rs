//! Private session owner for the room driver. RPC and Native admission sit above it.
use super::{
    GroupCommandError, GroupCoordinator, GroupDriverError, GroupDriverStep, GroupRecovery,
    GroupRecoveryStep, GroupRoomCommand, GroupRoomDriver, GroupSendOutcome,
};
use crate::{QueryEngine, group_chat::machine::GroupProgressionTrigger};
use kcoder_state::group_chat::{
    GroupAppendOutcome, GroupBallotCoordinator, GroupEventLog, GroupProjection,
    GroupProjectionWriter, GroupReconciliation, GroupSessionLease, GroupWorkspaceLease,
};
use kcoder_types::group_chat::{
    GroupCallCancelReason, GroupEvent, GroupMemberId, GroupPhase, GroupRoomConfiguration,
    GroupRoomId, UserMessage,
};
use std::{path::Path, sync::Arc, time::Duration};
use tokio::time::Instant;

const DETACH_GRACE: Duration = Duration::from_secs(30);
const MAX_RECOVERY_STEPS: usize = 256;

#[derive(Debug, thiserror::Error)]
pub enum GroupHostError {
    #[error("group session ownership or history verification failed")]
    Ownership(#[from] anyhow::Error),
    #[error(transparent)]
    Command(#[from] GroupCommandError),
    #[error(transparent)]
    Driver(#[from] GroupDriverError),
    #[error("invalid group configuration: {0}")]
    InvalidConfiguration(&'static str),
    #[error("the group requires append reconciliation before it can open")]
    UnconfirmedAppend,
    #[error("group recovery did not complete within the host work limit")]
    RecoveryLimit,
}

/// Holds the same exclusive lease as ordinary session retention and deletion.
/// Creation takes an already materialized normal task. A reopened host runs
/// recovery before exposing any command or worker dispatch.
pub struct GroupRoomHost {
    driver: GroupRoomDriver,
    lease: Arc<GroupSessionLease>,
    detached_at: Option<Instant>,
}

impl GroupRoomHost {
    /// Create a new group on an already admitted, materialized empty task.
    /// An interrupted creation is not automatically repeated against its files.
    pub fn create(
        history: &Path,
        configuration: GroupRoomConfiguration,
        at_ms: u64,
    ) -> Result<Self, GroupHostError> {
        configuration
            .validate_shape()
            .map_err(GroupHostError::InvalidConfiguration)?;
        let room = configuration.room_id.clone();
        let mut lease = GroupSessionLease::acquire_for_creation(history, room.clone())?;
        let log =
            GroupEventLog::create(lease.session_directory()).map_err(GroupCommandError::from)?;
        lease.bind_new_group()?;
        let mut writer = GroupProjectionWriter::new(log, room.clone());
        let append = writer
            .append(0, at_ms, GroupEvent::RoomCreated(configuration))
            .map_err(GroupCommandError::from)?;
        if !matches!(append, GroupAppendOutcome::Committed(_)) {
            return Err(GroupHostError::UnconfirmedAppend);
        }
        let ballots = GroupBallotCoordinator::create(lease.session_directory(), room)
            .map_err(GroupCommandError::Ballot)?;
        Self::bind(GroupCoordinator::new(writer), ballots, lease)
    }

    /// Acquire the original owner identity before inspecting and settling any
    /// unfinished work. The old process cannot still hold a workspace closure
    /// with this lease while a successor successfully acquires it.
    pub fn reopen(history: &Path, room: GroupRoomId, at_ms: u64) -> Result<Self, GroupHostError> {
        Self::reopen_with_owner(history, room, at_ms, None)
    }

    pub fn reopen_workspace_owned(
        history: &Path,
        room: GroupRoomId,
        at_ms: u64,
        workspace_owner: GroupWorkspaceLease,
    ) -> Result<Self, GroupHostError> {
        Self::reopen_with_owner(history, room, at_ms, Some(workspace_owner))
    }

    fn reopen_with_owner(
        history: &Path,
        room: GroupRoomId,
        at_ms: u64,
        workspace_owner: Option<GroupWorkspaceLease>,
    ) -> Result<Self, GroupHostError> {
        let lease = GroupSessionLease::acquire_existing(history, room)?;
        Self::recover_owned_lease(lease, at_ms, workspace_owner)
    }

    /// Reconcile the exact held lease carried by a terminal deletion check.
    pub fn recover_for_terminal_deletion(
        lease: GroupSessionLease,
        at_ms: u64,
        owner: GroupWorkspaceLease,
    ) -> Result<Self, GroupHostError> {
        let terminal = lease.with_confirmed_group(|projection| {
            projection.room().is_some_and(|room| {
                matches!(room.phase, GroupPhase::Closed | GroupPhase::Finalized)
            })
        })?;
        if !terminal {
            return Err(anyhow::anyhow!("group deletion recovery requires a terminal room").into());
        }
        Self::recover_owned_lease(lease, at_ms, Some(owner))
    }

    fn recover_owned_lease(
        mut lease: GroupSessionLease,
        at_ms: u64,
        workspace_owner: Option<GroupWorkspaceLease>,
    ) -> Result<Self, GroupHostError> {
        let room = lease.room_id().clone();
        if let Some(workspace_owner) = workspace_owner {
            lease.attach_workspace_owner(workspace_owner)?;
        }
        let log = GroupEventLog::open_existing(lease.session_directory())
            .map_err(GroupCommandError::from)?;
        let coordinator = GroupCoordinator::new(GroupProjectionWriter::new(log, room.clone()));
        let mut recovery = GroupRecovery::after_host_exit(coordinator);
        for _ in 0..MAX_RECOVERY_STEPS {
            lease.verify()?;
            match recovery.step(at_ms)? {
                GroupRecoveryStep::Ready => {
                    let ballots =
                        GroupBallotCoordinator::open_existing(lease.session_directory(), room)
                            .map_err(GroupCommandError::Ballot)?;
                    return Self::bind(recovery.finish()?, ballots, lease);
                }
                GroupRecoveryStep::Reconciled(
                    GroupReconciliation::Committed(_) | GroupReconciliation::Absent { .. },
                ) => {}
                GroupRecoveryStep::Append(
                    GroupAppendOutcome::Committed(_)
                    | GroupAppendOutcome::AlreadyCommitted(_)
                    | GroupAppendOutcome::Uncertain(_)
                    | GroupAppendOutcome::IntentUnconfirmed { .. },
                ) => {}
                _ => return Err(GroupHostError::UnconfirmedAppend),
            }
        }
        Err(GroupHostError::RecoveryLimit)
    }

    fn bind(
        coordinator: GroupCoordinator,
        ballots: GroupBallotCoordinator,
        lease: GroupSessionLease,
    ) -> Result<Self, GroupHostError> {
        lease.verify()?;
        let lease = Arc::new(lease);
        let mut driver = GroupRoomDriver::new(coordinator, ballots)?;
        driver.bind_lease(lease.clone());
        Ok(Self {
            driver,
            lease,
            detached_at: None,
        })
    }

    pub fn projection(&self) -> Result<&GroupProjection, GroupHostError> {
        self.lease.verify()?;
        Ok(self.driver.projection())
    }

    /// In-memory wake-up hints from the confirmed projection, never authority to
    /// read or change a room. Actual observations and actions still verify the lease.
    pub(super) fn confirmed_observation_hint(&self) -> (u64, Option<u64>) {
        let projection = self.driver.projection();
        (
            projection.observed_through(),
            projection.room().map(|room| room.phase_generation),
        )
    }

    /// Reconstruct the parent identity for the real member Engines while this
    /// host holds the original session lease.
    pub fn restore_parent_state(&self) -> Result<kcoder_state::AppState, GroupHostError> {
        Ok(self.lease.restore_state()?)
    }

    pub(super) fn verify_runtime_engine(&self, engine: &QueryEngine) -> anyhow::Result<()> {
        self.lease.verify()?;
        let room = self
            .projection()?
            .room()
            .ok_or_else(|| anyhow::anyhow!("group room missing"))?;
        anyhow::ensure!(
            self.lease.has_workspace_owner()
                && engine.cwd == self.lease.workspace()
                && engine.session_id() == room.room_id.as_str()
                && engine.state.session_mode() == kcoder_state::SessionMode::GroupChat
                && engine
                    .state
                    .history_path()
                    .is_some_and(|history| self.lease.matches_history(&history))
                && engine.native_tool_authorization.is_some()
                && engine.validated_model_request_binding()?.is_some(),
            "group runtime requires the original workspace and Native room engine"
        );
        Ok(())
    }

    /// Open the original personal-account ledger under the room's private
    /// storage. The host owns the live Native identity verifier.
    pub fn personal_model_meter(
        &self,
        scope: &kcoder_types::integrations::core::IntegrationScope,
        verify_native: impl Fn() -> anyhow::Result<()> + Send + Sync + 'static,
    ) -> Result<Arc<dyn crate::native_model_requests::NativeModelRequestObserver>, GroupHostError>
    {
        Ok(crate::group_chat::personal_budget::open(
            &self.lease,
            self.projection()?,
            scope,
            verify_native,
        )?)
    }

    pub fn command(
        &mut self,
        expected: u64,
        at_ms: u64,
        command: GroupRoomCommand,
    ) -> Result<GroupAppendOutcome, GroupHostError> {
        self.lease.verify()?;
        Ok(self.driver.command(expected, at_ms, command)?)
    }

    pub fn send(
        &mut self,
        expected: u64,
        at_ms: u64,
        message: UserMessage,
    ) -> Result<GroupSendOutcome, GroupHostError> {
        self.lease.verify()?;
        Ok(self.driver.send(expected, at_ms, message)?)
    }

    pub fn ask(
        &mut self,
        expected: u64,
        at_ms: u64,
        asked: kcoder_types::group_chat::ConsultAsked,
    ) -> Result<GroupSendOutcome, GroupHostError> {
        self.lease.verify()?;
        Ok(self.driver.ask(expected, at_ms, asked)?)
    }

    pub fn request_progression(
        &mut self,
        expected: u64,
        trigger: GroupProgressionTrigger,
    ) -> Result<(), GroupHostError> {
        self.lease.verify()?;
        Ok(self.driver.request_progression(expected, trigger)?)
    }

    /// Host-reported aggregate presence. Repeated detach notifications do not
    /// extend the grace period. Reattachment does not auto-resume a paused room.
    pub fn set_client_attached(&mut self, attached: bool) -> Result<(), GroupHostError> {
        self.lease.verify()?;
        if attached {
            self.detached_at = None;
        } else {
            self.detached_at.get_or_insert_with(Instant::now);
        }
        self.driver
            .set_detach_deadline(self.detached_at.map(|at| at + DETACH_GRACE));
        Ok(())
    }

    pub fn report_typing(&mut self) -> Result<(), GroupHostError> {
        self.lease.verify()?;
        self.driver.report_typing();
        Ok(())
    }

    pub fn step<'a>(
        &mut self,
        at_ms: u64,
        engine: impl Fn(&GroupMemberId) -> Option<&'a QueryEngine>,
    ) -> Result<GroupDriverStep, GroupHostError> {
        Ok(self.driver.step(at_ms, engine)?)
    }

    pub async fn wait(&mut self, wake_at: Option<Instant>) -> Result<(), GroupHostError> {
        self.lease.verify()?;
        self.driver.wait(wake_at).await;
        Ok(())
    }

    /// Pause, drain and settle the owned workers before releasing the lease.
    /// On storage failure the next owner must recover the unresolved rows.
    pub async fn shutdown(mut self, at_ms: u64) -> Result<(), GroupHostError> {
        self.drain_shutdown(at_ms).await
    }

    pub(super) async fn drain_shutdown(&mut self, at_ms: u64) -> Result<(), GroupHostError> {
        self.driver.begin_shutdown();
        let pause = self.driver.step(at_ms, |_| None);
        self.driver
            .drain_workers(GroupCallCancelReason::RoomPaused)
            .await;
        let _ = pause?;
        for _ in 0..MAX_RECOVERY_STEPS {
            if let GroupDriverStep::Idle { .. } = self.driver.step(at_ms, |_| None)? {
                return Ok(());
            }
        }
        Err(GroupHostError::RecoveryLimit)
    }
}
