//! The checks every evaluation starts from, and read access to what passed them.
use super::graph;
use super::{GroupMachineError, GroupPhaseBinding, GroupPlanIdentity};
use kcoder_state::group_chat::{
    GroupCallFact, GroupPhaseEntry, GroupPlanFact, GroupPlanOrigin, GroupProjection,
};
use kcoder_types::group_chat::{
    GroupCallId, GroupCallPurpose, GroupMemberId, GroupPhase, GroupRoomState, MemberStatus,
};

use GroupMachineError as Error;

pub(super) struct Evidence<'a> {
    pub(super) projection: &'a GroupProjection,
    pub(super) host_has_results: bool,
    pub(super) room: &'a GroupRoomState,
    /// `None` only in `Configuring`.
    pub(super) entry: Option<&'a GroupPhaseEntry>,
    /// Every call of this exact phase generation, in call-id order.
    pub(super) calls: Vec<&'a GroupCallFact>,
}

impl<'a> Evidence<'a> {
    /// Fails closed before anything can be scheduled. A terminal room needs only its identity:
    /// nothing runs there, and its last phase may well have had an older charter.
    pub(super) fn read(projection: &'a GroupProjection) -> Result<Self, Error> {
        let room = projection.room().ok_or(Error::MissingRoom)?;
        if !projection.proves_absence() {
            return Err(Error::IncompleteProjection);
        }
        let entry = projection.phase_entry();
        let evidence = Self {
            projection,
            host_has_results: false,
            room,
            entry,
            calls: projection
                .calls()
                // A recorder answer serves the user beside the pipeline: no phase waits for
                // it, drains it or counts it.
                .filter(|call| {
                    call.start.snapshot.phase_generation == room.phase_generation
                        && !call.start.purpose.is_record_work()
                })
                .collect(),
        };
        if graph::is_terminal(room.phase) {
            return Ok(evidence);
        }
        evidence.ensure_phase_facts()?;
        evidence.ensure_current_charter()?;
        evidence.ensure_no_stale_round()?;
        evidence.ensure_calls_fit_phase()?;
        Ok(evidence)
    }

    /// The fold keeps the room and its phase rows in step but not on this graph, which is
    /// policy. Reading every row also means the lineage counted later is a real one.
    fn ensure_phase_facts(&self) -> Result<(), Error> {
        let (history, entries) = (
            self.projection.phase_history(),
            self.projection.phase_entries(),
        );
        let aligned = history.len() == entries.len()
            && history.iter().zip(entries).all(|(fact, entry)| {
                fact.sequence == entry.sequence && fact.snapshot == entry.snapshot
            });
        if !aligned {
            return Err(Error::InconsistentProjection(
                "phase facts and phase entries disagree",
            ));
        }
        if !history
            .iter()
            .all(|fact| graph::is_legal_edge(fact.from, fact.snapshot.phase, fact.reason))
        {
            return Err(Error::InconsistentProjection(
                "a recorded phase change is not in the graph",
            ));
        }
        match self.entry {
            None if self.room.phase == GroupPhase::Configuring => Ok(()),
            None => Err(Error::InconsistentProjection("the phase has no entry row")),
            Some(entry)
                if entry.snapshot.phase == self.room.phase
                    && entry.snapshot.phase_generation == self.room.phase_generation =>
            {
                Ok(())
            }
            Some(_) => Err(Error::InconsistentProjection(
                "the room is not in the phase of its latest row",
            )),
        }
    }

    fn ensure_current_charter(&self) -> Result<(), Error> {
        let Some(entry) = self.entry else {
            return Ok(());
        };
        let (snapshot, current) = (entry.snapshot.charter_revision, self.room.charter_revision);
        if snapshot == current || self.room.phase == GroupPhase::Discussing {
            return Ok(());
        }
        Err(Error::ObsoleteCharter { snapshot, current })
    }

    /// `VotingOpened` is refused while another round is open, so an old round left open blocks
    /// the room and can only be voided. It never counts for this phase.
    fn ensure_no_stale_round(&self) -> Result<(), Error> {
        let Some(round) = self.projection.open_voting() else {
            return Ok(());
        };
        if self.entry.map(|entry| entry.snapshot) == Some(round.opened.snapshot) {
            return Ok(());
        }
        Err(Error::StaleVotingRound {
            ballot_revision: round.opened.ballot_revision,
        })
    }

