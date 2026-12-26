//! Deterministic tally of one decision over a frozen voter roster.
//!
//! # What this is
//!
//! A pure function from explicit inputs to one [`Tally`]. It reads no clock, file or Provider,
//! logs nothing and never touches a private ballot store. Calling it is not permission to read
//! private ballots, and its result is neither an accepted private record nor a reveal grant: the
//! trusted coordinator loads the accepted records through State, decides when a reveal may
//! happen and appends it with a checked sequence. A tally computed before that reveal is as
//! private as the ballots it came from. A suggestion is only that. Every decision still needs
//! the user's resolution, and nothing here infers consensus or finalizes anything.
//!
//! # Inputs are frozen facts
//!
//! [`DecisionTallyInput`] names one decision at the option revision and ballot revision fixed by
//! `VotingOpened`, and the roster that row froze, with the configured selection of each voter.
//! A voter who later went offline or was removed stays on that roster, so an accepted vote stays
//! counted and a silent voter stays silent. Building the roster from the current online members
//! instead fails or miscounts, and no check here can tell. The selection of a voter who cast a
//! ballot comes from the `CallStarted` of the accepted call.
//!
//! A private round holds ballots for all of its decisions: the caller passes those of this
//! decision only, and any other is rejected rather than skipped.
//!
//! # Validation comes first
//!
//! The decision, the roster and every ballot are checked before anything is counted, and one bad
//! ballot fails the whole tally. No ballot is dropped, no last one wins, and an invalid ballot
//! never turns into an abstention or a missing response. Checks run in fixed stages and in member
//! order, so which error is reported does not depend on the order of the input either.
//!
//! # Scoring
//!
//! A ranked ballot is a complete permutation of the options. With N options the first scores
//! N-1 and the last 0, which for two options is exactly one point for the preferred option, so
//! both methods share one sum and differ only in the [`TallyMethod`] they report. Abstention and
//! silence are counted apart, score nothing and are not agreement.
//!
//! `distinct_models` counts exact `(provider, model)` pairs among ranked ballots, case preserved.
//! It measures configured-selection diversity only: two configured providers may serve the same
//! weights, or an alias may hide them, and nothing here can see that or claims to.
//!
//! # Diagnostics
//!
//! [`VotingError`] never holds a reason, a ranking or a digest. Binding errors name the member,
//! because a public receipt already states those facts. Content errors name nobody: only a ranked
//! ballot can have one, so a member identifier there would reveal that the member did not
//! abstain, which is exactly what receipts keep private. Identifiers that failed validation are
//! not echoed, since they can hold arbitrary text.
use kcoder_types::group_chat::{
    Ballot, BallotChoice, DecisionDraft, DecisionOptionId, DecisionRevisionRef, GroupMemberId,
    GroupModelSelection, OptionScore, Tally, TallyMethod,
};
use std::collections::{BTreeMap, BTreeSet};
use std::fmt;

/// One entry of the roster frozen by `VotingOpened`.
#[derive(Clone, PartialEq, Eq)]
pub struct FrozenVoter {
    pub member_id: GroupMemberId,
    pub model_selection: GroupModelSelection,
}

impl fmt::Debug for FrozenVoter {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("FrozenVoter")
            .field("member_id", &self.member_id)
            .finish_non_exhaustive()
    }
}

/// One decision of one voting round. See "Inputs are frozen facts" in the module documentation.
#[derive(Clone, Copy)]
pub struct DecisionTallyInput<'a> {
    /// The pin from `VotingOpened`. `decision` must be exactly this revision.
    pub revision: &'a DecisionRevisionRef,
    pub ballot_revision: u32,
    pub decision: &'a DecisionDraft,
    pub roster: &'a [FrozenVoter],
    /// The accepted ballots of this decision, in any order.
    pub ballots: &'a [&'a Ballot],
}

impl fmt::Debug for DecisionTallyInput<'_> {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("DecisionTallyInput")
            .finish_non_exhaustive()
    }
}

/// Why no tally exists. Every case fails closed: there is no partial result.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum VotingError {
    InvalidDecision,
    /// The draft is not the decision and option revision that voting pinned.
    DecisionRevisionMismatch,
    InvalidBallotRevision,
    EmptyRoster,
    InvalidVoterId,
    DuplicateVoter {
        member_id: GroupMemberId,
    },
    InvalidModelSelection {
        member_id: GroupMemberId,
    },
    InvalidBallotIdentity,
    UnknownVoter {
        member_id: GroupMemberId,
    },
    DuplicateBallot {
        member_id: GroupMemberId,
    },
    WrongDecision {
        member_id: GroupMemberId,
    },
    /// Older or newer than the pinned option revision.
    OptionRevisionMismatch {
        member_id: GroupMemberId,
    },
    /// Older or newer than the open ballot revision.
    BallotRevisionMismatch {
        member_id: GroupMemberId,
    },
    BlankRankedReason,
    /// The ranking names something that is not an option here, valid identifier or not.
    UnknownRankedOption,
    RepeatedRankedOption,
    /// The ranking leaves out an option, which includes an empty ranking.
    MissingRankedOption,
    /// Refused by the Types shape check after passing the checks above.
    MalformedBallot,
    /// A count or score does not fit its field.
    TallyOverflow,
}

