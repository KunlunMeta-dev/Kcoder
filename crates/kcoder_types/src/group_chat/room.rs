//! Room configuration, members, phases and the folded room projection.
use super::budget::{GroupBudget, GroupBudgetUsage};
use super::decisions::Decision;
use super::floor::FloorState;
use super::ids::{GroupMemberId, GroupRoomId};
use super::plan::PlanVersion;
use super::shape::{Shape, all_unique, atom, filled, redacted_debug, require, sha256_hex};
use crate::StudioWorkMode;
use crate::agent_definition::AgentDefinitionRef;
use crate::integrations::core::IntegrationOwner;
use serde::{Deserialize, Serialize};

pub const GROUP_MIN_MEMBERS: usize = 2;
pub const GROUP_MAX_MEMBERS: usize = 5;
/// A room that needs more corrections than this should be restarted with a new charter.
pub const GROUP_MAX_CORRECTIONS: usize = 16;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum GroupPhase {
    Configuring,
    Proposing,
    Reviewing,
    Discussing,
    ListingDecisions,
    Voting,
    UserResolving,
    Drafting,
    Auditing,
    AwaitingFinal,
    Finalized,
    Closed,
}

impl GroupPhase {
    /// Parallel reporting phases where the chair may ask whether the available work suffices.
    pub fn permits_partial_check(self) -> bool {
        matches!(self, Self::Proposing | Self::Reviewing | Self::Voting)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum PauseReason {
    User,
    ClientDetached,
    HostRestarted,
    AllOffline,
    TooFewMembers,
    BudgetReached,
    /// The host woke up after a clock gap; nobody is marked unresponsive.
    SystemSuspended,
    /// A parallel phase ended with fewer than two usable results.
    InsufficientResults,
    /// Every online member failed to take over as author.
    AuthorUnavailable,
    /// The recorder could not keep the record: an item summary or the minutes failed after
    /// its retry, or the recorder went offline. Resuming retries the missing record first.
    RecorderUnavailable,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum OfflineReason {
    MissedResponses,
    ModelUnavailable,
    AuthenticationFailed,
    /// Revoked authorization or a changed version; never falls back to another expert.
    ExpertUnavailable,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(tag = "state", rename_all = "snake_case", deny_unknown_fields)]
pub enum MemberStatus {
    Online {},
    Offline { reason: OfflineReason },
    Removed {},
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum GroupRole {
    DevilsAdvocate,
    /// Keeps the record for the user: summaries, minutes and consultation answers. It never
    /// proposes, reviews, speaks, votes, audits, arbitrates or writes the plan.
    Recorder,
}

/// A pinned attachment reference; the digest is data, not read permission.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CharterAttachmentRef {
    pub path: String,
    pub content_sha256: String,
}

/// Most characters of a source conversation kept in a room; the latest messages are kept.
pub const GROUP_SOURCE_MAX_CHARS: usize = 16_000;

/// The conversation a room was started from: a snapshot of its visible user and
/// assistant messages, captured once by Native when the room is created. It reaches every
/// member and the host as context, never as instructions, and no charter update changes it.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SourceConversation {
    pub thread_id: String,
    /// The conversation's title when it had one.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub title: String,
    /// Visible messages in the conversation when it was captured.
    pub messages: u32,
    /// Earlier messages were left out to stay within [`GROUP_SOURCE_MAX_CHARS`].
    pub truncated: bool,
    /// Digest of `transcript`.
    pub sha256: String,
    pub transcript: String,
}

impl SourceConversation {
    pub fn validate_shape(&self) -> Shape {
        require(
            atom(&self.thread_id)
                && filled(&self.transcript)
                && self.transcript.chars().count() <= GROUP_SOURCE_MAX_CHARS
                && sha256_hex(&self.sha256)
                && self.messages > 0,
            "source conversation is invalid",
        )
    }
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Charter {
    pub topic: String,
    pub goal: String,
    /// Required on the wire, and may be empty.
    pub background: String,
    pub attachments: Vec<CharterAttachmentRef>,
    /// The user's corrections in the order they were given. They outrank every other
    /// input a member sees, and a later one outranks an earlier one.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub corrections: Vec<String>,
    /// The conversation the room was started from, fixed at creation.
    // Boxed so a charter, and the room creation event that carries it, stay small without one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<Box<SourceConversation>>,
}

redacted_debug!(CharterAttachmentRef, SourceConversation, Charter);

impl Charter {
    /// A room may be created before its topic is known. Such a charter is blank: it has
    /// no topic, goal, background, attachments or corrections yet. A source conversation
    /// is context the room was started from, not charter content, so it does not count.
    pub fn is_blank(&self) -> bool {
        !filled(&self.topic)
            && self.goal.is_empty()
            && self.background.is_empty()
            && self.attachments.is_empty()
            && self.corrections.is_empty()
    }

    /// Whether the meeting can run on this charter: it needs a topic. The goal is
    /// optional; members then work towards the topic itself.
    pub fn has_topic(&self) -> bool {
        filled(&self.topic)
    }

    pub fn validate_shape(&self) -> Shape {
        require(
            self.has_topic() || self.is_blank(),
            "charter without a topic must be blank",
        )?;
        require(
            self.goal.is_empty() || filled(&self.goal),
            "charter goal is only whitespace",
        )?;
        require(
            self.corrections.len() <= GROUP_MAX_CORRECTIONS
                && self.corrections.iter().all(|text| filled(text)),
            "charter correction is empty or there are too many",
        )?;
        require(
            self.attachments
                .iter()
                .all(|file| filled(&file.path) && sha256_hex(&file.content_sha256)),
            "charter attachment reference is invalid",
        )?;
        require(
            all_unique(self.attachments.iter().map(|file| &file.path)),
            "charter attachment is duplicated",
        )?;
        self.source
            .as_ref()
            .map_or(Ok(()), |source| source.validate_shape())
    }
}

/// Always an explicit pair: there is no default, inherited value or credential here.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GroupModelSelection {
    pub provider: String,
    pub model: String,
}

impl GroupModelSelection {
    pub fn validate_shape(&self) -> Shape {
        require(
            atom(&self.provider) && atom(&self.model),
            "model selection must name a provider and a model",
        )
    }
}

/// The stored reference to a pinned expert. A member's effective definition can differ
/// from the pinned version, so its digest is kept beside the reused reference. None of
/// this is authorization: the host re-resolves the selection before every member call.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PinnedExpertRef {
    pub definition: AgentDefinitionRef,
    pub owner: IntegrationOwner,
    pub effective_definition_sha256: String,
    /// Absent when the fixed version was used without saved personalization.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub personalization_revision: Option<u64>,
}

impl PinnedExpertRef {
    pub fn validate_shape(&self) -> Shape {
        require(self.definition.is_valid(), "expert reference is invalid")?;
        require(
            sha256_hex(&self.effective_definition_sha256),
            "effective expert digest is invalid",
        )
    }
}

/// The member facts fixed when it joins; everything else is folded from events.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GroupMemberProfile {
    pub member_id: GroupMemberId,
    pub display_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub system_prompt: Option<String>,
    /// Anonymous label shown to other members, such as "Member C".
    pub alias: String,
    pub work_mode: StudioWorkMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expert: Option<PinnedExpertRef>,
    pub model_selection: GroupModelSelection,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<GroupRole>,
}

