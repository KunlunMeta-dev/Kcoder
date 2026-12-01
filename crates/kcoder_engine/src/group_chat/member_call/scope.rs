use super::GroupMemberError;
use kcoder_state::group_chat::GroupProjection;
use kcoder_tools::group_chat::{GroupCallScope, GroupVisibleLabel};
use kcoder_types::group_chat::{CallStarted, DecisionState, GroupCallPurpose, MemberStatus};

pub(super) fn submission_scope(
    current: &GroupProjection,
    input: &GroupProjection,
    start: &CallStarted,
) -> Result<GroupCallScope, GroupMemberError> {
    let live = current.room().ok_or(GroupMemberError::Scope)?;
    let frozen = input.room().ok_or(GroupMemberError::Scope)?;
    Ok(match &start.purpose {
        GroupCallPurpose::FloorBid { .. } => GroupCallScope::FloorBid,
        GroupCallPurpose::Proposal {} => GroupCallScope::Proposal,
        GroupCallPurpose::Speak { .. } => GroupCallScope::Speak {
            mentionable: frozen
                .members
                .iter()
                .filter(|member| {
                    member.profile.member_id != start.member_id
                        && live.members.iter().any(|live_member| {
                            live_member.profile.member_id == member.profile.member_id
                                && matches!(live_member.status, MemberStatus::Online {})
                        })
                })
                .map(|member| GroupVisibleLabel {
                    label: member.profile.alias.clone(),
                    id: member.profile.member_id.clone(),
                })
                .collect(),
        },
        GroupCallPurpose::Review {} => {
            let mut proposals = input.proposals().collect::<Vec<_>>();
            proposals.sort_by_key(|proposal| proposal.sequence);
            let mut own = None;
            let mut eligible = Vec::new();
            for (index, proposal) in proposals.into_iter().enumerate() {
                let label = GroupVisibleLabel {
                    label: format!("Proposal {}", index + 1),
                    id: proposal.call_id.clone(),
                };
                if proposal.member_id == &start.member_id {
                    if own.replace(label).is_some() {
                        return Err(GroupMemberError::Scope);
                    }
                } else {
                    eligible.push(label);
                }
            }
            GroupCallScope::Review { eligible, own }
        }
        GroupCallPurpose::ListDecisions {} => GroupCallScope::ListDecisions {
            expected_author: live.author.clone(),
        },
        GroupCallPurpose::Ballot { ballot_revision } => {
            let round = current
                .voting_round(*ballot_revision)
                .ok_or(GroupMemberError::Scope)?;
            let decisions = round
                .opened
                .decisions
                .iter()
                .map(|reference| {
                    frozen
                        .decisions
                        .iter()
                        .find(|decision| {
                            decision.draft.decision_id == reference.decision_id
                                && decision.draft.option_revision == reference.option_revision
                        })
                        .map(|decision| decision.draft.clone())
                        .ok_or(GroupMemberError::Scope)
                })
                .collect::<Result<_, _>>()?;
            GroupCallScope::Ballot { decisions }
        }
        GroupCallPurpose::Draft { .. } => GroupCallScope::Draft {
            expected_author: live.author.clone(),
            resolved_decisions: frozen
                .decisions
                .iter()
                .filter(|decision| decision.state == DecisionState::Resolved)
                .map(|decision| decision.draft.decision_id.clone())
                .collect(),
        },
        GroupCallPurpose::Audit { plan_version } => {
            let plan = frozen
                .plan
                .as_ref()
                .filter(|plan| plan.version == *plan_version)
                .ok_or(GroupMemberError::Scope)?;
            GroupCallScope::Audit {
                plan_sha256: plan.sha256.clone(),
                known_decisions: frozen
                    .decisions
                    .iter()
                    .map(|decision| decision.draft.decision_id.clone())
                    .collect(),
            }
        }
        // The arbiter settles exactly what the vote left open in the frozen input.
        GroupCallPurpose::Arbitrate {} => GroupCallScope::Arbitrate {
            expected_author: live.author.clone(),
            open_decisions: frozen
                .decisions
                .iter()
                .filter(|decision| {
                    matches!(
                        decision.state,
                        DecisionState::Draft | DecisionState::Tallied
                    ) && decision
                        .tally
                        .as_ref()
                        .is_none_or(|tally| tally.suggested.is_none())
                })
                .map(|decision| decision.draft.clone())
                .collect(),
        },
        GroupCallPurpose::Converge { .. } => GroupCallScope::Converge {
            expected_author: live.author.clone(),
        },
        GroupCallPurpose::Summary {}
        | GroupCallPurpose::RecorderAnswer { .. }
        | GroupCallPurpose::ConsultAnswer { .. }
        | GroupCallPurpose::MessageSummary { .. }
        | GroupCallPurpose::Minutes {} => {
            return Err(GroupMemberError::Scope);
        }
    })
}
