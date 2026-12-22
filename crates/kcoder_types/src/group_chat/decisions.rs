//! Decisions, tallies and resolutions. Votes advise. The user resolves, or the room's policy
//! lets the host adopt a tally's suggestion and marks the resolution as unconfirmed.
use super::ids::{DecisionId, DecisionOptionId};
use super::shape::{Shape, all_unique, filled, redacted_debug, require};
use serde::{Deserialize, Serialize};

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DecisionOption {
    pub option_id: DecisionOptionId,
    pub label: String,
    pub detail: String,
}

/// Existing options retain their identity. The owner allocates IDs for new ones.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DecisionOptionEdit {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub option_id: Option<DecisionOptionId>,
    pub label: String,
    #[serde(default)]
    pub detail: String,
}

redacted_debug!(DecisionOptionEdit);

/// The votable content of a decision. Identifiers are assigned by the coordinator, and
/// `option_revision` changes whenever the options change.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DecisionDraft {
    pub decision_id: DecisionId,
    pub option_revision: u32,
    pub question: String,
    pub options: Vec<DecisionOption>,
}

impl DecisionDraft {
    pub fn validate_shape(&self) -> Shape {
        require(self.decision_id.is_valid(), "decision id is invalid")?;
        require(self.option_revision > 0, "option revision must be positive")?;
        require(filled(&self.question), "decision question is empty")?;
        require(self.options.len() >= 2, "decision needs two options")?;
        require(
            self.options
                .iter()
                .all(|option| option.option_id.is_valid() && filled(&option.label)),
            "decision option is invalid",
        )?;
        require(
            all_unique(self.options.iter().map(|option| &option.option_id)),
            "decision option is duplicated",
        )
    }

    fn has_option(&self, option_id: &DecisionOptionId) -> bool {
        self.options
            .iter()
            .any(|option| &option.option_id == option_id)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum DecisionState {
    Draft,
    Voting,
    Tallied,
    Resolved,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum TallyMethod {
    SimpleMajority,
    Borda,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OptionScore {
    pub option_id: DecisionOptionId,
    pub score: u32,
}

/// Abstention and silence are separate counts: neither is agreement.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Tally {
    pub method: TallyMethod,
    pub scores: Vec<OptionScore>,
    pub valid_ballots: u32,
    pub abstained: u32,
    pub no_response: u32,
    pub distinct_models: u32,
    /// Absent with fewer than two valid ballots or a tied top score.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub suggested: Option<DecisionOptionId>,
}

impl Tally {
    pub fn validate_shape(&self) -> Shape {
        let method_fits = match self.method {
            TallyMethod::SimpleMajority => self.scores.len() == 2,
            TallyMethod::Borda => self.scores.len() >= 3,
        };
        require(method_fits, "tally method does not fit the option count")?;
        require(
            self.scores.iter().all(|score| score.option_id.is_valid()),
            "tally option is invalid",
        )?;
        require(
            all_unique(self.scores.iter().map(|score| &score.option_id)),
            "tally option is duplicated",
        )?;
        let Some(suggested) = &self.suggested else {
            return Ok(());
        };
        require(
            self.valid_ballots >= 2,
            "tally has too few ballots to suggest",
        )?;
        let top = self.scores.iter().map(|score| score.score).max();
        let leaders: Vec<_> = self
            .scores
            .iter()
            .filter(|score| Some(score.score) == top)
            .collect();
        require(
            leaders.len() == 1 && &leaders[0].option_id == suggested,
            "tally suggestion is not the single top score",
        )
    }

    pub(super) fn has_option(&self, option_id: &DecisionOptionId) -> bool {
        self.scores
            .iter()
            .any(|score| &score.option_id == option_id)
    }
}

/// Who settled a decision. The user can always resolve; the host adopts a tally with a
/// single leader, and the room's author arbitrates what the vote left open, only while
/// model auto arbitration is on.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum ResolutionSource {
    #[default]
    User,
    /// The tally's own suggestion, adopted by the host.
    Tally,
    /// The author's choice for a decision the tally did not settle.
    Arbiter,
}

impl ResolutionSource {
    pub fn is_user(&self) -> bool {
        *self == Self::User
    }
}

/// The settlement of a decision, including when the user overrides the tally.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UserResolution {
    pub decision_id: DecisionId,
    pub option_revision: u32,
    pub chosen: DecisionOptionId,
    pub overrode_tally: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rationale: Option<String>,
    /// Absent for the user's own choice, which keeps older rows byte-identical.
    #[serde(default, skip_serializing_if = "ResolutionSource::is_user")]
    pub source: ResolutionSource,
    /// Earlier Windows rows used these fields instead of `source`. Keep their bytes.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub adopted_without_user: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub adjudicator: Option<super::ids::GroupMemberId>,
}

impl UserResolution {
    pub fn effective_source(&self) -> ResolutionSource {
        if self.adjudicator.is_some() {
            ResolutionSource::Arbiter
        } else if self.adopted_without_user {
            ResolutionSource::Tally
        } else {
            self.source
        }
    }

