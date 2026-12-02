//! Native group execution is derived from the room owner and durable start receipt.
mod observation;

use super::office::{
    GroupOfficeMaterial, GroupOfficeReadRequest, group_office_materials, group_office_purpose,
};
use crate::{
    QueryEngine,
    integrations::core::{NativeToolAuthorization, NativeToolAuthorizationError},
    native_model_requests::{
        NativeModelRequestEnd, NativeModelRequestError, NativeModelRequestLease,
        NativeModelRequestObserver, NativeModelRequestPurpose, NativeModelRequestSettlement,
        local_error, observe_reserved_group_stream,
    },
};
use kcoder_api::{ApiErrorKind, Provider, ProviderStream};
use kcoder_state::{
    AppState, AppStateLifecycleIdentity,
    group_chat::{GroupAppendReceipt, GroupSessionLease},
};
use kcoder_tools::{Tool, ToolError};
use kcoder_types::{
    MessagesRequest, ModelConfigurationSummary, StudioWorkMode, Usage,
    group_chat::{CallStarted, GroupRoomId, MemberStatus},
    integrations::office::OfficeArtifactRef,
};
use observation::{Stage as ObserveStage, failure as observe_failure};
use serde_json::Value;
use std::{
    path::Path,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Instant,
};

/// The concrete action at the Engine boundary. Private phase submissions do not
/// expose model arguments to authorization callbacks.
pub enum NativeGroupAction<'a> {
    Provider,
    Read {
        tool: &'a Arc<dyn Tool>,
        input: &'a Value,
    },
    Submit {
        tool: &'a Arc<dyn Tool>,
    },
}

pub(super) struct NativeGroupAdmission {
    lease: Arc<GroupSessionLease>,
    parent: AppState,
    lifecycle: AppStateLifecycleIdentity,
    room: GroupRoomId,
    room_receipt: GroupAppendReceipt,
    authority: Arc<dyn NativeToolAuthorization>,
    observer: Arc<dyn NativeModelRequestObserver>,
    configuration: ModelConfigurationSummary,
    unbounded_output_reservation: Option<u32>,
}

impl NativeGroupAdmission {
    /// No partial set of ordinary Native guards may fall through to raw work.
    pub(super) fn prepare(
        parent: &QueryEngine,
        room: &GroupRoomId,
        lease: Option<&Arc<GroupSessionLease>>,
        session_directory: &Path,
        settings: &kcoder_config::Settings,
    ) -> Result<Option<Self>, NativeModelRequestError> {
        if parent.native_tool_authorization.is_none() && parent.model_request_binding.is_none() {
            return Ok(None);
        }
        let lease = lease.ok_or(NativeModelRequestError::Denied)?;
        let authority = parent
            .native_tool_authorization
            .clone()
            .ok_or(NativeModelRequestError::Denied)?;
        let binding = parent
            .validated_model_request_binding()
            .map_err(|_| NativeModelRequestError::Denied)?
            .ok_or(NativeModelRequestError::Denied)?;
        if lease.session_directory() != session_directory
            || parent.session_id() != room.as_str()
            || parent.cwd != lease.workspace()
            || !parent
                .state
                .history_path()
                .is_some_and(|path| lease.matches_history(&path))
        {
            return Err(NativeModelRequestError::Denied);
        }
        lease
            .verify()
            .map_err(|_| NativeModelRequestError::Denied)?;
        let room_receipt = lease
            .confirmed_receipt(1)
            .map_err(|_| NativeModelRequestError::Unavailable)?
            .ok_or(NativeModelRequestError::Denied)?;
        let configuration = crate::provider_runtime::model_configuration_summary(
            settings,
            kcoder_types::ModelConfigurationBoundary::SessionSnapshot,
        )
        .map_err(|_| NativeModelRequestError::Unavailable)?;
        Ok(Some(Self {
            lease: lease.clone(),
            parent: parent.state.clone(),
            lifecycle: parent.state.inspection_lifecycle_identity(),
            room: room.clone(),
            room_receipt,
            authority,
            observer: binding.group_observer(),
            configuration,
            unbounded_output_reservation: super::output_policy::context_reservation(settings),
        }))
    }

    pub(super) fn supports_web(&self) -> bool {
        self.authority.supports_group_web()
    }

    pub(super) fn supports_lsp(&self) -> bool {
        self.authority.supports_group_lsp()
    }

    pub(super) fn supports_office_read(&self) -> bool {
        self.authority.supports_group_office_read()
    }

    pub(super) fn committed(
        self,
        start: CallStarted,
        receipt: GroupAppendReceipt,
    ) -> Arc<NativeGroupCall> {
        Arc::new(NativeGroupCall {
            origin: self,
            start,
            receipt,
            revoked: AtomicBool::new(false),
            expert_unavailable: AtomicBool::new(false),
        })
    }
}

