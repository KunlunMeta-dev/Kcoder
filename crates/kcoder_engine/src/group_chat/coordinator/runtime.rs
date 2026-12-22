//! One room owner serializes durable commands and owns all member futures.

use super::{GroupDriverStep, GroupHostError, GroupRoomCommand, GroupRoomHost, GroupSendOutcome};
use crate::{
    QueryEngine,
    group_chat::machine::{GroupProgressionTrigger, automatic_finalization_ready},
};
use futures::{FutureExt, StreamExt, future::BoxFuture, stream::FuturesUnordered};
use kcoder_state::group_chat::GroupAppendOutcome;
use kcoder_types::group_chat::{
    ConsultAsked, GROUP_MAX_MEMBERS, GroupChatMemberDraft, GroupMemberId, GroupMemberProfile,
    GroupModelSelection, GroupPhase, GroupRoomState, MemberStatus, UserMessage, WorkspaceBaseline,
};
use std::{
    collections::BTreeMap,
    sync::Arc,
    time::{SystemTime, UNIX_EPOCH},
};
use tokio::sync::{mpsc, oneshot, watch};
use tokio_util::sync::CancellationToken;

const COMMAND_CAPACITY: usize = 32;
const CLIENT_CAPACITY: usize = 64;

/// Constructed by the host after authenticating a connection. The capability
/// and lifetime do not come from the JSON-RPC frame.
#[derive(Clone)]
pub struct GroupRuntimeClient {
    pub owner: Arc<()>,
    pub lifetime: CancellationToken,
}

pub enum GroupRuntimeAction {
    Attach,
    Start,
    Pause,
    Resume,
    Advance,
    Send(UserMessage),
    /// A consultation of the recorder or named members; it never reaches a meeting call.
    Consult(ConsultAsked),
    Typing,
    Command(GroupRoomCommand),
    RestoreMember(GroupMemberId),
    JoinMember {
        draft: Box<GroupChatMemberDraft>,
        allow_multiple_providers: bool,
    },
    Finalize {
        plan_version: u32,
        markdown: Option<String>,
        observed_baseline: WorkspaceBaseline,
    },
}

pub struct GroupRuntimeReply {
    pub room: GroupRoomState,
    pub message_sequence: Option<u64>,
}

