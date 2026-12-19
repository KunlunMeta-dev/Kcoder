//! Known event payloads. One macro list drives the enum, the kind labels, decoding and
//! validation, so a new event cannot be added to one of them and missed by another.
use super::ballots::{BallotsRevealed, VotingOpened, VotingVoided};
use super::budget::GroupBudget;
use super::calls::{CallSettled, CallSettledWire, CallStarted};
use super::decisions::{DecisionEdited, DecisionRemoved, DecisionsConfirmed, UserResolution};
use super::floor::{BidsCleared, FloorGrant, FloorRevoked, QuietCancelled, QuietStarted};
use super::ids::{ClientMessageId, FloorToken, GroupMemberId};
use super::plan::{PlanConverted, PlanEditedByUser, PlanFinalized, PlanVoided};
use super::room::{
    Charter, GroupMemberProfile, GroupPhase, GroupPhaseSnapshot, GroupRoomConfiguration,
    OfflineReason, PauseReason, WorkspaceBaseline,
};
use super::shape::{Shape, filled, redacted_debug, require};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CharterRevised {
    pub revision: u32,
    pub charter: Charter,
}

redacted_debug!(CharterRevised);

impl CharterRevised {
    pub fn validate_shape(&self) -> Shape {
        require(self.revision > 0, "charter revision must be positive")?;
        require(self.charter.has_topic(), "a charter revision needs a topic")?;
        self.charter.validate_shape()
    }
}

/// The charter and all superseded work change at one confirmed event.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CharterUpdated {
    pub from: GroupPhase,
    pub revised: CharterRevised,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub discussion: Option<GroupPhaseSnapshot>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub voided_ballot_revision: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub voided_plan_version: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub released_floor: Option<FloorToken>,
}

redacted_debug!(CharterUpdated);

impl CharterUpdated {
    pub const fn returns_to_discussion(from: GroupPhase) -> bool {
        !matches!(from, GroupPhase::Configuring | GroupPhase::Discussing)
    }