/// Unforgeable in-process group execution identity. A Native policy must still
/// decide every action. Only the confirmed group member constructor creates it.
pub struct NativeGroupCall {
    origin: NativeGroupAdmission,
    start: CallStarted,
    receipt: GroupAppendReceipt,
    revoked: AtomicBool,
    expert_unavailable: AtomicBool,
}

impl NativeGroupCall {
    pub fn room(&self) -> &GroupRoomId {
        &self.origin.room
    }
    pub fn start(&self) -> &CallStarted {
        &self.start
    }
    pub fn receipt(&self) -> &GroupAppendReceipt {
        &self.receipt
    }
    pub fn room_receipt(&self) -> &GroupAppendReceipt {
        &self.origin.room_receipt
    }
    /// Original terminal evidence is independent of permission to send new requests.
    pub fn terminal_receipt(&self) -> Result<Option<GroupAppendReceipt>, NativeModelRequestError> {
        let sequence = self
            .origin
            .lease
            .with_confirmed_group(|projection| {
                projection
                    .call(&self.start.call_id)
                    .filter(|call| {
                        call.started_sequence == self.receipt.identity.sequence()
                            && *call.start == self.start
                    })
                    .and_then(|call| call.settlement.as_ref())
                    .map(|end| end.sequence)
            })
            .map_err(|_| NativeModelRequestError::Unavailable)?;
        match sequence {
            Some(sequence) => self
                .origin
                .lease
                .confirmed_receipt(sequence)
                .map_err(|_| NativeModelRequestError::Unavailable),
            None => Ok(None),
        }
    }

    pub(super) fn observe_terminal(&self) -> Result<(), NativeModelRequestError> {
        self.origin.observer.observe_group_terminal(self)
    }
    pub fn parent_state(&self) -> &AppState {
        &self.origin.parent
    }
    pub fn session_directory(&self) -> &Path {
        self.origin.lease.session_directory()
    }

    pub(super) fn budget_facts(
        &self,
    ) -> Result<
        (
            kcoder_types::group_chat::GroupBudget,
            kcoder_types::group_chat::GroupPhase,
        ),
        NativeModelRequestError,
    > {
        self.check_current()?;
        self.origin
            .lease
            .with_confirmed_group(|projection| {
                projection.room().map(|room| (room.budget, room.phase))
            })
            .map_err(|_| NativeModelRequestError::Unavailable)?
            .ok_or(NativeModelRequestError::Denied)
    }

    pub fn check_current(&self) -> Result<(), NativeModelRequestError> {
        self.check_current_request(false)
    }

    fn check_current_request(
        &self,
        receiving_existing_stream: bool,
    ) -> Result<(), NativeModelRequestError> {
        if self.revoked.load(Ordering::Acquire) {
            observe_failure(ObserveStage::CallRevoked);
            return Err(NativeModelRequestError::Denied);
        }
        if !self.origin.lifecycle.matches(&self.origin.parent) {
            observe_failure(ObserveStage::LifecycleChanged);
            return Err(NativeModelRequestError::Denied);
        }
        let checked =
            self.origin
                .lease
                .with_confirmed_group(|projection| {
                    let room = projection.room().ok_or(NativeModelRequestError::Denied)?;
                    let late = super::member_call::finishing_late(projection, &self.start);
                    if (late && !receiving_existing_stream) || (room.paused.is_some() && !super::consult::allowed_during_pause(projection, &self.start.purpose))
                    || ((room.phase == kcoder_types::group_chat::GroupPhase::Closed
                        || (room.phase == kcoder_types::group_chat::GroupPhase::Finalized && !(late && receiving_existing_stream))) && !matches!(self.start.purpose, kcoder_types::group_chat::GroupCallPurpose::ConsultAnswer { .. }))
                    // Record work answers its frozen visible snapshot while the meeting
                    // advances. Pause, membership and call authority still fence it.
                    || (!late && !self.start.purpose.is_record_work()
                        && (room.phase_generation != self.start.snapshot.phase_generation
                            || room.charter_revision != self.start.snapshot.charter_revision))
                    || !room.members.iter().any(|member| {
                        member.profile.member_id == self.start.member_id
                            && matches!(member.status, MemberStatus::Online {})
                    })
                    || !projection.call(&self.start.call_id).is_some_and(|call| {
                        !call.is_settled()
                            && !projection.author_handoff_invalidates(call)
                            && call.started_sequence == self.receipt.identity.sequence()
                            && *call.start == self.start
                    }) {
                        return Err(NativeModelRequestError::Denied);
                    }
                    if let kcoder_types::group_chat::GroupCallPurpose::Speak { floor_token } =
                        &self.start.purpose
                        && !super::floor::validate_speech_floor(projection, floor_token)
                            .map_err(|_| NativeModelRequestError::Denied)?
                    {
                        return Err(NativeModelRequestError::Denied);
                    }
                    if let kcoder_types::group_chat::GroupCallPurpose::FloorBid {
                        round_sequence,
                        bid_generation,
                    } = self.start.purpose
                        && (room.floor.round_sequence != round_sequence
                            || room.floor.bid_generation != bid_generation)
                    {
                        return Err(NativeModelRequestError::Denied);
                    }
                    Ok(())
                })
                .map_err(|error| {
                    observation::prefix_failure(&error);
                    NativeModelRequestError::Unavailable
                })?;
        if checked.is_err() {
            observe_failure(ObserveStage::ProjectionDenied);
        }
        checked
    }