#[derive(Debug, thiserror::Error)]
pub enum GroupRuntimeError {
    #[error(transparent)]
    Host(#[from] GroupHostError),
    #[error("GROUP_CHAT_STALE")]
    Stale,
    #[error("GROUP_CHAT_COMMAND_UNCONFIRMED")]
    Unconfirmed,
    #[error("GROUP_CHAT_CLIENT_ENDED")]
    ClientEnded,
    #[error("GROUP_CHAT_MEMBER_RESTORE_UNAVAILABLE")]
    MemberRestoreUnavailable,
    #[error("GROUP_CHAT_MEMBER_JOIN_INVALID")]
    MemberJoinInvalid,
    #[error("GROUP_CHAT_MEMBER_LIMIT")]
    MemberLimit,
    #[error("GROUP_CHAT_MEMBER_PROVIDER_CONFIRMATION_REQUIRED")]
    MemberProviderConfirmationRequired,
    #[error("GROUP_CHAT_MEMBER_JOIN_UNAVAILABLE")]
    MemberJoinUnavailable,
    #[error("GROUP_CHAT_CHARTER_TOO_LARGE")]
    CharterTooLarge,
    /// A room created without a topic starts only after the user gives one.
    #[error("GROUP_CHAT_TOPIC_REQUIRED")]
    TopicRequired,
    #[error("GROUP_CHAT_RUNTIME_UNAVAILABLE")]
    Unavailable,
    /// The runtime stopped before it took this request: nothing was applied, so the owner
    /// may hand the same request to a fresh runtime of the room.
    #[error("GROUP_CHAT_RUNTIME_UNAVAILABLE")]
    NotAccepted,
}

impl GroupRuntimeError {
    // Persist only static failure categories. Underlying I/O and admission errors can contain paths.
    fn stop_cause(&self) -> &'static str {
        use super::{GroupCommandError as Command, GroupDriverError as Driver};
        match self {
            Self::Host(GroupHostError::Driver(Driver::Command(c)) | GroupHostError::Command(c)) => {
                match c {
                    Command::InvalidState(reason) => reason,
                    Command::Machine(
                        crate::group_chat::machine::GroupMachineError::InconsistentProjection(
                            reason,
                        )
                        | crate::group_chat::machine::GroupMachineError::ConflictingHistory(reason),
                    ) => reason,
                    Command::Write(
                        kcoder_state::group_chat::GroupProjectionWriteError::InvalidEvent(reason),
                    ) => reason,
                    Command::Write(kcoder_state::group_chat::GroupProjectionWriteError::Fold(
                        kcoder_state::group_chat::GroupProjectionError::Causal { problem, .. },
                    ))
                    | Command::Refresh(
                        kcoder_state::group_chat::GroupProjectionRefreshError::Fold(
                            kcoder_state::group_chat::GroupProjectionError::Causal {
                                problem, ..
                            },
                        ),
                    ) => problem,
                    Command::Refresh(_) => "projection refresh",
                    Command::Write(_) => "projection write",
                    Command::Log(_) => "event log",
                    Command::Machine(_) => "phase transition",
                    Command::Floor(_) => "floor",
                    Command::Ballot(_) => "ballot",
                    Command::Tally(_) => "tally",
                    Command::Rejected(_) => "append rejected",
                    Command::MissingReceipt(_) => "missing receipt",
                    Command::MessageConflict(_) => "message conflict",
                    Command::Indeterminate => "unknown write outcome",
                }
            }
            Self::Host(GroupHostError::Driver(Driver::Admission(_))) => "member admission",
            Self::Host(GroupHostError::Driver(Driver::UnownedCall)) => "unowned call",
            Self::Host(GroupHostError::Driver(Driver::Reconcile(_))) => "append reconciliation",
            Self::Host(GroupHostError::Driver(Driver::UnconfirmedBallots)) => "unconfirmed ballots",
            Self::Host(GroupHostError::Driver(Driver::LeaseChanged)) => "lease changed",
            Self::Host(GroupHostError::Ownership(_)) => "session ownership",
            Self::Host(_) => "host state",
            Self::Unavailable => "runtime unavailable",
            Self::Stale => "stale",
            Self::Unconfirmed => "unconfirmed",
            _ => "runtime command",
        }
    }

    /// Whether the request certainly had no effect on the room.
    pub fn was_not_accepted(&self) -> bool {
        matches!(self, Self::NotAccepted)
    }
}

struct Request {
    client: GroupRuntimeClient,
    expected_sequence: u64,
    action: GroupRuntimeAction,
    reply: oneshot::Sender<Result<GroupRuntimeReply, GroupRuntimeError>>,
}

/// The app-server keeps this control handle with the workspace owner.
#[derive(Clone)]
pub struct GroupRoomControl {
    sender: mpsc::Sender<Request>,
    stop: CancellationToken,
    confirmed: watch::Receiver<u64>,
}

impl GroupRoomControl {
    /// A wake signal only. Observers must read the original confirmed log.
    pub fn confirmed_sequence(&self) -> watch::Receiver<u64> {
        self.confirmed.clone()
    }
    pub async fn command(
        &self,
        client: GroupRuntimeClient,
        expected_sequence: u64,
        action: GroupRuntimeAction,
    ) -> Result<GroupRuntimeReply, GroupRuntimeError> {
        let lifetime = client.lifetime.clone();
        let (reply, response) = oneshot::channel();
        let request = Request {
            client,
            expected_sequence,
            action,
            reply,
        };
        tokio::select! {
            biased;
            _ = lifetime.cancelled() => return Err(GroupRuntimeError::ClientEnded),
            result = self.sender.send(request) => result.map_err(|_| GroupRuntimeError::NotAccepted)?,
        }
        tokio::select! {
            biased;
            _ = lifetime.cancelled() => Err(GroupRuntimeError::ClientEnded),
            result = response => result.map_err(|_| GroupRuntimeError::Unconfirmed)?,
        }
    }

    pub fn stop(&self) {
        self.stop.cancel();
    }