impl fmt::Display for VotingError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidDecision => formatter.write_str("the decision is invalid"),
            Self::DecisionRevisionMismatch => {
                formatter.write_str("the decision is not the revision voting pinned")
            }
            Self::InvalidBallotRevision => formatter.write_str("the ballot revision is invalid"),
            Self::EmptyRoster => formatter.write_str("the voter roster is empty"),
            Self::InvalidVoterId => formatter.write_str("the voter roster has an invalid member"),
            Self::DuplicateVoter { member_id } => {
                write!(
                    formatter,
                    "the roster repeats member {}",
                    member_id.as_str()
                )
            }
            Self::InvalidModelSelection { member_id } => write!(
                formatter,
                "member {} has an invalid model selection",
                member_id.as_str()
            ),
            Self::InvalidBallotIdentity => formatter.write_str("a ballot identity is invalid"),
            Self::UnknownVoter { member_id } => {
                write!(
                    formatter,
                    "member {} is not on the roster",
                    member_id.as_str()
                )
            }
            Self::DuplicateBallot { member_id } => {
                write!(formatter, "member {} has two ballots", member_id.as_str())
            }
            Self::WrongDecision { member_id } => write!(
                formatter,
                "the ballot of member {} is for another decision",
                member_id.as_str()
            ),
            Self::OptionRevisionMismatch { member_id } => write!(
                formatter,
                "the ballot of member {} is for another option revision",
                member_id.as_str()
            ),
            Self::BallotRevisionMismatch { member_id } => write!(
                formatter,
                "the ballot of member {} is for another ballot revision",
                member_id.as_str()
            ),
            Self::BlankRankedReason => formatter.write_str("a ranked ballot has no reason"),
            Self::UnknownRankedOption => formatter.write_str("a ranking has an unknown option"),
            Self::RepeatedRankedOption => formatter.write_str("a ranking repeats an option"),
            Self::MissingRankedOption => formatter.write_str("a ranking is incomplete"),
            Self::MalformedBallot => formatter.write_str("a ballot is malformed"),
            Self::TallyOverflow => formatter.write_str("the tally does not fit its fields"),
        }
    }
}

impl std::error::Error for VotingError {}

/// Tallies one decision. See the module documentation for what the result does not grant.
pub fn tally_decision(input: &DecisionTallyInput<'_>) -> Result<Tally, VotingError> {
    check_decision(input)?;
    let voters = check_roster(input.roster)?;
    let ballots = check_bindings(input, &voters)?;
    let mut totals: Totals<'_> = input
        .decision
        .options
        .iter()
        .map(|option| (&option.option_id, 0))
        .collect();
    for ballot in ballots.values() {
        check_content(ballot, &totals)?;
    }

    // Walking the roster counts every voter exactly once as ranked, abstained or silent.
    let [mut ranked, mut abstained, mut silent] = [0_usize; 3];
    let mut models = BTreeSet::new();
    for (member_id, selection) in &voters {
        match ballots.get(member_id).map(|ballot| &ballot.choice) {
            None => silent += 1,
            Some(BallotChoice::Abstain {}) => abstained += 1,
            Some(BallotChoice::Ranked { ranking }) => {
                ranked += 1;
                models.insert((selection.provider.as_str(), selection.model.as_str()));
                add_ranking(&mut totals, ranking)?;
            }
        }
    }

    let scores = input
        .decision
        .options
        .iter()
        .map(|option| {
            let score = totals
                .get(&option.option_id)
                .ok_or(VotingError::UnknownRankedOption)?;
            Ok(OptionScore {
                option_id: option.option_id.clone(),
                score: *score,
            })
        })
        .collect::<Result<Vec<_>, VotingError>>()?;
    Ok(Tally {
        method: if scores.len() == 2 {
            TallyMethod::SimpleMajority
        } else {
            TallyMethod::Borda
        },
        suggested: suggestion(&scores, ranked),
        scores,
        valid_ballots: count(ranked)?,
        abstained: count(abstained)?,
        no_response: count(silent)?,
        distinct_models: count(models.len())?,
    })
}

type Totals<'a> = BTreeMap<&'a DecisionOptionId, u32>;

fn check_decision(input: &DecisionTallyInput<'_>) -> Result<(), VotingError> {
    input
        .decision
        .validate_shape()
        .map_err(|_| VotingError::InvalidDecision)?;
    if input.decision.decision_id != input.revision.decision_id
        || input.decision.option_revision != input.revision.option_revision
    {
        return Err(VotingError::DecisionRevisionMismatch);
    }
    if input.ballot_revision == 0 {
        return Err(VotingError::InvalidBallotRevision);
    }
    Ok(())
}

