use super::GroupPauseWork;
use crate::group_chat::floor::FloorPolicyError;
use crate::group_chat::machine::{GroupMachineError, GroupPhaseWork, read_phase_progress};
use crate::group_chat::voting::VotingError;
use kcoder_state::group_chat::{
    GroupAppendRejection, GroupBallotError, GroupLogError, GroupMessage, GroupProjection,
    GroupProjectionRefresh, GroupProjectionRefreshError, GroupProjectionWriteError,
};
use kcoder_types::group_chat::{
    AuthorHandoff, BaselineChanged, BudgetChangeReason, BudgetExtended, Charter, CharterRevised,
    CharterUpdated, DecisionDraft, DecisionEdited, DecisionId, DecisionOption, DecisionOptionEdit,
    DecisionOptionId, DecisionRevisionRef, DecisionsConfirmed, FloorRevokeReason, FloorRevoked,
    GROUP_MIN_MEMBERS, GroupBudget, GroupEvent, GroupMemberId, GroupMemberProfile, GroupPhase,
    GroupPhaseSnapshot, GroupRoomState, MemberAdded, MemberRemoved, MemberRestored, MemberStatus,
    PauseReason, Paused, PlanConverted, PlanEditedByUser, PlanFinalized, QuestionSkipped, Resumed,
    RoomEnded, StepAbandoned, UserResolution, WorkspaceBaseline,
};
use sha2::{Digest, Sha256};
use std::fmt;

pub enum GroupRoomCommand {
    Pause,
    Resume,
    EndRoom,
    AbandonStep,
    UpdateCharter(Charter),
    /// Used after the pause's active calls have terminal receipts.
    ReleasePausedFloor,
    RemoveMember(GroupMemberId),
    RestoreMember(GroupMemberId),
    SetAuthor(GroupMemberId),
    JoinMember(Box<GroupMemberProfile>),
    ExtendBudget {
        discussion_messages: u32,
        total_tokens: u64,
    },
    ConfirmDecisions(Vec<DecisionRevisionRef>),
    EditDecision {
        decision: DecisionRevisionRef,
        question: String,
        options: Vec<DecisionOptionEdit>,
    },
    ResolveDecision {
        decision_id: DecisionId,
        option_revision: u32,
        chosen: DecisionOptionId,
        rationale: Option<String>,
    },
    /// The host resolves a tallied decision to the tally's own suggestion while model auto
    /// arbitration is on. The row records the tally as its source.
    AdoptTally(DecisionRevisionRef),
    /// The user switches model auto arbitration for the rest of the room. Allowed while
    /// paused: it changes only what the host does at the next decision gate.
    SetAutoArbitration(bool),
    SkipQuestion(u64),
    EditPlan {
        plan_version: u32,
        markdown: String,
    },
    /// Internal observation made by the active room owner.
    RecordBaseline(WorkspaceBaseline),
    /// The host checks the baseline against the admitted workspace.
    Finalize {
        plan_version: u32,
        baseline_changed: bool,
    },
    /// Records that the finalized plan was handed to one ordinary task thread. The task
    /// is created by the caller with its own permissions; this only links it. Allowed
    /// after the room is final.
    RecordPlanTask(PlanConverted),
}

#[derive(Debug)]
pub enum GroupCommandError {
    Refresh(GroupProjectionRefreshError),
    Write(GroupProjectionWriteError),
    Log(GroupLogError),
    Machine(GroupMachineError),
    Floor(FloorPolicyError),
    Ballot(GroupBallotError),
    Tally(VotingError),
    Rejected(GroupAppendRejection),
    InvalidState(&'static str),
    MissingReceipt(u64),
    MessageConflict(u64),
    Indeterminate,
}

impl fmt::Display for GroupCommandError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Refresh(error) => error.fmt(formatter),
            Self::Write(error) => error.fmt(formatter),
            Self::Log(error) => error.fmt(formatter),
            Self::Machine(error) => error.fmt(formatter),
            Self::Floor(error) => error.fmt(formatter),
            Self::Ballot(error) => error.fmt(formatter),
            Self::Tally(error) => error.fmt(formatter),
            Self::Rejected(error) => write!(formatter, "group log refused the write: {error:?}"),
            Self::InvalidState(reason) => formatter.write_str(reason),
            Self::MissingReceipt(sequence) => {
                write!(
                    formatter,
                    "the confirmed event at {sequence} has no receipt"
                )
            }
            Self::MessageConflict(sequence) => {
                write!(
                    formatter,
                    "the message id already belongs to row {sequence}"
                )
            }
            Self::Indeterminate => formatter.write_str("the message's prior outcome is unknown"),
        }
    }
}

