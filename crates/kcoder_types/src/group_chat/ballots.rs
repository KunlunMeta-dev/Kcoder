//! Ballot privacy is expressed by types. [`PrivateBallotRecord`] is the private store
//! row, [`SealedBallotReceipt`] is all a public record may say before reveal, and only
//! [`BallotsRevealed`] carries choices and reasons in the event log.
use super::GROUP_CHAT_SCHEMA_VERSION;
use super::decisions::{DecisionRevisionRef, Tally};
use super::ids::{DecisionId, DecisionOptionId, GroupCallId, GroupMemberId, SealedBallotRef};
use super::room::{GroupPhase, GroupPhaseSnapshot};
use super::shape::{Shape, all_unique, filled, redacted_debug, require};
use serde::{Deserialize, Serialize};

/// `Abstain` is an empty struct variant because serde ignores extra fields on tagged
/// unit variants, which would silently drop a ranking written beside an abstention.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum BallotChoice {
    Ranked { ranking: Vec<DecisionOptionId> },
    Abstain {},
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Ballot {
    pub decision_id: DecisionId,
    pub member_id: GroupMemberId,
    pub option_revision: u32,
    pub ballot_revision: u32,
    pub choice: BallotChoice,
    /// Required on the wire. May be empty only for an abstention.
    pub reason: String,
}

impl Ballot {
    pub fn validate_shape(&self) -> Shape {
        require(
            self.decision_id.is_valid() && self.member_id.is_valid(),
            "ballot identity is invalid",
        )?;
        require(
            self.option_revision > 0 && self.ballot_revision > 0,
            "ballot revisions must be positive",
        )?;
        if let BallotChoice::Ranked { ranking } = &self.choice {
            require(
                !ranking.is_empty() && ranking.iter().all(DecisionOptionId::is_valid),
                "ballot ranking is invalid",
            )?;
            require(all_unique(ranking), "ballot ranking repeats an option")?;
            require(filled(&self.reason), "ranked ballot needs a reason")?;
        }
        Ok(())
    }
}

/// One row of the private ballot store. It has no conversion into a public payload
/// other than the reveal step, and no event type embeds it.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PrivateBallotRecord {
    pub schema_version: u32,
    pub ballot_ref: SealedBallotRef,
    pub call_id: GroupCallId,
    pub ballot: Ballot,
}

impl PrivateBallotRecord {
    pub fn new(ballot_ref: SealedBallotRef, call_id: GroupCallId, ballot: Ballot) -> Self {
        Self {
            schema_version: GROUP_CHAT_SCHEMA_VERSION,
            ballot_ref,
            call_id,
            ballot,
        }
    }

    pub fn validate_shape(&self) -> Shape {
        require(
            self.schema_version == GROUP_CHAT_SCHEMA_VERSION,
            "private ballot schema version is not supported",
        )?;
        require(
            self.ballot_ref.is_valid() && self.call_id.is_valid(),
            "private ballot identity is invalid",
        )?;
        self.ballot.validate_shape()
    }

    pub fn receipt(&self) -> SealedBallotReceipt {
        SealedBallotReceipt {
            ballot_ref: self.ballot_ref.clone(),
            decision_id: self.ballot.decision_id.clone(),
            member_id: self.ballot.member_id.clone(),
            option_revision: self.ballot.option_revision,
            ballot_revision: self.ballot.ballot_revision,
        }
    }

    /// Call only when publishing `BallotsRevealed`.
    pub fn into_revealed(self) -> RevealedBallot {
        RevealedBallot {
            ballot_ref: self.ballot_ref,
            ballot: self.ballot,
        }
    }
}

/// The public fact that a member voted. It deliberately has no content digest: a ballot
/// has few possible values, so a plain hash could be guessed. Neither does it say
/// whether the member abstained. Unknown fields are rejected, so a choice or reason
/// written here fails to decode.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SealedBallotReceipt {
    pub ballot_ref: SealedBallotRef,
    pub decision_id: DecisionId,
    pub member_id: GroupMemberId,
    pub option_revision: u32,
    pub ballot_revision: u32,
}

impl SealedBallotReceipt {
    pub fn validate_shape(&self) -> Shape {
        require(
            self.ballot_ref.is_valid() && self.decision_id.is_valid() && self.member_id.is_valid(),
            "ballot receipt identity is invalid",
        )?;
        require(
            self.option_revision > 0 && self.ballot_revision > 0,
            "ballot receipt revisions must be positive",
        )
    }
}

