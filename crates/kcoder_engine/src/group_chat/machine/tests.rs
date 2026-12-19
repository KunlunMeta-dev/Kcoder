//! The tables themselves. Their behavior against real rows is in `tests/group_chat_machine.rs`.
use super::graph::{EDGES, check_trigger, is_legal_edge, purpose_fits_phase};
use super::{GroupMachineError, GroupPlanIdentity, GroupProgressionTrigger};
use kcoder_types::group_chat::{GroupCallPurpose, GroupPhase, PhaseChangeReason};

const NONTERMINAL: [GroupPhase; 10] = [
    GroupPhase::Configuring,
    GroupPhase::Proposing,
    GroupPhase::Reviewing,
    GroupPhase::Discussing,
    GroupPhase::ListingDecisions,
    GroupPhase::Voting,
    GroupPhase::UserResolving,
    GroupPhase::Drafting,
    GroupPhase::Auditing,
    GroupPhase::AwaitingFinal,
];

#[test]
fn no_edge_enters_configuring_or_a_terminal_phase() {
    for edge in EDGES {
        assert_ne!(edge.to, GroupPhase::Configuring);
        assert!(!matches!(
            edge.to,
            GroupPhase::Finalized | GroupPhase::Closed
        ));
        if matches!(edge.from, GroupPhase::Finalized | GroupPhase::Closed) {
            assert_eq!(edge.to, GroupPhase::Discussing);
            assert_eq!(edge.reasons, &[PhaseChangeReason::CharterRevised]);
        }
        assert_ne!(edge.from, edge.to);
        assert!(!edge.reasons.is_empty());
    }
}

#[test]
fn only_an_audit_returns_a_plan() {
    for edge in EDGES {
        assert_eq!(
            edge.reasons.contains(&PhaseChangeReason::PlanReturned),
            edge.from == GroupPhase::Auditing && edge.to == GroupPhase::Drafting
        );
    }
    assert!(!is_legal_edge(
        GroupPhase::Auditing,
        GroupPhase::Drafting,
        PhaseChangeReason::Completed
    ));
}

#[test]
fn every_working_phase_can_be_left() {
    for phase in NONTERMINAL {
        assert!(EDGES.iter().any(|edge| edge.from == phase), "{phase:?}");
    }
}

#[test]
fn user_start_exists_only_before_the_room_started() {
    for phase in NONTERMINAL {
        let result = check_trigger(phase, GroupProgressionTrigger::UserStart);
        assert_eq!(
            result.is_ok(),
            phase == GroupPhase::Configuring,
            "{phase:?}"
        );
    }
}

#[test]
fn a_terminal_phase_reports_itself_and_refuses_the_rest() {
    for phase in [GroupPhase::Finalized, GroupPhase::Closed] {
        assert_eq!(
            check_trigger(phase, GroupProgressionTrigger::Automatic),
            Ok(false)
        );
        for trigger in [
            GroupProgressionTrigger::UserStart,
            GroupProgressionTrigger::UserAdvance,
        ] {
            assert_eq!(
                check_trigger(phase, trigger),
                Err(GroupMachineError::Terminal(phase))
            );
        }
    }
}

#[test]
fn a_summary_fits_every_phase_and_nothing_else_does() {
    for phase in NONTERMINAL {
        assert!(purpose_fits_phase(phase, &GroupCallPurpose::Summary {}));
    }
    let homes = [
        (GroupCallPurpose::Proposal {}, GroupPhase::Proposing),
        (GroupCallPurpose::Review {}, GroupPhase::Reviewing),
        (
            GroupCallPurpose::ListDecisions {},
            GroupPhase::ListingDecisions,
        ),
        (
            GroupCallPurpose::Ballot { ballot_revision: 1 },
            GroupPhase::Voting,
        ),
        (
            GroupCallPurpose::Draft { plan_version: 1 },
            GroupPhase::Drafting,
        ),
        (
            GroupCallPurpose::Audit { plan_version: 1 },
            GroupPhase::Auditing,
        ),
        (GroupCallPurpose::Arbitrate {}, GroupPhase::UserResolving),
    ];
    for (purpose, home) in homes {
        for phase in NONTERMINAL {
            assert_eq!(purpose_fits_phase(phase, &purpose), phase == home);
        }
    }
}

#[test]
fn a_plan_digest_stays_out_of_debug() {
    let plan = GroupPlanIdentity {
        version: 3,
        sha256: "f".repeat(64),
    };
    let shown = format!("{plan:?}");
    assert!(shown.contains('3'));
    assert!(!shown.contains("fff"));
}

#[test]
fn finalized_or_closed_rooms_reopen_only_for_a_charter_revision() {
    for phase in [GroupPhase::Finalized, GroupPhase::Closed] {
        assert!(is_legal_edge(
            phase,
            GroupPhase::Discussing,
            PhaseChangeReason::CharterRevised
        ));
        assert!(!is_legal_edge(
            phase,
            GroupPhase::Discussing,
            PhaseChangeReason::UserAbandoned
        ));
    }
}