    pub fn is_closed(&self) -> bool {
        self.sender.is_closed()
    }
}

/// The caller schedules this future on its owned worker. No detached task is
/// spawned by this type. The host retains both leases through shutdown.
type RebuildMember = dyn Fn(&kcoder_types::group_chat::GroupMemberProfile) -> anyhow::Result<QueryEngine>
    + Send
    + Sync;

type ObserveBaseline = dyn Fn(CancellationToken) -> BoxFuture<'static, anyhow::Result<WorkspaceBaseline>>
    + Send
    + Sync;

pub struct GroupRoomRuntime {
    host: GroupRoomHost,
    engines: BTreeMap<GroupMemberId, QueryEngine>,
    rebuild_member: Option<Box<RebuildMember>>,
    observe_baseline: Option<Box<ObserveBaseline>>,
    observed_generation: Option<u64>,
    receiver: mpsc::Receiver<Request>,
    stop: CancellationToken,
    confirmed: watch::Sender<u64>,
    clients: BTreeMap<usize, Arc<()>>,
    disconnected: FuturesUnordered<BoxFuture<'static, usize>>,
    verify_owner: Box<dyn Fn() -> anyhow::Result<()> + Send + Sync>,
}

impl GroupRoomRuntime {
    pub fn new(
        host: GroupRoomHost,
        engines: BTreeMap<GroupMemberId, QueryEngine>,
        verify_owner: impl Fn() -> anyhow::Result<()> + Send + Sync + 'static,
    ) -> anyhow::Result<(GroupRoomControl, Self)> {
        verify_owner()?;
        anyhow::ensure!(
            !engines.is_empty()
                || host.projection()?.room().is_some_and(|room| {
                    room.members.iter().all(|member| {
                        member.profile.expert.is_some()
                            || !matches!(
                                member.status,
                                kcoder_types::group_chat::MemberStatus::Online {}
                            )
                    })
                }),
            "group runtime has online members without engines"
        );
        for engine in engines.values() {
            host.verify_runtime_engine(engine)?;
        }
        let (sender, receiver) = mpsc::channel(COMMAND_CAPACITY);
        let (confirmed, sequence) = watch::channel(host.projection()?.observed_through());
        let stop = CancellationToken::new();
        Ok((
            GroupRoomControl {
                sender,
                stop: stop.clone(),
                confirmed: sequence,
            },
            Self {
                host,
                engines,
                rebuild_member: None,
                observe_baseline: None,
                observed_generation: None,
                receiver,
                stop,
                confirmed,
                clients: BTreeMap::new(),
                disconnected: FuturesUnordered::new(),
                verify_owner: Box::new(verify_owner),
            },
        ))
    }

    pub async fn run(mut self) -> Result<(), GroupRuntimeError> {
        let outcome = self.run_until_idle_or_stopped().await;
        if let Err(error) = &outcome {
            let snapshot = self.host.projection().ok();
            tracing::warn!(
                target: "kcoder_group_runtime",
                cause = error.stop_cause(),
                sequence = snapshot.map(|p| p.observed_through()),
                phase = ?snapshot.and_then(|p| p.room()).map(|r| r.phase),
                "group actor stopped before normal completion"
            );
        }
        self.receiver.close();
        // A request that arrived while the loop was deciding to stop was never applied. Say
        // so explicitly instead of dropping its reply, which would read as unconfirmed.
        while let Ok(request) = self.receiver.try_recv() {
            let _ = request.reply.send(Err(GroupRuntimeError::NotAccepted));
        }
        let shutdown = self
            .host
            .drain_shutdown(now_ms())
            .await
            .map_err(GroupRuntimeError::from);
        self.publish_confirmed();
        outcome.and(shutdown)
    }

