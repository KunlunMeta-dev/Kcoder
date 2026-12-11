//! Logical work: the attempts of one member and purpose read as a single slot.
use super::{
    GroupLogicalWork, GroupMachineError, GroupRetryCause, GroupUnavailableCause, GroupWorkStatus,
};
use kcoder_state::group_chat::{GroupCallFact, GroupCallSettlement};
use kcoder_types::ProviderFailureCategory;
use kcoder_types::group_chat::{
    GroupCallOutcome, GroupCallPurpose, GroupMemberId, GroupResponseEffect, MemberStatus,
};
use std::collections::BTreeMap;

use GroupMachineError as Error;

/// How a settled, unaccepted attempt leaves its slot.
enum Failure {
    Retry(GroupRetryCause),
    Exhausted,
    CredentialRejected,
}

/// Per-member attempts of one purpose, each in log order.
pub(super) struct Slots<'a> {
    by_member: BTreeMap<&'a GroupMemberId, Vec<&'a GroupCallFact>>,
}

impl<'a> Slots<'a> {
    /// Rejects what no reading can repair: two accepted results or two live attempts in one
    /// slot, and a retry that names something outside it.
    pub(super) fn collect(
        calls: &[&'a GroupCallFact],
        pick: impl Fn(&GroupCallPurpose) -> bool,
    ) -> Result<Self, Error> {
        let mut by_member: BTreeMap<&GroupMemberId, Vec<&GroupCallFact>> = BTreeMap::new();
        for call in calls.iter().copied() {
            if pick(&call.start.purpose) {
                by_member
                    .entry(&call.start.member_id)
                    .or_default()
                    .push(call);
            }
        }
        for attempts in by_member.values_mut() {
            attempts.sort_by_key(|call| call.started_sequence);
            ensure_one_slot(attempts)?;
        }
        Ok(Self { by_member })
    }

    pub(super) fn members(&self) -> impl Iterator<Item = &'a GroupMemberId> + '_ {
        self.by_member.keys().copied()
    }

    /// The one accepted attempt across members, for a slot that any author may fill.
    pub(super) fn sole_submission(&self) -> Result<Option<(&'a GroupMemberId, u64)>, Error> {
        let mut found = None;
        for (member, attempts) in &self.by_member {
            if let Some(settlement) = attempts.iter().find_map(|call| accepted(call)) {
                if found.is_some() {
                    return Err(Error::ConflictingHistory(
                        "a single-author phase has two accepted results",
                    ));
                }
                found = Some((*member, settlement.sequence));
            }
        }
        Ok(found)
    }

    pub(super) fn work(
        &self,
        member_id: &GroupMemberId,
        status: MemberStatus,
    ) -> Result<GroupLogicalWork, Error> {
        let attempts = self.by_member.get(member_id).map_or(&[][..], Vec::as_slice);
        Ok(GroupLogicalWork {
            member_id: member_id.clone(),
            status: slot_status(attempts, status)?,
            attempts: attempts.len(),
        })
    }
}

fn accepted(call: &GroupCallFact) -> Option<&GroupCallSettlement> {
    call.settlement
        .as_ref()
        .filter(|settlement| settlement.settled.outcome == GroupCallOutcome::Submitted)
}

fn ensure_one_slot(attempts: &[&GroupCallFact]) -> Result<(), Error> {
    if attempts
        .iter()
        .filter(|call| accepted(call).is_some())
        .count()
        > 1
    {
        return Err(Error::ConflictingHistory(
            "one logical slot has two accepted results",
        ));
    }
    if attempts.iter().filter(|call| !call.is_settled()).count() > 1 {
        return Err(Error::ConflictingHistory(
            "one logical slot has two running calls",
        ));
    }
    let names_this_slot = |id| attempts.iter().any(|call| &call.start.call_id == id);
    if attempts
        .iter()
        .filter_map(|call| call.start.retry_of.as_ref())
        .all(names_this_slot)
    {
        return Ok(());
    }
    Err(Error::ConflictingHistory(
        "a retry names a call outside its logical slot",
    ))
}

/// Accepted work is never reissued or undone, so it comes first; a later failed attempt, however
/// it came to exist, changes nothing about it.
fn slot_status(
    attempts: &[&GroupCallFact],
    status: MemberStatus,
) -> Result<GroupWorkStatus, Error> {
    if let Some(call) = attempts.iter().find(|call| accepted(call).is_some()) {
        let sequence = accepted(call).map_or(0, |settlement| settlement.sequence);
        return Ok(GroupWorkStatus::Submitted {
            call_id: call.start.call_id.clone(),
            sequence,
        });
    }
    let unavailable = match status {
        MemberStatus::Online {} => None,
        MemberStatus::Offline { .. } => Some(GroupUnavailableCause::Offline),
        MemberStatus::Removed {} => Some(GroupUnavailableCause::Removed),
    };
    let Some(last) = attempts.last() else {
        return Ok(unavailable.map_or(GroupWorkStatus::NotStarted, GroupWorkStatus::Unavailable));
    };
    let call_id = last.start.call_id.clone();
    let Some(settlement) = &last.settlement else {
        return Ok(GroupWorkStatus::Running { call_id });
    };
    match failure(settlement)? {
        Failure::Exhausted => Ok(GroupWorkStatus::Exhausted { call_id }),
        Failure::CredentialRejected => Ok(GroupWorkStatus::Unavailable(
            GroupUnavailableCause::CredentialRejected,
        )),
        Failure::Retry(cause) => Ok(unavailable.map_or(
            GroupWorkStatus::AwaitingRetry { call_id, cause },
            GroupWorkStatus::Unavailable,
        )),
    }
}

fn failure(settlement: &GroupCallSettlement) -> Result<Failure, Error> {
    use GroupCallOutcome as Outcome;
    use GroupResponseEffect as Effect;
    let settled = &settlement.settled;
    let credential = matches!(
        settled.provider_failure,
        Some(ProviderFailureCategory::AuthenticationError | ProviderFailureCategory::Forbidden)
    );
    match (settled.outcome, settled.response_effect) {
        (Outcome::Cancelled, Some(Effect::NotCounted)) => {
            Ok(Failure::Retry(GroupRetryCause::Cancelled))
        }
        (Outcome::RateLimited, Some(Effect::NotCounted)) => {
            Ok(Failure::Retry(GroupRetryCause::RateLimited))
        }
        (Outcome::NoSubmission, Some(Effect::NotCounted)) => {
            Ok(Failure::Retry(GroupRetryCause::NoSubmission))
        }
        (Outcome::ProviderError, Some(Effect::NotCounted)) if credential => {
            Ok(Failure::CredentialRejected)
        }
        (Outcome::ProviderError, Some(Effect::NotCounted)) => {
            Ok(Failure::Retry(GroupRetryCause::ProviderError))
        }
        (
            Outcome::Timeout | Outcome::NoSubmission | Outcome::ProviderError,
            Some(Effect::Missed),
        ) => Ok(Failure::Exhausted),
        _ => Err(Error::ConflictingHistory(
            "a settlement's outcome and response effect do not fit",
        )),
    }
}