/// Fixes who may vote and what they vote on, before any ballot exists.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct VotingOpened {
    pub snapshot: GroupPhaseSnapshot,
    pub ballot_revision: u32,
    pub eligible_members: Vec<GroupMemberId>,
    pub decisions: Vec<DecisionRevisionRef>,
}

impl VotingOpened {
    pub fn validate_shape(&self) -> Shape {
        self.snapshot.validate_shape()?;
        require(
            self.snapshot.phase == GroupPhase::Voting,
            "voting snapshot must be in the voting phase",
        )?;
        require(self.ballot_revision > 0, "ballot revision must be positive")?;
        roster(&self.eligible_members)?;
        require(!self.decisions.is_empty(), "voting needs a decision")?;
        DecisionRevisionRef::validate_all(&self.decisions)
    }
}

fn roster(members: &[GroupMemberId]) -> Shape {
    require(
        !members.is_empty() && members.iter().all(GroupMemberId::is_valid),
        "eligible roster is invalid",
    )?;
    require(all_unique(members), "eligible roster repeats a member")
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum VotingVoidReason {
    CharterRevised,
    DecisionEdited,
    UserAbandoned,
}

/// Sealed ballots of this revision stop counting and stay private.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct VotingVoided {
    pub ballot_revision: u32,
    pub reason: VotingVoidReason,
}

impl VotingVoided {
    pub fn validate_shape(&self) -> Shape {
        require(self.ballot_revision > 0, "ballot revision must be positive")
    }
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RevealedBallot {
    pub ballot_ref: SealedBallotRef,
    pub ballot: Ballot,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DecisionReveal {
    pub decision_id: DecisionId,
    pub option_revision: u32,
    pub ballots: Vec<RevealedBallot>,
    pub tally: Tally,
}

impl DecisionReveal {
    fn validate_shape(&self, ballot_revision: u32, eligible: &[GroupMemberId]) -> Shape {
        require(self.decision_id.is_valid(), "reveal decision is invalid")?;
        require(self.option_revision > 0, "option revision must be positive")?;
        self.tally.validate_shape()?;
        for revealed in &self.ballots {
            require(revealed.ballot_ref.is_valid(), "revealed ballot is invalid")?;
            let ballot = &revealed.ballot;
            ballot.validate_shape()?;
            require(
                ballot.decision_id == self.decision_id
                    && ballot.option_revision == self.option_revision
                    && ballot.ballot_revision == ballot_revision,
                "revealed ballot does not match its decision",
            )?;
            require(
                eligible.contains(&ballot.member_id),
                "revealed ballot is outside the eligible roster",
            )?;
            if let BallotChoice::Ranked { ranking } = &ballot.choice {
                require(
                    ranking.len() == self.tally.scores.len()
                        && ranking.iter().all(|option| self.tally.has_option(option)),
                    "revealed ranking is not a permutation of the options",
                )?;
            }
        }
        require(
            all_unique(self.ballots.iter().map(|item| &item.ballot.member_id)),
            "revealed ballots repeat a member",
        )?;
        let abstained = self
            .ballots
            .iter()
            .filter(|item| matches!(item.ballot.choice, BallotChoice::Abstain {}))
            .count();
        // Three u32 counts always fit in u64, so these sums are exact.
        let [valid, abstain, silent] = [
            self.tally.valid_ballots,
            self.tally.abstained,
            self.tally.no_response,
        ]
        .map(u64::from);
        let len = |count: usize| u64::try_from(count).ok();
        require(
            Some(abstain) == len(abstained)
                && Some(valid + abstain) == len(self.ballots.len())
                && Some(valid + abstain + silent) == len(eligible.len()),
            "tally counts do not match the roster and ballots",
        )
    }
}

/// The only event that exposes ballot content.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BallotsRevealed {
    pub ballot_revision: u32,
    pub eligible_members: Vec<GroupMemberId>,
    pub decisions: Vec<DecisionReveal>,
}

redacted_debug!(
    BallotChoice,
    Ballot,
    PrivateBallotRecord,
    RevealedBallot,
    DecisionReveal,
    BallotsRevealed,
);

impl BallotsRevealed {
    pub fn validate_shape(&self) -> Shape {
        require(self.ballot_revision > 0, "ballot revision must be positive")?;
        roster(&self.eligible_members)?;
        require(!self.decisions.is_empty(), "reveal needs a decision")?;
        for decision in &self.decisions {
            decision.validate_shape(self.ballot_revision, &self.eligible_members)?;
        }
        require(
            all_unique(self.decisions.iter().map(|item| &item.decision_id)),
            "reveal repeats a decision",
        )
    }
}