    async fn run_until_idle_or_stopped(&mut self) -> Result<(), GroupRuntimeError> {
        let first = tokio::select! {
            biased;
            _ = self.stop.cancelled() => return Ok(()),
            request = self.receiver.recv() => request,
        };
        let Some(first) = first else { return Ok(()) };
        self.handle(first);
        loop {
            use super::observation::{Kind, Observation, Stage};
            let mut observation = Observation::new(Kind::Actor, Stage::Owner);
            if self.stop.is_cancelled() {
                return Ok(());
            }
            (self.verify_owner)().map_err(|_| GroupRuntimeError::Unavailable)?;
            observation.stage(Stage::Commands);
            while let Some(Some(owner)) = self.disconnected.next().now_or_never() {
                self.detach(owner)?;
            }
            match self.receiver.try_recv() {
                Ok(request) => self.handle(request),
                Err(mpsc::error::TryRecvError::Disconnected) => return Ok(()),
                Err(mpsc::error::TryRecvError::Empty) => {}
            }
            observation.stage(Stage::Baseline);
            self.observe_phase_baseline().await?;
            if self.stop.is_cancelled() {
                return Ok(());
            }
            observation.stage(Stage::Driver);
            let step = self.host.step(now_ms(), |member| self.engines.get(member));
            observation.stage(Stage::Publish);
            self.publish_confirmed();
            // Idle waits belong to scheduling, not synchronous iteration work.
            drop(observation);
            let wake_at = match step? {
                GroupDriverStep::Progress => continue,
                GroupDriverStep::Idle { wake_at } => wake_at,
            };
            if self.finalize_automatic_room().await? {
                self.publish_confirmed();
                continue;
            }
            let projection = self.host.projection()?;
            let room = projection.room().ok_or(GroupRuntimeError::Unavailable)?;
            if (room.paused.is_some()
                || matches!(
                    room.phase,
                    GroupPhase::Closed | GroupPhase::Finalized | GroupPhase::Configuring
                ))
                && projection.unresolved_calls().next().is_none()
            {
                return Ok(());
            }
            tokio::select! {
                biased;
                _ = self.stop.cancelled() => return Ok(()),
                request = self.receiver.recv() => match request {
                    Some(request) => self.handle(request),
                    None => return Ok(()),
                },
                Some(owner) = self.disconnected.next(), if !self.disconnected.is_empty() => self.detach(owner)?,
                result = self.host.wait(wake_at) => result?,
            }
        }
    }

    pub fn with_baseline_observer(
        mut self,
        observer: impl Fn(CancellationToken) -> BoxFuture<'static, anyhow::Result<WorkspaceBaseline>>
        + Send
        + Sync
        + 'static,
    ) -> Self {
        self.observe_baseline = Some(Box::new(observer));
        self
    }

    async fn finalize_automatic_room(&mut self) -> Result<bool, GroupRuntimeError> {
        let projection = self.host.projection()?;
        let room = projection.room().ok_or(GroupRuntimeError::Unavailable)?;
        if !room.policy.automatic_workflow
            || room.phase != GroupPhase::AwaitingFinal
            || room.paused.is_some()
            || projection.unresolved_calls().next().is_some()
        {
            return Ok(false);
        }
        if !automatic_finalization_ready(projection).map_err(|_| GroupRuntimeError::Unavailable)? {
            return Ok(false);
        }
        let Some(observer) = self.observe_baseline.as_ref() else {
            return Ok(false);
        };
        let expected = room.last_sequence;
        let version = room
            .plan
            .as_ref()
            .ok_or(GroupRuntimeError::Unavailable)?
            .version;
        let previous = room.baseline.clone();
        let previously_changed = projection
            .workspace_baseline_at(expected)
            .is_some_and(|(_, changed)| changed);
        let observed = observer(self.stop.child_token())
            .await
            .map_err(|_| GroupRuntimeError::Unavailable)?;
        if self.stop.is_cancelled() {
            return Ok(false);
        }
        (self.verify_owner)().map_err(|_| GroupRuntimeError::Unavailable)?;
        let changed = observed != previous;
        let mut sequence = expected;
        if changed {
            sequence = confirmed(self.host.command(
                sequence,
                now_ms(),
                GroupRoomCommand::RecordBaseline(observed),
            )?)?
            .identity
            .sequence();
        }
        confirmed(self.host.command(
            sequence,
            now_ms(),
            GroupRoomCommand::Finalize {
                plan_version: version,
                baseline_changed: changed || previously_changed,
            },
        )?)?;
        Ok(true)
    }