    /// Resolve an exact Office reference from the current confirmed group, never a caller path.
    pub fn office_material(
        &self,
        reference: &OfficeArtifactRef,
    ) -> Result<GroupOfficeMaterial, NativeModelRequestError> {
        self.check_current()?;
        if !group_office_purpose(&self.start.purpose) {
            return Err(NativeModelRequestError::Denied);
        }
        self.origin
            .lease
            .with_confirmed_group(|projection| {
                let room = projection.room().ok_or(NativeModelRequestError::Denied)?;
                let revision = self.start.snapshot.charter_revision;
                if revision != room.charter_revision
                    || !room.members.iter().any(|member| {
                        member.profile.member_id == self.start.member_id
                            && member.profile.work_mode == StudioWorkMode::Kworker
                            && member.profile.expert.is_none()
                            && matches!(member.status, MemberStatus::Online {})
                    })
                {
                    return Err(NativeModelRequestError::Denied);
                }
                let charter = projection
                    .charter(revision)
                    .ok_or(NativeModelRequestError::Denied)?;
                group_office_materials(&self.origin.room, revision, &charter.charter)
                    .into_iter()
                    .find(|material| &material.reference == reference)
                    .ok_or(NativeModelRequestError::Denied)
            })
            .map_err(|_| NativeModelRequestError::Unavailable)?
    }

    pub(super) async fn read_office_document(
        &self,
        request: GroupOfficeReadRequest<'_>,
    ) -> Result<Value, ToolError> {
        let denied = |_| ToolError::Execution("GROUP_OFFICE_MATERIAL_UNAVAILABLE".into());
        self.require_current().map_err(denied)?;
        let output = self
            .origin
            .authority
            .read_group_office_document(self, request)
            .await?;
        self.require_current().map_err(denied)?;
        Ok(output)
    }

    pub(super) fn web_settings(
        &self,
        tool: &str,
        input: &Value,
    ) -> Result<kcoder_config::WebSettings, ToolError> {
        let denied = |_| ToolError::Execution("GROUP_WEB_AUTHORITY_DENIED".into());
        self.require_current().map_err(denied)?;
        let enabled = self.origin.lease.with_confirmed_group(|projection| {
            projection.room().is_some_and(|room| room.web_enabled)
        });
        if !matches!(enabled, Ok(true)) || !super::web::group_web_purpose(&self.start.purpose) {
            return Err(ToolError::Execution("GROUP_WEB_AUTHORITY_DENIED".into()));
        }
        let result = self.origin.authority.group_web_settings(self, tool, input);
        if matches!(
            result,
            Err(NativeToolAuthorizationError::GroupExpertUnavailable)
        ) {
            self.expert_unavailable.store(true, Ordering::Release);
            self.revoked.store(true, Ordering::Release);
        }
        result.map_err(denied)
    }

    pub(super) async fn authorize(
        &self,
        action: NativeGroupAction<'_>,
    ) -> Result<(), NativeToolAuthorizationError> {
        self.require_current()?;
        let authorization = self
            .origin
            .authority
            .authorize_group_member(self, action)
            .await;
        if matches!(
            authorization,
            Err(NativeToolAuthorizationError::GroupExpertUnavailable)
        ) {
            self.expert_unavailable.store(true, Ordering::Release);
            self.revoked.store(true, Ordering::Release);
        }
        authorization.inspect_err(|_| observe_failure(ObserveStage::AuthorityDenied))?;
        self.require_current()
    }

    fn require_current(&self) -> Result<(), NativeToolAuthorizationError> {
        self.check_current().map_err(|_| {
            self.revoked.store(true, Ordering::Release);
            NativeToolAuthorizationError::Denied
        })
    }

    pub(super) fn expert_unavailable(&self) -> bool {
        self.expert_unavailable.load(Ordering::Acquire)
    }

    pub(super) fn is_revoked(&self) -> bool {
        self.revoked.load(Ordering::Acquire)
    }