    /// The fold leaves these combinations to policy, and each one would make a count wrong.
    fn ensure_calls_fit_phase(&self) -> Result<(), Error> {
        let frozen_input = self
            .entry
            .filter(|_| graph::has_frozen_input(self.room.phase))
            .map(|entry| entry.snapshot);
        for call in &self.calls {
            let start = &call.start;
            if start.snapshot.phase != self.room.phase
                || !graph::purpose_fits_phase(self.room.phase, &start.purpose)
            {
                return Err(Error::ConflictingHistory(
                    "a call does not belong to its phase",
                ));
            }
            let reads_latest_evidence = matches!(
                start.purpose,
                GroupCallPurpose::Summary {} | GroupCallPurpose::Converge { .. }
            );
            if !reads_latest_evidence
                && frozen_input.is_some_and(|snapshot| snapshot != start.snapshot)
            {
                return Err(Error::ConflictingHistory(
                    "a parallel call does not use the phase snapshot",
                ));
            }
        }
        Ok(())
    }

    pub(super) fn binding(&self, ballot_revision: Option<u32>) -> GroupPhaseBinding {
        GroupPhaseBinding {
            based_on_sequence: self.room.last_sequence,
            phase: self.room.phase,
            phase_generation: self.room.phase_generation,
            charter_revision: self.room.charter_revision,
            snapshot: self.entry.map(|entry| entry.snapshot),
            ballot_revision,
        }
    }

    /// `Configuring` never asks: only phases with a row have an entry to read.
    pub(super) fn entry(&self) -> Result<&'a GroupPhaseEntry, Error> {
        self.entry
            .ok_or(Error::InconsistentProjection("the phase has no entry row"))
    }

    pub(super) fn unresolved_calls(&self) -> Vec<GroupCallId> {
        self.calls
            .iter()
            // Reveal and phase advancement are distinct journal entries. Once votes are
            // public the remaining transports can finish, but cannot change that tally.
            .filter(|call| !matches!(call.start.purpose, GroupCallPurpose::Ballot { ballot_revision }
                if self.projection.voting_round(ballot_revision).is_some_and(|round|
                    matches!(round.end, Some(kcoder_state::group_chat::GroupVotingEnd::Revealed { .. })))))
            .filter(|call| {
                if call.is_settled() { return false; }
                // Revealing a ballot is durable. On the next scheduler tick the
                // clock trigger is gone, but that round can no longer accept votes.
                if self.room.policy.model_auto_arbitration()
                    && matches!(call.start.purpose, GroupCallPurpose::Ballot { .. })
                    && super::super::member_call::finishing_late(self.projection, &call.start)
                {
                    return false;
                }
                !self.host_has_results || !matches!(call.start.purpose,
                    GroupCallPurpose::Proposal {} | GroupCallPurpose::Review {} | GroupCallPurpose::Ballot { .. })
            })
            .map(|call| call.start.call_id.clone())
            .collect()
    }

    pub(super) fn member_status(&self, member_id: &GroupMemberId) -> Result<MemberStatus, Error> {
        self.room
            .members
            .iter()
            .find(|member| &member.profile.member_id == member_id)
            .map(|member| member.status)
            .ok_or(Error::InconsistentProjection("a member does not exist"))
    }

    /// Online members who take part in the phases, which leaves the recorder out.
    pub(super) fn online_participants(&self) -> usize {
        self.room
            .members
            .iter()
            .filter(|member| {
                matches!(member.status, MemberStatus::Online {}) && member.profile.deliberates()
            })
            .count()
    }

    /// Online deliberating members. The recorder never takes over phase work.
    pub(super) fn online_members(&self) -> impl Iterator<Item = &'a GroupMemberId> {
        self.room
            .members
            .iter()
            .filter(|member| {
                matches!(member.status, MemberStatus::Online {}) && member.profile.deliberates()
            })
            .map(|member| &member.profile.member_id)
    }

    /// The live plan, or an error if the room has none or its fact disagrees with it.
    pub(super) fn live_plan(&self) -> Result<(GroupPlanIdentity, &'a GroupPlanFact), Error> {
        let plan = self.room.plan.as_ref().ok_or(Error::PlanNotCurrent)?;
        let fact = self
            .projection
            .plan_version(plan.version)
            .filter(|fact| fact.sha256 == plan.sha256)
            .ok_or(Error::InconsistentProjection(
                "the live plan has no matching fact",
            ))?;
        let identity = GroupPlanIdentity {
            version: plan.version,
            sha256: plan.sha256.clone(),
        };
        Ok((identity, fact))
    }

    /// The call that actually wrote a version's text. A user edit keeps its draft's authorship,
    /// and versions only grow, so a link that does not go back is a broken history.
    pub(super) fn plan_origin(
        &self,
        fact: &'a GroupPlanFact,
    ) -> Result<(&'a GroupCallId, &'a GroupMemberId), Error> {
        let mut current = fact;
        loop {
            match &current.origin {
                GroupPlanOrigin::Call { call_id, member_id } => return Ok((call_id, member_id)),
                GroupPlanOrigin::User { previous_version } => {
                    current = self
                        .projection
                        .plan_version(*previous_version)
                        .filter(|previous| previous.version < current.version)
                        .ok_or(Error::InconsistentProjection(
                            "a plan edit has no earlier version",
                        ))?;
                }
            }
        }
    }
}