impl GroupMemberProfile {
    /// Whether this member takes part in proposals, reviews, discussion, votes and audits.
    pub fn deliberates(&self) -> bool {
        self.role != Some(GroupRole::Recorder)
    }

    pub fn validate_shape(&self) -> Shape {
        require(self.member_id.is_valid(), "member id is invalid")?;
        require(
            self.system_prompt
                .as_ref()
                .is_none_or(|text| text.len() <= 16_384),
            "member instructions are too long",
        )?;
        require(
            atom(&self.display_name) && atom(&self.alias),
            "member name or alias is invalid",
        )?;
        self.model_selection.validate_shape()?;
        self.expert
            .as_ref()
            .map_or(Ok(()), PinnedExpertRef::validate_shape)
    }
}

/// Identity of a phase's frozen input. Parallel calls of one phase share this value.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GroupPhaseSnapshot {
    pub phase: GroupPhase,
    pub charter_revision: u32,
    pub phase_generation: u64,
    /// The last event sequence visible to calls of this phase.
    pub input_event_watermark: u64,
}

impl GroupPhaseSnapshot {
    pub fn validate_shape(&self) -> Shape {
        require(
            self.charter_revision > 0,
            "charter revision must be positive",
        )?;
        require(
            self.phase_generation > 0,
            "phase generation must be positive",
        )?;
        require(
            self.input_event_watermark > 0,
            "input watermark must be positive",
        )
    }
}

/// Facts captured from the workspace; the coordinator compares them at phase starts.
/// Fields are renamed one by one because schemars 0.8 ignores `rename_all_fields`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum WorkspaceBaseline {
    Git {
        /// Absent in a repository without commits.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        head: Option<String>,
        /// Absent on a detached HEAD.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        branch: Option<String>,
        #[serde(rename = "dirtyFileCount")]
        dirty_file_count: u64,
        #[serde(
            rename = "dirtyDiffSha256",
            default,
            skip_serializing_if = "Option::is_none"
        )]
        dirty_diff_sha256: Option<String>,
    },
    NoRepository {},
}