    pub fn validate_shape(&self) -> Shape {
        require(
            self.decision_id.is_valid() && self.chosen.is_valid(),
            "resolution identity is invalid",
        )?;
        require(self.option_revision > 0, "option revision must be positive")?;
        if self.adopted_without_user || self.adjudicator.is_some() {
            require(
                self.source == ResolutionSource::User,
                "resolution source formats conflict",
            )?;
            require(
                !(self.adopted_without_user
                    && (self.overrode_tally
                        || self.rationale.is_some()
                        || self.adjudicator.is_some())),
                "an adopted tally cannot override it or carry a rationale",
            )?;
            if let Some(adjudicator) = &self.adjudicator {
                return require(adjudicator.is_valid(), "adjudicator identity is invalid");
            }
        }
        match self.effective_source() {
            ResolutionSource::User => Ok(()),
            ResolutionSource::Tally => require(
                !self.overrode_tally && self.rationale.is_none(),
                "an adopted tally cannot override it or carry a rationale",
            ),
            ResolutionSource::Arbiter => require(
                !self.overrode_tally && self.rationale.as_deref().is_some_and(filled),
                "an arbitration needs a rationale and cannot override a tally",
            ),
        }
    }
}

/// A decision in the folded projection. Ballot content is not part of it.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Decision {
    pub draft: DecisionDraft,
    pub state: DecisionState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tally: Option<Tally>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolution: Option<UserResolution>,
}

impl Decision {
    pub fn validate_shape(&self) -> Shape {
        self.draft.validate_shape()?;
        if let Some(tally) = &self.tally {
            tally.validate_shape()?;
        }
        if let Some(resolution) = &self.resolution {
            resolution.validate_shape()?;
            require(
                resolution.decision_id == self.draft.decision_id
                    && resolution.option_revision == self.draft.option_revision
                    && self.draft.has_option(&resolution.chosen),
                "resolution does not match its decision",
            )?;
        }
        let consistent = match self.state {
            DecisionState::Draft | DecisionState::Voting => {
                self.tally.is_none() && self.resolution.is_none()
            }
            DecisionState::Tallied => self.tally.is_some() && self.resolution.is_none(),
            DecisionState::Resolved => self.resolution.is_some(),
        };
        require(consistent, "decision state does not match its results")
    }
}

/// User edit of a decision before voting; replaces the draft with the same identifier.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DecisionEdited {
    pub draft: DecisionDraft,
}

impl DecisionEdited {
    pub fn validate_shape(&self) -> Shape {
        self.draft.validate_shape()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DecisionRemoved {
    pub decision_id: DecisionId,
}

impl DecisionRemoved {
    pub fn validate_shape(&self) -> Shape {
        require(self.decision_id.is_valid(), "decision id is invalid")
    }
}

/// A decision pinned to the option revision that was presented.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DecisionRevisionRef {
    pub decision_id: DecisionId,
    pub option_revision: u32,
}

impl DecisionRevisionRef {
    pub(super) fn validate_all(references: &[Self]) -> Shape {
        require(
            references
                .iter()
                .all(|item| item.decision_id.is_valid() && item.option_revision > 0),
            "decision revision reference is invalid",
        )?;
        require(
            all_unique(references.iter().map(|item| &item.decision_id)),
            "decision is duplicated",
        )
    }
}

/// The user's confirmation of the decision list. An empty list skips voting.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DecisionsConfirmed {
    pub decisions: Vec<DecisionRevisionRef>,
}

impl DecisionsConfirmed {
    pub fn validate_shape(&self) -> Shape {
        DecisionRevisionRef::validate_all(&self.decisions)
    }
}

redacted_debug!(
    DecisionOption,
    DecisionDraft,
    UserResolution,
    Decision,
    DecisionEdited,
);