impl std::error::Error for GroupCommandError {}

impl From<GroupProjectionRefreshError> for GroupCommandError {
    fn from(error: GroupProjectionRefreshError) -> Self {
        Self::Refresh(error)
    }
}

impl From<GroupProjectionWriteError> for GroupCommandError {
    fn from(error: GroupProjectionWriteError) -> Self {
        Self::Write(error)
    }
}

impl From<GroupLogError> for GroupCommandError {
    fn from(error: GroupLogError) -> Self {
        Self::Log(error)
    }
}

impl From<GroupMachineError> for GroupCommandError {
    fn from(error: GroupMachineError) -> Self {
        Self::Machine(error)
    }
}

impl From<FloorPolicyError> for GroupCommandError {
    fn from(error: FloorPolicyError) -> Self {
        Self::Floor(error)
    }
}

pub(super) fn check_current(
    report: &GroupProjectionRefresh,
    expected_sequence: u64,
) -> Result<(), GroupCommandError> {
    match report.write_rejection(expected_sequence) {
        Some(rejection) => Err(GroupCommandError::Rejected(rejection)),
        None => Ok(()),
    }
}

/// A plan is handed to a task only once it is final, and each request and task is
/// recorded once; the fold enforces the same rules.
fn plan_task(
    projection: &GroupProjection,
    converted: PlanConverted,
) -> Result<GroupEvent, GroupCommandError> {
    use GroupCommandError::InvalidState;
    converted
        .validate_shape()
        .map_err(|_| InvalidState("the plan task identity is invalid"))?;
    let room = projection
        .room()
        .ok_or(InvalidState("group room is missing"))?;
    if !matches!(room.phase, GroupPhase::Finalized | GroupPhase::Closed) {
        return Err(InvalidState(
            "only a finalized plan can be handed to a task",
        ));
    }
    let finalized = projection
        .plan_version(converted.plan_version)
        .filter(|plan| plan.finalized.is_some() && plan.sha256 == converted.plan_sha256);
    if finalized.is_none() {
        return Err(InvalidState("the task does not name the finalized plan"));
    }
    if projection
        .plan_conversion(&converted.client_request_id)
        .is_some()
        || projection.plan_task_recorded(&converted.task_thread_id)
    {
        return Err(InvalidState("the plan task is already recorded"));
    }
    Ok(GroupEvent::PlanConverted(converted))
}

pub(super) fn open_room(
    projection: &GroupProjection,
) -> Result<&GroupRoomState, GroupCommandError> {
    let room = projection
        .room()
        .ok_or(GroupCommandError::InvalidState("group room is missing"))?;
    if matches!(room.phase, GroupPhase::Closed | GroupPhase::Finalized) {
        return Err(GroupCommandError::InvalidState("group room is read-only"));
    }
    Ok(room)
}

pub(super) fn pause_work(
    projection: &GroupProjection,
) -> Result<GroupPauseWork, GroupCommandError> {
    let room = open_room(projection)?;
    if room.paused.is_none() {
        return Err(GroupCommandError::InvalidState("group room is running"));
    }
    let calls: Vec<_> = projection
        .unresolved_calls()
        .filter(|call| {
            !super::super::consult::allowed_during_pause(projection, &call.start.purpose)
        })
        .map(|call| call.start.call_id.clone())
        .collect();
    if !calls.is_empty() {
        return Ok(GroupPauseWork::CancelCalls(calls));
    }
    if let Some(grant) = &room.floor.holder {
        return Ok(GroupPauseWork::RevokeFloor(FloorRevoked {
            token: grant.token.clone(),
            member_id: grant.member_id.clone(),
            reason: FloorRevokeReason::RoomPaused,
        }));
    }
    Ok(GroupPauseWork::Drained)
}