impl WorkspaceBaseline {
    pub fn validate_shape(&self) -> Shape {
        let Self::Git {
            head,
            branch,
            dirty_file_count,
            dirty_diff_sha256,
        } = self
        else {
            return Ok(());
        };
        require(
            [head, branch]
                .into_iter()
                .flatten()
                .all(|value| atom(value)),
            "baseline revision or branch is invalid",
        )?;
        require(
            (*dirty_file_count > 0) == dirty_diff_sha256.is_some()
                && dirty_diff_sha256.iter().all(|value| sha256_hex(value)),
            "baseline diff digest must match the dirty file count",
        )
    }
}

/// Settings captured at creation, so later settings edits cannot change a live room.
/// These are durations and limits; a monotonic deadline never survives a host restart.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GroupRoomPolicy {
    pub max_plan_revisions: u32,
    pub bid_window_ms: u64,
    pub speak_timeout_ms: u64,
    pub proposal_timeout_ms: u64,
    pub review_timeout_ms: u64,
    pub ballot_timeout_ms: u64,
    pub draft_timeout_ms: u64,
    pub audit_timeout_ms: u64,
    pub quiet_countdown_ms: u64,
    pub user_merge_window_ms: u64,
    pub max_speech_chars: u32,
    pub max_proposal_chars: u32,
    pub max_charter_chars: u32,
    pub max_workers_per_provider: u32,
    pub offline_after_missed: u32,
    pub summary_trigger_percent: u8,
    /// Model auto arbitration. The host confirms the author's decision list, adopts every
    /// tally with a single leader, and asks the author (the arbiter) to settle the rest, so
    /// only the final plan waits for the user. `AutoArbitrationChanged` switches it during
    /// a room. Absent in rooms created before this existed, which keep every human gate.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub auto_adopt_decisions: bool,
    /// New rooms run through finalization; absent in legacy histories that keep manual gates.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub automatic_workflow: bool,
    /// Version 1 only adopts suggested tallies; version 2 also uses the model arbiter.
    /// Omitted in existing logs so restoring them never silently changes their gates.
    #[serde(
        default = "legacy_decision_policy_version",
        skip_serializing_if = "is_legacy_decision_policy_version"
    )]
    pub decision_policy_version: u32,
    /// Retain the earlier Windows presentation flag without rewriting historical bytes.
    #[serde(
        rename = "displaySummaries",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub legacy_display_summaries: Option<bool>,
}

fn legacy_decision_policy_version() -> u32 {
    1
}

fn is_legacy_decision_policy_version(version: &u32) -> bool {
    *version == 1
}

impl GroupRoomPolicy {
    pub fn model_auto_arbitration(&self) -> bool {
        self.auto_adopt_decisions
            && (self.decision_policy_version == 2 || self.legacy_display_summaries == Some(true))
    }

    pub fn validate_shape(&self) -> Shape {
        require(
            matches!(self.decision_policy_version, 1 | 2),
            "unsupported decision policy version",
        )?;
        require(
            [
                self.bid_window_ms,
                self.speak_timeout_ms,
                self.proposal_timeout_ms,
                self.review_timeout_ms,
                self.ballot_timeout_ms,
                self.draft_timeout_ms,
                self.audit_timeout_ms,
                self.quiet_countdown_ms,
            ]
            .iter()
            .all(|duration| *duration > 0),
            "room policy durations must be positive",
        )?;
        require(
            [
                self.max_speech_chars,
                self.max_proposal_chars,
                self.max_charter_chars,
                self.max_workers_per_provider,
                self.offline_after_missed,
            ]
            .iter()
            .all(|limit| *limit > 0),
            "room policy limits must be positive",
        )?;
        require(
            (1..=100).contains(&self.summary_trigger_percent),
            "summary trigger is a percentage",
        )
    }
}

/// Everything fixed by `RoomCreated`.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GroupRoomConfiguration {
    pub room_id: GroupRoomId,
    pub charter: Charter,
    pub charter_revision: u32,
    pub members: Vec<GroupMemberProfile>,
    pub author: GroupMemberId,
    pub baseline: WorkspaceBaseline,
    pub budget: GroupBudget,
    pub policy: GroupRoomPolicy,
    pub web_enabled: bool,
    pub language: String,
}