    pub(super) fn stream(
        self: &Arc<Self>,
        provider: &Arc<dyn Provider>,
        ordinal: u32,
        deadline: Instant,
        request: MessagesRequest,
    ) -> Result<ProviderStream, ApiErrorKind> {
        let reserve = || {
            if tokio::runtime::Handle::try_current().is_err()
                || !request.suppress_debug_capture
                || request.debug_session_id.is_some()
            {
                return Err(NativeModelRequestError::Denied);
            }
            self.check_current()?;
            if Instant::now() >= deadline {
                return Err(NativeModelRequestError::Deadline);
            }
            let context = NativeGroupModelRequest {
                call: self.clone(),
                provider: provider.clone(),
                configuration: self.origin.configuration.clone(),
                request_id: format!("group-{}-{ordinal}", self.start.call_id.as_str()),
                deadline,
            };
            self.origin.observer.reserve_group(&context, &request)
        };
        let lease = reserve().map_err(|error| {
            observe_failure(ObserveStage::ReserveDenied);
            self.revoked.store(true, Ordering::Release);
            local_error(error)
        })?;
        observe_reserved_group_stream(
            provider.as_ref(),
            request,
            Box::new(GroupModelLease {
                call: self.clone(),
                inner: lease,
                dispatched: AtomicBool::new(false),
                deadline: matches!(
                    self.start.purpose,
                    kcoder_types::group_chat::GroupCallPurpose::FloorBid { .. }
                )
                .then_some(deadline),
            }),
        )
    }
}

pub struct NativeGroupModelRequest {
    call: Arc<NativeGroupCall>,
    provider: Arc<dyn Provider>,
    configuration: ModelConfigurationSummary,
    request_id: String,
    deadline: Instant,
}
impl NativeGroupModelRequest {
    pub fn call(&self) -> &NativeGroupCall {
        &self.call
    }
    pub fn purpose(&self) -> NativeModelRequestPurpose {
        NativeModelRequestPurpose::GroupMember
    }
    pub fn provider(&self) -> &Arc<dyn Provider> {
        &self.provider
    }
    pub fn configuration(&self) -> &ModelConfigurationSummary {
        &self.configuration
    }
    /// Personal-room escrow reserves the known context for an omitted wire limit.
    pub(super) fn unbounded_output_reservation(&self) -> Option<u32> {
        self.call.origin.unbounded_output_reservation
    }
    pub fn request_id(&self) -> &str {
        &self.request_id
    }
    /// Window used to estimate a reservation. An actual policy lease may enforce its own deadline.
    pub fn deadline(&self) -> Instant {
        self.deadline
    }

    pub fn bid_deadline(&self) -> Option<Instant> {
        matches!(
            self.call.start.purpose,
            kcoder_types::group_chat::GroupCallPurpose::FloorBid { .. }
        )
        .then_some(self.deadline)
    }
}

struct GroupModelLease {
    call: Arc<NativeGroupCall>,
    inner: Box<dyn NativeModelRequestLease>,
    dispatched: AtomicBool,
    deadline: Option<Instant>,
}
impl NativeModelRequestLease for GroupModelLease {
    fn record_usage(&mut self, usage: &Usage) -> Result<(), NativeModelRequestError> {
        self.inner.record_usage(usage).inspect_err(|_| {
            observe_failure(ObserveStage::UsageFailed);
            self.call.revoked.store(true, Ordering::Release);
        })
    }
    fn check_current(&self) -> Result<(), NativeModelRequestError> {
        // The first lease check precedes the actual transport dispatch.
        let receiving = self.dispatched.swap(true, Ordering::AcqRel);
        self.call
            .check_current_request(receiving)
            .and_then(|()| {
                self.inner
                    .check_current()
                    .inspect_err(|_| observe_failure(ObserveStage::StreamCurrentDenied))
            })
            .inspect_err(|_| self.call.revoked.store(true, Ordering::Release))
    }
    fn deadline(&self) -> Option<Instant> {
        self.inner.deadline().into_iter().chain(self.deadline).min()
    }
    fn finish(
        self: Box<Self>,
        settlement: NativeModelRequestSettlement,
    ) -> Result<(), NativeModelRequestError> {
        if matches!(
            settlement.end,
            NativeModelRequestEnd::AdmissionChanged | NativeModelRequestEnd::UsageAccountingFailed
        ) {
            observe_failure(match settlement.end {
                NativeModelRequestEnd::UsageAccountingFailed => ObserveStage::UsageSettlementFailed,
                _ => ObserveStage::AdmissionSettlementChanged,
            });
            self.call.revoked.store(true, Ordering::Release);
        }
        self.inner.finish(settlement).inspect_err(|_| {
            observe_failure(ObserveStage::FinishFailed);
            self.call.revoked.store(true, Ordering::Release);
        })
    }
}