pub(super) fn plan(
    projection: &GroupProjection,
    command: GroupRoomCommand,
) -> Result<GroupEvent, GroupCommandError> {
    use GroupCommandError::InvalidState;
    use GroupRoomCommand as Command;
    if let Command::RecordPlanTask(converted) = command {
        return plan_task(projection, converted);
    }
    let room = if let Command::UpdateCharter(ref charter) = command
        && let Some(asked) = projection.pending_meeting_revision()
    {
        let room = projection
            .room()
            .ok_or(InvalidState("group room is missing"))?;
        let mut expected = room.charter.clone();
        expected.corrections.push(asked.revision_instruction());
        if charter != &expected {
            return Err(InvalidState(
                "revision differs from the chair's accepted request",
            ));
        }
        room
    } else {
        open_room(projection)?
    };
    if room.paused.is_some()
        && matches!(
            &command,
            Command::ConfirmDecisions(_)
                | Command::EditDecision { .. }
                | Command::ResolveDecision { .. }
                | Command::AdoptTally(_)
                | Command::SkipQuestion(_)
                | Command::EditPlan { .. }
                | Command::Finalize { .. }
        )
    {
        return Err(InvalidState(
            "resume the group before changing decisions or the plan",
        ));
    }
    match command {
        Command::RecordBaseline(current) => {
            if room.baseline == current || room.paused.is_some() {
                return Err(InvalidState("there is no active group baseline change"));
            }
            Ok(GroupEvent::BaselineChanged(BaselineChanged {
                previous: room.baseline.clone(),
                current,
            }))
        }
        Command::Pause if room.paused.is_none() => Ok(GroupEvent::Paused(Paused {
            reason: PauseReason::User,
        })),
        Command::Pause => Err(InvalidState("group room is already paused")),
        Command::Resume => {
            let reason = room.paused.ok_or(InvalidState("group room is running"))?;
            if pause_work(projection)? != GroupPauseWork::Drained {
                return Err(InvalidState("group room is still draining"));
            }
            let online = room
                .members
                .iter()
                .filter(|member| {
                    matches!(member.status, MemberStatus::Online {}) && member.profile.deliberates()
                })
                .count();
            if online < GROUP_MIN_MEMBERS {
                return Err(InvalidState("too few group members are online"));
            }
            Ok(GroupEvent::Resumed(Resumed { reason }))
        }
        Command::ReleasePausedFloor => match pause_work(projection)? {
            GroupPauseWork::RevokeFloor(revoke) => Ok(GroupEvent::FloorRevoked(revoke)),
            _ => Err(InvalidState("the paused floor cannot be released yet")),
        },
        Command::RemoveMember(member_id) => {
            if !room.members.iter().any(|member| {
                member.profile.member_id == member_id
                    && !matches!(member.status, MemberStatus::Removed {})
            }) {
                return Err(InvalidState("only a current member can be removed"));
            }
            Ok(GroupEvent::MemberRemoved(MemberRemoved { member_id }))
        }
        Command::RestoreMember(member_id) => {
            if !room.members.iter().any(|member| {
                member.profile.member_id == member_id
                    && matches!(member.status, MemberStatus::Offline { .. })
            }) {
                return Err(InvalidState("only an offline member can be restored"));
            }
            if projection
                .unresolved_calls()
                .any(|call| call.start.member_id == member_id)
            {
                return Err(InvalidState(
                    "the offline member still has an unsettled call",
                ));
            }
            Ok(GroupEvent::MemberRestored(MemberRestored { member_id }))
        }
        Command::UpdateCharter(mut charter) => {
            // The source conversation is fixed at creation; an update never changes it.
            charter.source = room.charter.source.clone();
            if charter == room.charter {
                return Err(InvalidState("the charter has not changed"));
            }
            let revision = room
                .charter_revision
                .checked_add(1)
                .ok_or(InvalidState("group charter revision exhausted"))?;
            let discussion = if CharterUpdated::returns_to_discussion(room.phase) {
                Some(GroupPhaseSnapshot {
                    phase: GroupPhase::Discussing,
                    charter_revision: revision,
                    phase_generation: room
                        .phase_generation
                        .checked_add(1)
                        .ok_or(InvalidState("group phase generation exhausted"))?,
                    input_event_watermark: projection.applied_through(),
                })
            } else {
                None
            };
            Ok(GroupEvent::CharterUpdated(CharterUpdated {
                from: room.phase,
                revised: CharterRevised { revision, charter },
                discussion,
                voided_ballot_revision: projection
                    .open_voting()
                    .map(|round| round.opened.ballot_revision),
                voided_plan_version: room.plan.as_ref().map(|plan| plan.version),
                released_floor: room.floor.holder.as_ref().map(|grant| grant.token.clone()),
            }))
        }
        Command::JoinMember(member) => {
            if room.phase != GroupPhase::Discussing && room.paused.is_none() {
                return Err(InvalidState(
                    "a group member can join only during discussion or while paused",
                ));
            }
            if !member.deliberates() {
                return Err(InvalidState("a recorder can only be chosen at creation"));
            }
            Ok(GroupEvent::MemberJoined(MemberAdded { member: *member }))
        }
        Command::EndRoom => Ok(GroupEvent::RoomEnded(RoomEnded {
            closed_from: room.phase,
            released_floor: room.floor.holder.as_ref().map(|grant| grant.token.clone()),
            cancelled_quiet_at: room
                .floor
                .quiet
                .as_ref()
                .map(|quiet| quiet.started_at_sequence),
            voided_ballot_revision: projection
                .open_voting()
                .map(|round| round.opened.ballot_revision),
        })),
        Command::AbandonStep => {
            if !StepAbandoned::supports(room.phase) {
                return Err(InvalidState("this group phase cannot be abandoned"));
            }
            let next_generation = room
                .phase_generation
                .checked_add(1)
                .ok_or(InvalidState("group phase generation exhausted"))?;
            // Only a limited discussion gets the bonus; an unlimited one stays unlimited.
            let discussion_message_limit = StepAbandoned::discussion_bonus(room.phase)
                .zip(room.budget.discussion_messages)
                .map(|(bonus, limit)| {
                    limit
                        .checked_add(bonus)
                        .ok_or(InvalidState("group budget overflow"))
                })
                .transpose()?;
            Ok(GroupEvent::StepAbandoned(StepAbandoned {
                from: room.phase,
                snapshot: GroupPhaseSnapshot {
                    phase: GroupPhase::Discussing,
                    charter_revision: room.charter_revision,
                    phase_generation: next_generation,
                    input_event_watermark: projection.applied_through(),
                },
                voided_ballot_revision: projection
                    .open_voting()
                    .map(|round| round.opened.ballot_revision),
                voided_plan_version: room.plan.as_ref().map(|plan| plan.version),
                discussion_message_limit,
            }))
        }
        Command::SetAuthor(member_id) => {
            // The author arbitrates and writes the plan, so it is always a deliberating
            // member. The recorder only keeps the record and never takes that role.
            if member_id == room.author
                || !room.members.iter().any(|member| {
                    member.profile.member_id == member_id
                        && member.profile.deliberates()
                        && matches!(member.status, MemberStatus::Online {})
                })
            {
                return Err(InvalidState(
                    "choose a different online deliberating member as author",
                ));
            }
            Ok(GroupEvent::AuthorHandoff(AuthorHandoff { member_id }))
        }
        Command::ExtendBudget {
            discussion_messages,
            total_tokens,
        } => {
            if discussion_messages == 0 && total_tokens == 0 {
                return Err(InvalidState("budget extension is empty"));
            }
            let budget = GroupBudget {
                discussion_messages: raise_limit(
                    room.budget.discussion_messages,
                    discussion_messages,
                    u32::checked_add,
                )?,
                total_tokens: raise_limit(
                    room.budget.total_tokens,
                    total_tokens,
                    u64::checked_add,
                )?,
                ..room.budget
            };
            Ok(GroupEvent::BudgetExtended(BudgetExtended {
                budget,
                reason: BudgetChangeReason::UserExtended,
            }))
        }
        Command::ConfirmDecisions(decisions) => {
            let GroupPhaseWork::DecisionConfirmation(gate) = read_phase_progress(projection)?.work
            else {
                return Err(InvalidState("group room is not confirming decisions"));
            };
            if gate.confirmed
                || decisions.len() != gate.decisions.len()
                || !gate
                    .decisions
                    .iter()
                    .all(|reference| decisions.contains(reference))
            {
                return Err(InvalidState(
                    "confirmation must cover every current decision revision",
                ));
            }
            Ok(GroupEvent::DecisionsConfirmed(DecisionsConfirmed {
                decisions,
            }))
        }
        Command::EditDecision {
            decision,
            question,
            options,
        } => {
            let current = match read_phase_progress(projection)?.work {
                GroupPhaseWork::DecisionConfirmation(gate) => gate.decisions.contains(&decision),
                GroupPhaseWork::Voting(_) => projection
                    .open_voting()
                    .is_some_and(|round| round.opened.decisions.contains(&decision)),
                _ => return Err(InvalidState("group room is not editing decisions")),
            };
            if !current || !(2..=64).contains(&options.len()) {
                return Err(InvalidState("decision revision or option count is invalid"));
            }
            let previous = room
                .decisions
                .iter()
                .find(|item| item.draft.decision_id == decision.decision_id)
                .ok_or(InvalidState("decision is no longer present"))?;
            let revision = decision
                .option_revision
                .checked_add(1)
                .ok_or(InvalidState("decision revision overflow"))?;
            let options = options
                .into_iter()
                .enumerate()
                .map(|(index, option)| {
                    let option_id = match option.option_id {
                        Some(id)
                            if previous.draft.options.iter().any(|old| old.option_id == id) =>
                        {
                            id
                        }
                        Some(_) => {
                            return Err(InvalidState(
                                "decision option identity does not belong to the current revision",
                            ));
                        }
                        None => DecisionOptionId::new(format!("edited-{revision}-{}", index + 1)),
                    };
                    Ok(DecisionOption {
                        option_id,
                        label: option.label,
                        detail: option.detail,
                    })
                })
                .collect::<Result<Vec<_>, _>>()?;
            let draft = DecisionDraft {
                decision_id: decision.decision_id,
                option_revision: revision,
                question,
                options,
            };
            draft.validate_shape().map_err(InvalidState)?;
            Ok(GroupEvent::DecisionEdited(DecisionEdited { draft }))
        }
        Command::ResolveDecision {
            decision_id,
            option_revision,
            chosen,
            rationale,
        } => {
            let GroupPhaseWork::DecisionResolution { pending } =
                read_phase_progress(projection)?.work
            else {
                return Err(InvalidState("group room is not resolving decisions"));
            };
            if !pending.contains(&DecisionRevisionRef {
                decision_id: decision_id.clone(),
                option_revision,
            }) {
                return Err(InvalidState("decision revision is not pending resolution"));
            }
            let overrode_tally = room
                .decisions
                .iter()
                .find(|decision| decision.draft.decision_id == decision_id)
                .and_then(|decision| decision.tally.as_ref())
                .and_then(|tally| tally.suggested.as_ref())
                .is_some_and(|suggested| suggested != &chosen);
            Ok(GroupEvent::DecisionResolved(UserResolution {
                source: Default::default(),
                decision_id,
                option_revision,
                chosen,
                overrode_tally,
                adopted_without_user: false,
                adjudicator: None,
                rationale,
            }))
        }
        Command::AdoptTally(decision) => {
            let GroupPhaseWork::DecisionResolution { pending } =
                read_phase_progress(projection)?.work
            else {
                return Err(InvalidState("group room is not resolving decisions"));
            };
            if !room.policy.auto_adopt_decisions || !pending.contains(&decision) {
                return Err(InvalidState("decision revision is not pending adoption"));
            }
            let chosen = room
                .decisions
                .iter()
                .find(|item| item.draft.decision_id == decision.decision_id)
                .and_then(|item| item.tally.as_ref())
                .and_then(|tally| tally.suggested.clone())
                .ok_or(InvalidState("the tally suggests nothing to adopt"))?;
            Ok(GroupEvent::DecisionResolved(UserResolution {
                decision_id: decision.decision_id,
                option_revision: decision.option_revision,
                chosen,
                overrode_tally: false,
                adopted_without_user: false,
                adjudicator: None,
                rationale: None,
                source: kcoder_types::group_chat::ResolutionSource::Tally,
            }))
        }
        Command::SetAutoArbitration(enabled) => {
            if room.policy.auto_adopt_decisions == enabled {
                return Err(InvalidState(
                    "model auto arbitration already has this value",
                ));
            }
            Ok(GroupEvent::AutoArbitrationChanged(
                kcoder_types::group_chat::AutoArbitrationChanged { enabled },
            ))
        }
        Command::SkipQuestion(message_sequence) => {
            if room.phase != GroupPhase::Discussing
                || !matches!(projection.message_at(message_sequence), Some(GroupMessage::Member(question))
                    if question.accepted.content.question_for_user && question.question_skipped_at.is_none())
                || projection.messages().any(|message| {
                    matches!(message, GroupMessage::User(user)
                    if user.sequence > message_sequence)
                })
            {
                return Err(InvalidState("question is no longer open"));
            }
            Ok(GroupEvent::QuestionSkipped(QuestionSkipped {
                message_sequence,
            }))
        }
        Command::Finalize {
            plan_version,
            baseline_changed,
        } => {
            let GroupPhaseWork::Finalization { plan } = read_phase_progress(projection)?.work
            else {
                return Err(InvalidState("group room is not awaiting finalization"));
            };
            let live = room
                .plan
                .as_ref()
                .filter(|live| {
                    live.version == plan_version
                        && live.version == plan.version
                        && live.sha256 == plan.sha256
                })
                .ok_or(InvalidState("the plan version has changed"))?;
            Ok(GroupEvent::PlanFinalized(PlanFinalized {
                version: live.version,
                sha256: live.sha256.clone(),
                edited_by_user_after_audit: live.edited_by_user_after_audit,
                baseline_changed,
            }))
        }
        // Handled before the room is required to be open.
        Command::RecordPlanTask(_) => Err(InvalidState("the plan task is already handled")),
        Command::EditPlan {
            plan_version,
            markdown,
        } => {
            let GroupPhaseWork::Finalization { plan } = read_phase_progress(projection)?.work
            else {
                return Err(InvalidState("group room is not awaiting finalization"));
            };
            if plan.version != plan_version
                || markdown.trim().is_empty()
                || markdown.len() > 128 * 1024
            {
                return Err(InvalidState("the plan version or edit is invalid"));
            }
            let version = projection
                .plan_versions()
                .map(|fact| fact.version)
                .max()
                .unwrap_or(plan_version)
                .checked_add(1)
                .ok_or(InvalidState("plan version overflow"))?;
            Ok(GroupEvent::PlanEditedByUser(PlanEditedByUser {
                previous_version: plan_version,
                version,
                sha256: format!("{:x}", Sha256::digest(markdown.as_bytes())),
                markdown,
            }))
        }
    }
}

/// Raise a limited budget item by `amount`. An unlimited item has nothing to raise, so
/// only a zero amount leaves it unchanged.
fn raise_limit<T: Copy + Default + PartialEq>(
    limit: Option<T>,
    amount: T,
    add: fn(T, T) -> Option<T>,
) -> Result<Option<T>, GroupCommandError> {
    match limit {
        Some(limit) => add(limit, amount)
            .map(Some)
            .ok_or(GroupCommandError::InvalidState("group budget overflow")),
        None if amount == T::default() => Ok(None),
        None => Err(GroupCommandError::InvalidState(
            "this group budget item has no limit to extend",
        )),
    }
}