    async fn observe_phase_baseline(&mut self) -> Result<(), GroupRuntimeError> {
        let Some(observer) = self.observe_baseline.as_ref() else {
            return Ok(());
        };
        // An unchanged generation needs no observation. This hint cannot admit
        // work: the driver and each actual observation still verify live authority.
        if let Some(generation) = self.host.confirmed_observation_hint().1
            && self.observed_generation == Some(generation)
        {
            return Ok(());
        }
        let room = self
            .host
            .projection()?
            .room()
            .ok_or(GroupRuntimeError::Unavailable)?;
        let generation = room.phase_generation;
        if self.observed_generation == Some(generation)
            || room.paused.is_some()
            || matches!(
                room.phase,
                GroupPhase::Configuring | GroupPhase::Finalized | GroupPhase::Closed
            )
        {
            return Ok(());
        }
        let observed = observer(self.stop.child_token()).await;
        if self.stop.is_cancelled() {
            return Ok(());
        }
        (self.verify_owner)().map_err(|_| GroupRuntimeError::Unavailable)?;
        match observed {
            Ok(baseline) if baseline != room.baseline => {
                confirmed(self.host.command(
                    room.last_sequence,
                    now_ms(),
                    GroupRoomCommand::RecordBaseline(baseline),
                )?)?;
                self.publish_confirmed();
            }
            Ok(_) => {}
            Err(_) => tracing::warn!("group workspace baseline observation unavailable"),
        }
        self.observed_generation = Some(generation);
        Ok(())
    }

    pub fn with_member_rebuild(
        mut self,
        rebuild: impl Fn(&kcoder_types::group_chat::GroupMemberProfile) -> anyhow::Result<QueryEngine>
        + Send
        + Sync
        + 'static,
    ) -> Self {
        self.rebuild_member = Some(Box::new(rebuild));
        self
    }

    fn detach(&mut self, owner: usize) -> Result<(), GroupRuntimeError> {
        self.clients.remove(&owner);
        if self.clients.is_empty() {
            self.host.set_client_attached(false)?;
        }
        Ok(())
    }

    fn handle(&mut self, request: Request) {
        let outcome = self.apply(request.client, request.expected_sequence, request.action);
        self.publish_confirmed();
        let _ = request.reply.send(outcome);
    }

    fn publish_confirmed(&self) {
        // A watch value only wakes readers; it contains no room data or allow
        // verdict. Readers reconcile the durable log under their own live authority.
        let current = self.host.confirmed_observation_hint().0;
        self.confirmed.send_if_modified(|sequence| {
            if current > *sequence {
                *sequence = current;
                true
            } else {
                false
            }
        });
    }