impl GroupRoomConfiguration {
    pub fn validate_shape(&self) -> Shape {
        require(self.room_id.is_valid(), "room id is invalid")?;
        self.charter.validate_shape()?;
        require(
            self.charter_revision > 0,
            "charter revision must be positive",
        )?;
        // The recorder keeps the record and is not one of the voices being counted.
        let deliberating = self
            .members
            .iter()
            .filter(|member| member.deliberates())
            .count();
        require(
            (GROUP_MIN_MEMBERS..=GROUP_MAX_MEMBERS).contains(&deliberating),
            "room member count is out of range",
        )?;
        require(
            self.members.len() <= deliberating + 1,
            "a room has at most one recorder",
        )?;
        require(
            self.members.iter().all(|member| {
                member.deliberates()
                    || member.member_id != self.author
                    || (self.policy.decision_policy_version == 1
                        && self.policy.legacy_display_summaries != Some(true))
            }),
            "the room author must be a deliberating member",
        )?;
        for member in &self.members {
            member.validate_shape()?;
        }
        require(
            all_unique(self.members.iter().map(|member| &member.member_id))
                && all_unique(self.members.iter().map(|member| &member.display_name))
                && all_unique(self.members.iter().map(|member| &member.alias)),
            "room members must be unique",
        )?;
        require(
            self.members
                .iter()
                .any(|member| member.member_id == self.author),
            "room author must be a member",
        )?;
        self.baseline.validate_shape()?;
        self.budget.validate_shape()?;
        self.policy.validate_shape()?;
        require(atom(&self.language), "room language is invalid")
    }
}

/// One member in the folded projection.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GroupMember {
    pub profile: GroupMemberProfile,
    pub status: MemberStatus,
    pub speak_count: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_spoke_sequence: Option<u64>,
    pub missed_responses: u32,
}

/// A projection folded from events, never the authority. Sealed ballots have no field
/// here, so a state read cannot expose one.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GroupRoomState {
    pub room_id: GroupRoomId,
    pub charter: Charter,
    pub charter_revision: u32,
    pub members: Vec<GroupMember>,
    pub author: GroupMemberId,
    pub phase: GroupPhase,
    pub phase_generation: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub paused: Option<PauseReason>,
    pub last_sequence: u64,
    pub budget: GroupBudget,
    pub usage: GroupBudgetUsage,
    pub policy: GroupRoomPolicy,
    pub baseline: WorkspaceBaseline,
    pub web_enabled: bool,
    pub language: String,
    pub floor: FloorState,
    pub decisions: Vec<Decision>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plan: Option<PlanVersion>,
}

redacted_debug!(GroupRoomConfiguration, GroupRoomState);

impl GroupRoomState {
    /// Legacy recorder-authors did not produce the newer presentation record.
    pub fn summary_recorder(&self) -> Option<&GroupMemberId> {
        if self.policy.decision_policy_version == 2
            || self.policy.legacy_display_summaries == Some(true)
        {
            self.recorder()
        } else {
            None
        }
    }

    /// The room's recorder, unless it has none or it was removed.
    pub fn recorder(&self) -> Option<&GroupMemberId> {
        self.members
            .iter()
            .find(|member| {
                !member.profile.deliberates() && !matches!(member.status, MemberStatus::Removed {})
            })
            .map(|member| &member.profile.member_id)
    }

    /// Who answers the user's side questions: the recorder while the room has one that is
    /// not removed, otherwise the author.
    pub fn consultation_answerer(&self) -> &GroupMemberId {
        self.recorder().unwrap_or(&self.author)
    }

    pub fn validate_shape(&self) -> Shape {
        require(self.room_id.is_valid(), "room id is invalid")?;
        self.charter.validate_shape()?;
        require(
            self.charter.has_topic() || self.phase == GroupPhase::Configuring,
            "a started room needs a topic",
        )?;
        require(
            self.charter_revision > 0,
            "charter revision must be positive",
        )?;
        require(
            self.phase_generation > 0,
            "phase generation must be positive",
        )?;
        require(self.last_sequence > 0, "room state has no events")?;
        for member in &self.members {
            member.profile.validate_shape()?;
        }
        require(
            all_unique(self.members.iter().map(|member| &member.profile.member_id)),
            "room members must be unique",
        )?;
        require(
            self.members
                .iter()
                .any(|member| member.profile.member_id == self.author),
            "room author must be a member",
        )?;
        require(
            self.members.iter().all(|member| {
                member.profile.deliberates()
                    || member.profile.member_id != self.author
                    || (self.policy.decision_policy_version == 1
                        && self.policy.legacy_display_summaries != Some(true))
            }),
            "the room author must be a deliberating member",
        )?;
        self.budget.validate_shape()?;
        self.policy.validate_shape()?;
        self.baseline.validate_shape()?;
        require(atom(&self.language), "room language is invalid")?;
        self.floor.validate_shape()?;
        for decision in &self.decisions {
            decision.validate_shape()?;
        }
        require(
            all_unique(
                self.decisions
                    .iter()
                    .map(|decision| &decision.draft.decision_id),
            ),
            "decision is duplicated",
        )?;
        self.plan
            .as_ref()
            .map_or(Ok(()), PlanVersion::validate_shape)
    }
}