fn check_roster(
    roster: &[FrozenVoter],
) -> Result<BTreeMap<&GroupMemberId, &GroupModelSelection>, VotingError> {
    if roster.is_empty() {
        return Err(VotingError::EmptyRoster);
    }
    if !roster.iter().all(|voter| voter.member_id.is_valid()) {
        return Err(VotingError::InvalidVoterId);
    }
    let mut ordered: Vec<_> = roster.iter().collect();
    ordered.sort_by(|left, right| left.member_id.cmp(&right.member_id));
    if let Some(pair) = ordered
        .windows(2)
        .find(|pair| pair[0].member_id == pair[1].member_id)
    {
        return Err(VotingError::DuplicateVoter {
            member_id: pair[0].member_id.clone(),
        });
    }
    if let Some(voter) = ordered
        .iter()
        .find(|voter| voter.model_selection.validate_shape().is_err())
    {
        return Err(VotingError::InvalidModelSelection {
            member_id: voter.member_id.clone(),
        });
    }
    Ok(ordered
        .into_iter()
        .map(|voter| (&voter.member_id, &voter.model_selection))
        .collect())
}

/// Stage by stage over member order. No stage up to the duplicate check reports anything but the
/// member, so two ballots of one member cannot make the error depend on their input order.
fn check_bindings<'a>(
    input: &DecisionTallyInput<'a>,
    voters: &BTreeMap<&GroupMemberId, &GroupModelSelection>,
) -> Result<BTreeMap<&'a GroupMemberId, &'a Ballot>, VotingError> {
    if !input
        .ballots
        .iter()
        .all(|ballot| ballot.decision_id.is_valid() && ballot.member_id.is_valid())
    {
        return Err(VotingError::InvalidBallotIdentity);
    }
    let mut ordered = input.ballots.to_vec();
    ordered.sort_by(|left, right| left.member_id.cmp(&right.member_id));
    if let Some(ballot) = ordered
        .iter()
        .find(|ballot| !voters.contains_key(&ballot.member_id))
    {
        return Err(VotingError::UnknownVoter {
            member_id: ballot.member_id.clone(),
        });
    }
    if let Some(pair) = ordered
        .windows(2)
        .find(|pair| pair[0].member_id == pair[1].member_id)
    {
        return Err(VotingError::DuplicateBallot {
            member_id: pair[0].member_id.clone(),
        });
    }
    for ballot in &ordered {
        let member_id = || ballot.member_id.clone();
        if ballot.decision_id != input.revision.decision_id {
            return Err(VotingError::WrongDecision {
                member_id: member_id(),
            });
        }
        if ballot.option_revision != input.revision.option_revision {
            return Err(VotingError::OptionRevisionMismatch {
                member_id: member_id(),
            });
        }
        if ballot.ballot_revision != input.ballot_revision {
            return Err(VotingError::BallotRevisionMismatch {
                member_id: member_id(),
            });
        }
    }
    Ok(ordered
        .into_iter()
        .map(|ballot| (&ballot.member_id, ballot))
        .collect())
}

fn check_content(ballot: &Ballot, options: &Totals<'_>) -> Result<(), VotingError> {
    if let BallotChoice::Ranked { ranking } = &ballot.choice {
        if ballot.reason.trim().is_empty() {
            return Err(VotingError::BlankRankedReason);
        }
        let mut seen = BTreeSet::new();
        for option in ranking {
            if !options.contains_key(option) {
                return Err(VotingError::UnknownRankedOption);
            }
            if !seen.insert(option) {
                return Err(VotingError::RepeatedRankedOption);
            }
        }
        if seen.len() != options.len() {
            return Err(VotingError::MissingRankedOption);
        }
    }
    // A shape rule added to Types later must fail here rather than be counted past.
    ballot
        .validate_shape()
        .map_err(|_| VotingError::MalformedBallot)
}

/// From the bottom up, an option's position is the number of options it beat on this ballot.
fn add_ranking(totals: &mut Totals<'_>, ranking: &[DecisionOptionId]) -> Result<(), VotingError> {
    for (beaten, option) in ranking.iter().rev().enumerate() {
        let total = totals
            .get_mut(option)
            .ok_or(VotingError::UnknownRankedOption)?;
        *total = add_points(*total, count(beaten)?)?;
    }
    Ok(())
}

fn add_points(total: u32, points: u32) -> Result<u32, VotingError> {
    total.checked_add(points).ok_or(VotingError::TallyOverflow)
}

fn count(value: usize) -> Result<u32, VotingError> {
    u32::try_from(value).map_err(|_| VotingError::TallyOverflow)
}

fn suggestion(scores: &[OptionScore], ranked: usize) -> Option<DecisionOptionId> {
    if ranked < 2 {
        return None;
    }
    let top = scores.iter().map(|option| option.score).max()?;
    let mut leaders = scores.iter().filter(|option| option.score == top);
    let leader = leaders.next()?;
    leaders.next().is_none().then(|| leader.option_id.clone())
}

#[cfg(test)]
#[path = "voting/tests.rs"]
mod tests;