    fn apply(
        &mut self,
        client: GroupRuntimeClient,
        expected: u64,
        action: GroupRuntimeAction,
    ) -> Result<GroupRuntimeReply, GroupRuntimeError> {
        if client.lifetime.is_cancelled() {
            return Err(GroupRuntimeError::ClientEnded);
        }
        (self.verify_owner)().map_err(|_| GroupRuntimeError::Unavailable)?;
        let identity = Arc::as_ptr(&client.owner) as usize;
        if !self.clients.contains_key(&identity) {
            if self.clients.len() >= CLIENT_CAPACITY {
                return Err(GroupRuntimeError::Unavailable);
            }
            self.host.set_client_attached(true)?;
            self.clients.insert(identity, client.owner);
            self.disconnected.push(
                async move {
                    client.lifetime.cancelled().await;
                    identity
                }
                .boxed(),
            );
        }
        let room = self
            .host
            .projection()?
            .room()
            .ok_or(GroupRuntimeError::Unavailable)?;
        let mut message_sequence = None;
        let at_ms = now_ms();
        match action {
            GroupRuntimeAction::Attach => {}
            GroupRuntimeAction::Typing => self.host.report_typing()?,
            GroupRuntimeAction::Consult(asked) => {
                let receipt = match self.host.ask(expected, at_ms, asked)? {
                    GroupSendOutcome::Original(receipt) => receipt,
                    GroupSendOutcome::Append(outcome) => confirmed(outcome)?,
                };
                message_sequence = Some(receipt.identity.sequence());
            }
            GroupRuntimeAction::Send(message) => {
                let recover_on_reply = matches!(
                    room.paused,
                    Some(
                        kcoder_types::group_chat::PauseReason::HostRestarted
                            | kcoder_types::group_chat::PauseReason::InsufficientResults
                            | kcoder_types::group_chat::PauseReason::ClientDetached
                    )
                );
                let receipt = match self.host.send(expected, at_ms, message)? {
                    GroupSendOutcome::Original(receipt) => receipt,
                    GroupSendOutcome::Append(outcome) => {
                        let receipt = confirmed(outcome)?;
                        if recover_on_reply {
                            // The message already has a durable receipt. If the normal
                            // resume checks refuse, leave the pause visible to the user.
                            let _ = self.host.command(
                                receipt.identity.sequence(),
                                at_ms,
                                GroupRoomCommand::Resume,
                            );
                        }
                        receipt
                    }
                };
                message_sequence = Some(receipt.identity.sequence());
            }
            _ if room.last_sequence != expected => return Err(GroupRuntimeError::Stale),
            GroupRuntimeAction::Pause => {
                confirmed(
                    self.host
                        .command(expected, at_ms, GroupRoomCommand::Pause)?,
                )?;
            }
            GroupRuntimeAction::Resume => {
                confirmed(
                    self.host
                        .command(expected, at_ms, GroupRoomCommand::Resume)?,
                )?;
            }
            GroupRuntimeAction::JoinMember {
                draft,
                allow_multiple_providers,
            } => {
                if expected != room.last_sequence {
                    return Err(GroupRuntimeError::Stale);
                }
                let profile = prepare_join_profile(room, *draft, allow_multiple_providers)?;
                let engine = self
                    .rebuild_member
                    .as_ref()
                    .ok_or(GroupRuntimeError::MemberJoinUnavailable)?(
                    &profile
                )
                .map_err(|_| GroupRuntimeError::MemberJoinUnavailable)?;
                self.host
                    .verify_runtime_engine(&engine)
                    .map_err(|_| GroupRuntimeError::MemberJoinUnavailable)?;
                let (window, limit) = {
                    let settings = engine
                        .settings
                        .read()
                        .map_err(|_| GroupRuntimeError::MemberJoinUnavailable)?;
                    (
                        settings
                            .context_window_tokens
                            .filter(|window| *window > 0)
                            .ok_or(GroupRuntimeError::MemberJoinUnavailable)?,
                        settings.group_chat.max_members,
                    )
                };
                if current_member_count(room) >= limit {
                    return Err(GroupRuntimeError::MemberLimit);
                }
                if !crate::group_chat::draft::charter_fits_model_window(&room.charter, window)
                    .map_err(|_| GroupRuntimeError::MemberJoinUnavailable)?
                {
                    return Err(GroupRuntimeError::CharterTooLarge);
                }
                let member_id = profile.member_id.clone();
                let current_members: Vec<_> = room
                    .members
                    .iter()
                    .filter(|member| !matches!(member.status, MemberStatus::Removed {}))
                    .map(|member| member.profile.member_id.clone())
                    .collect();
                let outcome = self.host.command(
                    expected,
                    at_ms,
                    GroupRoomCommand::JoinMember(Box::new(profile)),
                )?;
                // Keep the candidate for reconciliation. Any older pending append had to settle
                // before this command could append a membership row.
                if !matches!(&outcome, GroupAppendOutcome::Rejected(_)) {
                    self.engines.retain(|id, _| current_members.contains(id));
                    self.engines.insert(member_id, engine);
                }
                confirmed(outcome)?;
            }
            GroupRuntimeAction::RestoreMember(member_id) => {
                let profile = room
                    .members
                    .iter()
                    .find(|member| {
                        member.profile.member_id == member_id
                            && matches!(
                                member.status,
                                kcoder_types::group_chat::MemberStatus::Offline { .. }
                            )
                    })
                    .map(|member| &member.profile)
                    .ok_or(GroupRuntimeError::MemberRestoreUnavailable)?;
                let engine = self
                    .rebuild_member
                    .as_ref()
                    .ok_or(GroupRuntimeError::MemberRestoreUnavailable)?(
                    profile
                )
                .map_err(|_| GroupRuntimeError::MemberRestoreUnavailable)?;
                self.host
                    .verify_runtime_engine(&engine)
                    .map_err(|_| GroupRuntimeError::MemberRestoreUnavailable)?;
                let window = engine
                    .settings
                    .read()
                    .map_err(|_| GroupRuntimeError::MemberRestoreUnavailable)?
                    .context_window_tokens
                    .filter(|window| *window > 0)
                    .ok_or(GroupRuntimeError::MemberRestoreUnavailable)?;
                if !crate::group_chat::draft::charter_fits_model_window(&room.charter, window)
                    .map_err(|_| GroupRuntimeError::MemberRestoreUnavailable)?
                {
                    return Err(GroupRuntimeError::CharterTooLarge);
                }
                // A pending append can later prove committed. The fresh engine is already
                // ready, and the persisted offline state fences all use until restoration.
                self.engines.insert(member_id.clone(), engine);
                confirmed(self.host.command(
                    expected,
                    at_ms,
                    GroupRoomCommand::RestoreMember(member_id),
                )?)?;
            }
            GroupRuntimeAction::Command(command) => {
                confirmed(self.host.command(expected, at_ms, command)?)?;
            }
            GroupRuntimeAction::Finalize {
                plan_version,
                markdown,
                observed_baseline,
            } => {
                let plan = room
                    .plan
                    .as_ref()
                    .filter(|plan| plan.version == plan_version)
                    .ok_or(GroupRuntimeError::Stale)?;
                let changed_at_finalization = observed_baseline != room.baseline;
                let baseline_changed = changed_at_finalization
                    || self
                        .host
                        .projection()?
                        .workspace_baseline_at(expected)
                        .is_some_and(|(_, changed)| changed);
                let mut sequence = expected;
                let mut version = plan_version;
                if let Some(markdown) = markdown.filter(|markdown| markdown != &plan.markdown) {
                    let receipt = confirmed(self.host.command(
                        expected,
                        at_ms,
                        GroupRoomCommand::EditPlan {
                            plan_version,
                            markdown,
                        },
                    )?)?;
                    sequence = receipt.identity.sequence();
                    version = self
                        .host
                        .projection()?
                        .room()
                        .and_then(|room| room.plan.as_ref())
                        .ok_or(GroupRuntimeError::Unconfirmed)?
                        .version;
                }
                if changed_at_finalization {
                    let receipt = confirmed(self.host.command(
                        sequence,
                        at_ms,
                        GroupRoomCommand::RecordBaseline(observed_baseline),
                    )?)?;
                    sequence = receipt.identity.sequence();
                }
                let result = self
                    .host
                    .command(
                        sequence,
                        at_ms,
                        GroupRoomCommand::Finalize {
                            plan_version: version,
                            baseline_changed,
                        },
                    )
                    .map_err(GroupRuntimeError::from)
                    .and_then(confirmed);
                if sequence != expected && result.is_err() {
                    // The edit is already durable; callers must observe it before retrying.
                    return Err(GroupRuntimeError::Unconfirmed);
                }
                result?;
            }
            GroupRuntimeAction::Start | GroupRuntimeAction::Advance => {
                if matches!(action, GroupRuntimeAction::Start) && !room.charter.has_topic() {
                    return Err(GroupRuntimeError::TopicRequired);
                }
                let previous = room.phase_generation;
                let was_paused = room.paused.is_some();
                let trigger = if matches!(action, GroupRuntimeAction::Start) {
                    GroupProgressionTrigger::UserStart
                } else {
                    GroupProgressionTrigger::UserAdvance
                };
                self.host.request_progression(expected, trigger)?;
                let _ = self.host.step(at_ms, |member| self.engines.get(member))?;
                let room = self
                    .host
                    .projection()?
                    .room()
                    .ok_or(GroupRuntimeError::Unavailable)?;
                if was_paused && room.paused.is_none() && room.phase_generation == previous {
                    // Resuming and moving the phase are separate confirmed events.
                    let _ = self.host.step(at_ms, |member| self.engines.get(member))?;
                }
                let current = self
                    .host
                    .projection()?
                    .room()
                    .ok_or(GroupRuntimeError::Unavailable)?;
                if current.phase_generation == previous {
                    return Err(GroupRuntimeError::Unconfirmed);
                }
                if matches!(action, GroupRuntimeAction::Start)
                    && let Some(id) =
                        crate::group_chat::consult::opening_request(self.host.projection()?)
                {
                    let mut check = kcoder_types::group_chat::ConsultAsked {
                        client_request_id: id,
                        question: current.charter.topic.chars().take(4000).collect(),
                        targets: vec![current.author.clone()],
                        attachments: vec![],
                        source_sequence: None,
                        meeting_follow_up: true,
                    };
                    for item in current.charter.attachments.iter().take(16) {
                        check.attachments.push(item.path.clone());
                        if !check.valid_attachment_paths(&current.room_id) {
                            check.attachments.pop();
                        }
                    }
                    let sequence = self.host.projection()?.applied_through();
                    if let GroupSendOutcome::Append(outcome) =
                        self.host.ask(sequence, at_ms, check)?
                    {
                        confirmed(outcome)?;
                    }
                }
            }
        }
        let room = self
            .host
            .projection()?
            .room()
            .ok_or(GroupRuntimeError::Unavailable)?
            .clone();
        Ok(GroupRuntimeReply {
            room,
            message_sequence,
        })
    }
}