    pub fn validate_shape(&self) -> Shape {
        self.revised.validate_shape()?;

        if let Some(snapshot) = &self.discussion {
            snapshot.validate_shape()?;
            require(
                snapshot.phase == GroupPhase::Discussing
                    && snapshot.charter_revision == self.revised.revision,
                "charter update needs a discussion snapshot for its revision",
            )?;
        }
        require(
            self.discussion.is_some() == Self::returns_to_discussion(self.from)
                && self
                    .voided_ballot_revision
                    .is_none_or(|revision| revision > 0 && self.from == GroupPhase::Voting)
                && self.voided_plan_version.is_none_or(|version| version > 0)
                && self
                    .released_floor
                    .as_ref()
                    .is_none_or(|token| self.from == GroupPhase::Discussing && token.is_valid()),
            "charter update consequences do not fit the phase",
        )
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum PhaseChangeReason {
    Completed,
    Skipped,
    UserAdvanced,
    UserAbandoned,
    CharterRevised,
    PlanReturned,
    DecisionEdited,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PhaseChanged {
    pub from: GroupPhase,
    pub snapshot: GroupPhaseSnapshot,
    pub reason: PhaseChangeReason,
}

impl PhaseChanged {
    pub fn validate_shape(&self) -> Shape {
        self.snapshot.validate_shape()?;
        require(self.from != self.snapshot.phase, "phase did not change")
    }
}

/// One confirmed retreat to discussion, including the consequences for the superseded work.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StepAbandoned {
    pub from: GroupPhase,
    pub snapshot: GroupPhaseSnapshot,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub voided_ballot_revision: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub voided_plan_version: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub discussion_message_limit: Option<u32>,
}

impl StepAbandoned {
    pub const fn supports(phase: GroupPhase) -> bool {
        matches!(
            phase,
            GroupPhase::Proposing
                | GroupPhase::Reviewing
                | GroupPhase::ListingDecisions
                | GroupPhase::Voting
                | GroupPhase::Drafting
                | GroupPhase::Auditing
        )
    }

    pub const fn discussion_bonus(phase: GroupPhase) -> Option<u32> {
        match phase {
            GroupPhase::Drafting | GroupPhase::Auditing => Some(5),
            _ => None,
        }
    }

    pub fn validate_shape(&self) -> Shape {
        self.snapshot.validate_shape()?;
        require(
            Self::supports(self.from) && self.snapshot.phase == GroupPhase::Discussing,
            "abandonment must return a supported phase to discussion",
        )?;
        require(
            self.voided_ballot_revision
                .is_none_or(|revision| revision > 0 && self.from == GroupPhase::Voting)
                && self.voided_plan_version.is_none_or(|version| {
                    version > 0 && Self::discussion_bonus(self.from).is_some()
                })
                // An unlimited discussion has no limit to raise, so the fold checks the
                // exact value against the room; only phases with a bonus may carry one.
                && (self.discussion_message_limit.is_none()
                    || Self::discussion_bonus(self.from).is_some()),
            "abandonment consequences do not fit the phase",
        )
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Paused {
    pub reason: PauseReason,
}

/// `reason` is the pause this resume ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Resumed {
    pub reason: PauseReason,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum BudgetChangeReason {
    UserExtended,
    StepAbandoned,
}

/// Holds the resulting budget, not a delta, so a fold never has to re-add amounts.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BudgetExtended {
    pub budget: GroupBudget,
    pub reason: BudgetChangeReason,
}

impl BudgetExtended {
    pub fn validate_shape(&self) -> Shape {
        self.budget.validate_shape()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BaselineChanged {
    pub previous: WorkspaceBaseline,
    pub current: WorkspaceBaseline,
}

impl BaselineChanged {
    pub fn validate_shape(&self) -> Shape {
        self.previous.validate_shape()?;
        self.current.validate_shape()?;
        require(self.previous != self.current, "baseline did not change")
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RoomClosed {
    pub closed_from: GroupPhase,
}

/// The owner ended the room, including the exact floor and private round it superseded.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RoomEnded {
    pub closed_from: GroupPhase,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub released_floor: Option<FloorToken>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cancelled_quiet_at: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub voided_ballot_revision: Option<u32>,
}

impl RoomEnded {
    pub fn validate_shape(&self) -> Shape {
        require(
            !matches!(self.closed_from, GroupPhase::Closed | GroupPhase::Finalized),
            "only an open room can be ended",
        )?;
        require(
            self.released_floor
                .as_ref()
                .is_none_or(|token| self.closed_from == GroupPhase::Discussing && token.is_valid())
                && self.cancelled_quiet_at.is_none_or(|sequence| {
                    self.closed_from == GroupPhase::Discussing && sequence > 0
                })
                && self
                    .voided_ballot_revision
                    .is_none_or(|revision| self.closed_from == GroupPhase::Voting && revision > 0),
            "room ending facts do not fit the phase",
        )
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemberAdded {
    pub member: GroupMemberProfile,
}

impl MemberAdded {
    pub fn validate_shape(&self) -> Shape {
        self.member.validate_shape()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemberRemoved {
    pub member_id: GroupMemberId,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemberOffline {
    pub member_id: GroupMemberId,
    pub reason: OfflineReason,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemberRestored {
    pub member_id: GroupMemberId,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum AuthorChangeReason {
    UserSelected,
    PreviousAuthorFailed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AuthorChanged {
    pub member_id: GroupMemberId,
    pub reason: AuthorChangeReason,
}

/// The owner chose a different author. Unfinished author work before this row is superseded.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AuthorHandoff {
    pub member_id: GroupMemberId,
}

macro_rules! member_identity_shape {
    ($($name:ident),+) => {
        $(impl $name {
            pub fn validate_shape(&self) -> Shape {
                require(self.member_id.is_valid(), "member id is invalid")
            }
        })+
    };
}
member_identity_shape!(
    MemberRemoved,
    MemberOffline,
    MemberRestored,
    AuthorChanged,
    AuthorHandoff
);

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UserMessage {
    pub client_message_id: ClientMessageId,
    pub content: String,
    /// In message order, which is also the forced speaking order.
    pub mentions: Vec<GroupMemberId>,
    pub interrupt: bool,
}

redacted_debug!(UserMessage);

impl UserMessage {
    pub fn validate_shape(&self) -> Shape {
        require(
            self.client_message_id.is_valid(),
            "client message id is invalid",
        )?;
        require(filled(&self.content), "user message is empty")?;
        require(
            self.mentions.iter().all(GroupMemberId::is_valid),
            "user mention is invalid",
        )
    }
}

/// A consultation from the user. It is recorded so every answer can be accounted for and
/// recovered, and it never enters a meeting call's context. Empty `targets` asks the
/// recorder, or the author in a room without one; otherwise each named member answers.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ConsultAsked {
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub meeting_follow_up: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_sequence: Option<u64>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub attachments: Vec<String>,
    pub client_request_id: ClientMessageId,
    pub question: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub targets: Vec<GroupMemberId>,
}

redacted_debug!(ConsultAsked);

/// The owner switched model auto arbitration for the rest of the room. The new value
/// replaces `GroupRoomPolicy::auto_adopt_decisions` in the folded room.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AutoArbitrationChanged {
    pub enabled: bool,
}

/// The earlier Windows policy switch, retained in its original wire form.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AdjudicationModeChanged {
    pub automatic: bool,
}

/// Longest consultation question, in characters.
pub const GROUP_MAX_CONSULT_QUESTION_CHARS: usize = 4_000;

/// A named task is delimited by roster mentions, in message order.
pub fn chat_assignments<'a>(
    room: &'a super::GroupRoomState,
    text: &'a str,
) -> Vec<(&'a GroupMemberId, &'a str)> {
    let mut mentions = Vec::new();
    for (start, _) in text.match_indices('@') {
        let rest = &text[start + 1..];
        let mut matches = room.members.iter().filter(|m| {
            let name = m.profile.display_name.as_str();
            !name.is_empty()
                && rest.strip_prefix(name).is_some_and(|tail| {
                    tail.is_empty()
                        || tail.starts_with(char::is_whitespace)
                        || tail.starts_with(['，', ',', '：', ':'])
                })
        });
        if let Some(m) = matches.next()
            && matches.next().is_none()
        {
            mentions.push((
                start,
                start + 1 + m.profile.display_name.len(),
                &m.profile.member_id,
            ));
        }
    }
    mentions
        .iter()
        .enumerate()
        .map(|(i, (_, from, id))| {
            let to = mentions.get(i + 1).map_or(text.len(), |m| m.0);
            (
                *id,
                text[*from..to].trim_matches(|c: char| c.is_whitespace() || "，,：:".contains(c)),
            )
        })
        .collect()
}

/// Only a chair-authored assignment line can dispatch another member.
pub fn chair_assignments<'a>(
    room: &'a super::GroupRoomState,
    text: &'a str,
) -> Vec<(&'a GroupMemberId, &'a str)> {
    text.lines()
        .map(str::trim)
        .filter(|line| line.starts_with('@'))
        .flat_map(|line| chat_assignments(room, line))
        .filter(|(id, task)| {
            **id != room.author && room.recorder() != Some(*id) && !task.is_empty()
        })
        .collect()
}

impl ConsultAsked {
    pub fn redirects_chat(&self) -> bool {
        let text = self.question.trim_start().to_lowercase();
        self.meeting_follow_up
            && self.targets.is_empty()
            && self.source_sequence.is_none()
            && [
                "搞错了",
                "换个方向",
                "改为",
                "改成",
                "换成",
                "更正：",
                "更正:",
                "correction:",
                "change the topic to ",
                "switch to ",
            ]
            .iter()
            .any(|prefix| text.starts_with(prefix))
            && !text.ends_with(['?', '？'])
    }

    /// In ordinary chat, explicitly addressing just the host keeps its dispatch authority.
    pub fn chair_can_delegate(&self, room: &super::GroupRoomState) -> bool {
        self.meeting_follow_up
            && room.phase == super::GroupPhase::Configuring
            && self.source_sequence.is_none()
            && (self.targets.is_empty()
                || self.targets.as_slice() == std::slice::from_ref(&room.author))
    }

    pub fn routes_through_chair(&self) -> bool {
        self.meeting_follow_up && self.targets.is_empty()
    }

    pub fn revision_instruction(&self) -> String {
        if self.attachments.is_empty() {
            self.question.clone()
        } else {
            format!("{}\n{}", self.question, self.attachments.join("\n"))
        }
    }

    pub fn valid_attachment_paths(&self, room: &super::GroupRoomId) -> bool {
        let tag = room
            .as_str()
            .encode_utf16()
            .fold(0x811c9dc5u32, |hash, unit| {
                (hash ^ u32::from(unit)).wrapping_mul(0x01000193)
            });
        let prefix = format!("group-attachments/{tag:08x}-");
        self.attachments.iter().all(|path| {
            path.strip_prefix(&prefix).is_some_and(|name| {
                !name.is_empty()
                    && name.encode_utf16().count() <= 160
                    && !name.ends_with(['.', ' '])
                    && !name
                        .chars()
                        .any(|c| c.is_control() || r#"<>:"/\|?*"#.contains(c))
            })
        })
    }

    pub fn validate_shape(&self) -> Shape {
        require(
            self.client_request_id.is_valid(),
            "client request id is invalid",
        )?;
        require(
            filled(&self.question)
                && self.question.chars().count() <= GROUP_MAX_CONSULT_QUESTION_CHARS,
            "consultation question is empty or too long",
        )?;
        require(
            self.attachments.len() <= 16
                && super::shape::all_unique(self.attachments.iter())
                && self.targets.len() <= super::room::GROUP_MAX_MEMBERS + 1
                && self.targets.iter().all(GroupMemberId::is_valid)
                && super::shape::all_unique(self.targets.iter()),
            "consultation targets are invalid",
        )
    }
}

/// Public, bounded activity of a meeting participant.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum GroupWorkActivity {
    Preparing,
    Reading,
    Searching,
    Checking,
    Submitting,
    Streaming,
    ChairCheckIn,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CallActivity {
    pub call_id: super::GroupCallId,
    pub activity: GroupWorkActivity,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub plan: Vec<String>,
    pub step: usize,
    /// A short public caption from the member, scoped to the current direction.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub caption: Option<String>,
    /// A completed reply to the user message identified by instruction_sequence.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub direct_answer: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub instruction_sequence: Option<u64>,
}
impl CallActivity {
    pub fn validate_shape(&self) -> Shape {
        let short_line = |s: &str, limit| {
            !s.trim().is_empty() && s.chars().count() <= limit && !s.chars().any(char::is_control)
        };
        require(
            self.call_id.is_valid()
                && self.plan.len() <= 5
                && self.caption.as_deref().is_none_or(|s| short_line(s, 96))
                && self
                    .direct_answer
                    .as_deref()
                    .is_none_or(|s| self.instruction_sequence.is_some() && short_line(s, 240))
                && self.plan.iter().all(|s| {
                    !s.trim().is_empty()
                        && s.chars().count() <= 96
                        && !s.chars().any(char::is_control)
                })
                && self.step < self.plan.len().max(1)
                && self.instruction_sequence != Some(0),
            "invalid work update",
        )
    }
}

/// The user dismissed the question raised by the message at this sequence.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct QuestionSkipped {
    pub message_sequence: u64,
}

impl QuestionSkipped {
    pub fn validate_shape(&self) -> Shape {
        require(
            self.message_sequence > 0,
            "question sequence must be positive",
        )
    }
}

/// Decoding a payload from the durable log. `CallSettled` takes a private route because
/// it has no public `Deserialize`.
trait DurablePayload: Sized {
    fn decode(payload: Value) -> serde_json::Result<Self>;
}

impl<T: DeserializeOwned> DurablePayload for T {
    fn decode(payload: Value) -> serde_json::Result<Self> {
        serde_json::from_value(payload)
    }
}

impl DurablePayload for CallSettled {
    fn decode(payload: Value) -> serde_json::Result<Self> {
        serde_json::from_value::<CallSettledWire>(payload).map(Into::into)
    }
}

macro_rules! group_events {
    ($($name:ident($payload:ty)),+ $(,)?) => {
        /// A typed event of the current schema version. Its wire form is `kind` and
        /// `payload`, written through [`super::GroupEventEnvelope`], which is also the
        /// only decoder: there is no public `Deserialize`.
        #[derive(Clone, PartialEq, Eq, Serialize)]
        #[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
        #[serde(tag = "kind", content = "payload")]
        pub enum GroupEvent {
            $($name($payload),)+
        }

        #[derive(Debug, Clone, Copy, PartialEq, Eq)]
        pub enum GroupEventKind {
            $($name,)+
        }

        impl GroupEventKind {
            pub const ALL: &'static [Self] = &[$(Self::$name,)+];

            pub fn as_str(self) -> &'static str {
                match self {
                    $(Self::$name => stringify!($name),)+
                }
            }

            pub fn parse(label: &str) -> Option<Self> {
                match label {
                    $(stringify!($name) => Some(Self::$name),)+
                    _ => None,
                }
            }
        }

        impl GroupEvent {
            pub fn kind(&self) -> GroupEventKind {
                match self {
                    $(Self::$name(_) => GroupEventKind::$name,)+
                }
            }

            pub fn validate_shape(&self) -> Shape {
                match self {
                    $(Self::$name(payload) => payload.validate_shape(),)+
                }
            }

            pub(super) fn decode(
                kind: GroupEventKind,
                payload: Value,
            ) -> serde_json::Result<Self> {
                match kind {
                    $(GroupEventKind::$name => {
                        <$payload as DurablePayload>::decode(payload).map(Self::$name)
                    })+
                }
            }
        }
    };
}

macro_rules! always_valid_shape {
    ($($name:ident),+) => {
        $(impl $name {
            pub fn validate_shape(&self) -> Shape {
                Ok(())
            }
        })+
    };
}
always_valid_shape!(
    Paused,
    Resumed,
    RoomClosed,
    AutoArbitrationChanged,
    AdjudicationModeChanged
);

group_events!(
    RoomCreated(GroupRoomConfiguration),
    CharterRevised(CharterRevised),
    CharterUpdated(CharterUpdated),
    PhaseChanged(PhaseChanged),
    StepAbandoned(StepAbandoned),
    Paused(Paused),
    Resumed(Resumed),
    BudgetExtended(BudgetExtended),
    BaselineChanged(BaselineChanged),
    RoomClosed(RoomClosed),
    RoomEnded(RoomEnded),
    MemberAdded(MemberAdded),
    MemberJoined(MemberAdded),
    MemberRemoved(MemberRemoved),
    MemberOffline(MemberOffline),
    MemberRestored(MemberRestored),
    AuthorChanged(AuthorChanged),
    AuthorHandoff(AuthorHandoff),
    UserMessage(UserMessage),
    QuestionSkipped(QuestionSkipped),
    ConsultAsked(ConsultAsked),
    RecorderAsked(super::legacy_recorder::RecorderAsked),
    AutoArbitrationChanged(AutoArbitrationChanged),
    AdjudicationModeChanged(AdjudicationModeChanged),
    FloorGranted(FloorGrant),
    FloorRevoked(FloorRevoked),
    BidsCleared(BidsCleared),
    QuietStarted(QuietStarted),
    QuietCancelled(QuietCancelled),
    DecisionEdited(DecisionEdited),
    DecisionRemoved(DecisionRemoved),
    DecisionsConfirmed(DecisionsConfirmed),
    VotingOpened(VotingOpened),
    VotingVoided(VotingVoided),
    BallotsRevealed(BallotsRevealed),
    DecisionResolved(UserResolution),
    PlanEditedByUser(PlanEditedByUser),
    PlanVoided(PlanVoided),
    PlanFinalized(PlanFinalized),
    PlanConverted(PlanConverted),
    CallStarted(CallStarted),
    CallActivity(CallActivity),
    CallSettled(CallSettled),
);

impl std::fmt::Debug for GroupEvent {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("GroupEvent")
            .field("kind", &self.kind())
            .finish_non_exhaustive()
    }
}