/// The members a join competes with for a seat. The recorder holds none.
fn current_member_count(room: &GroupRoomState) -> usize {
    room.members
        .iter()
        .filter(|member| {
            !matches!(member.status, MemberStatus::Removed {}) && member.profile.deliberates()
        })
        .count()
}

fn prepare_join_profile(
    room: &GroupRoomState,
    draft: GroupChatMemberDraft,
    allow_multiple_providers: bool,
) -> Result<GroupMemberProfile, GroupRuntimeError> {
    if matches!(room.phase, GroupPhase::Closed | GroupPhase::Finalized)
        || (room.phase != GroupPhase::Discussing && room.paused.is_none())
        || draft.expert.is_some()
        || room
            .members
            .iter()
            .any(|member| member.profile.display_name == draft.display_name)
    {
        return Err(GroupRuntimeError::MemberJoinInvalid);
    }
    let member_count = current_member_count(room);
    if member_count >= GROUP_MAX_MEMBERS {
        return Err(GroupRuntimeError::MemberLimit);
    }
    if member_count > 0
        && !allow_multiple_providers
        && !room.members.iter().any(|member| {
            !matches!(member.status, MemberStatus::Removed {})
                && member.profile.model_selection.provider == draft.provider
        })
    {
        return Err(GroupRuntimeError::MemberProviderConfirmationRequired);
    }
    let alias = (room.members.len() + 1..)
        .map(|index| format!("Member {index}"))
        .find(|alias| {
            room.members
                .iter()
                .all(|member| &member.profile.alias != alias)
        })
        .ok_or(GroupRuntimeError::MemberJoinInvalid)?;
    let profile = GroupMemberProfile {
        member_id: GroupMemberId::new(uuid::Uuid::new_v4().to_string()),
        alias,
        display_name: draft.display_name,
        system_prompt: draft.system_prompt,
        work_mode: draft.work_mode,
        expert: None,
        model_selection: GroupModelSelection {
            provider: draft.provider,
            model: draft.model,
        },
        role: draft.role,
    };
    profile
        .validate_shape()
        .map_err(|_| GroupRuntimeError::MemberJoinInvalid)?;
    Ok(profile)
}

fn confirmed(
    outcome: GroupAppendOutcome,
) -> Result<kcoder_state::group_chat::GroupAppendReceipt, GroupRuntimeError> {
    match outcome {
        GroupAppendOutcome::Committed(receipt) | GroupAppendOutcome::AlreadyCommitted(receipt) => {
            Ok(receipt)
        }
        GroupAppendOutcome::Rejected(_) => Err(GroupRuntimeError::Stale),
        _ => Err(GroupRuntimeError::Unconfirmed),
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .try_into()
        .unwrap_or(u64::MAX)
}
