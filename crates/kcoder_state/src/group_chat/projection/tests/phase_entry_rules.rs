//! The derived phase entries. `Script::refuse` proves a rejected row moved nothing, and that
//! comparison covers these facts too.
use super::*;

fn ids(names: &[&str]) -> Vec<GroupMemberId> {
    names.iter().copied().map(member).collect()
}

fn participants(script: &Script) -> Vec<GroupMemberId> {
    script
        .projection
        .phase_entry()
        .unwrap()
        .participants
        .to_vec()
}

#[test]
fn an_entry_holds_the_online_members_in_join_order_and_the_author() {
    let mut script = Script::new();
    assert!(script.projection.phase_entry().is_none());
    script.ok(offline("m2"));
    script.ok(Event::MemberAdded(MemberAdded {
        member: profile("m0"),
    }));
    script.ok(Event::AuthorChanged(AuthorChanged {
        member_id: member("m3"),
        reason: AuthorChangeReason::UserSelected,
    }));
    let sequence = script.phase(GroupPhase::Proposing);

    let entry = script.projection.phase_entry().unwrap();
    assert_eq!(entry.sequence, sequence);
    assert_eq!(entry.snapshot, *script.projection.phase_snapshot().unwrap());
    assert_eq!(entry.participants.to_vec(), ids(&["m1", "m3", "m0"]));
    assert_eq!(entry.author, member("m3"));
    assert!(entry.plan.is_none());
}

#[test]
fn later_member_and_author_rows_leave_an_entry_alone() {
    let mut script = Script::new();
    script.phase(GroupPhase::Proposing);
    let before = script.projection.phase_entry().unwrap().clone();

    script.ok(offline("m2"));
    script.ok(Event::MemberRestored(MemberRestored {
        member_id: member("m2"),
    }));
    script.ok(Event::MemberRemoved(MemberRemoved {
        member_id: member("m3"),
    }));
    script.ok(Event::MemberAdded(MemberAdded {
        member: profile("m4"),
    }));
    script.ok(Event::AuthorChanged(AuthorChanged {
        member_id: member("m2"),
        reason: AuthorChangeReason::UserSelected,
    }));

    assert!(*script.projection.phase_entry().unwrap() == before);
    assert_eq!(participants(&script), ids(&["m1", "m2", "m3"]));
    assert_eq!(
        script.projection.phase_entry().unwrap().author,
        member("m1")
    );

    script.phase(GroupPhase::Reviewing);
    assert_eq!(participants(&script), ids(&["m1", "m2", "m4"]));
    assert_eq!(
        script.projection.phase_entry().unwrap().author,
        member("m2")
    );
    assert!(
        script.projection.phase_entries()[0] == before,
        "history keeps it"
    );
}

#[test]
fn an_entry_captures_the_live_plan_and_keeps_it_through_an_edit() {
    let mut script = planned();
    let entry = script.projection.phase_entry().unwrap().clone();
    let plan = entry.plan.as_ref().unwrap();
    assert_eq!((plan.version, &*plan.sha256), (1, digest('a').as_str()));

    script.ok(plan_edit(1, 2, 'b'));
    assert!(*script.projection.phase_entry().unwrap() == entry);
    script.ok(Event::PlanVoided(PlanVoided {
        version: 2,
        reason: PlanVoidReason::UserAbandoned,
    }));
    assert!(*script.projection.phase_entry().unwrap() == entry);
    script.phase(GroupPhase::Discussing);
    assert!(script.projection.phase_entry().unwrap().plan.is_none());
}

#[test]
fn pause_and_resume_add_no_entry_and_change_none() {
    let mut script = Script::new();
    script.phase(GroupPhase::Proposing);
    let before = script.projection.phase_entries().to_vec();
    script.ok(Event::Paused(Paused {
        reason: PauseReason::HostRestarted,
    }));
    script.ok(Event::Resumed(Resumed {
        reason: PauseReason::HostRestarted,
    }));
    assert!(script.projection.phase_entries() == before);
}

#[test]
fn entries_line_up_with_the_phase_history_and_replay_to_the_same_values() {
    let script = full_history();
    let (history, entries) = (
        script.projection.phase_history(),
        script.projection.phase_entries(),
    );
    assert_eq!(entries.len(), history.len());
    for (fact, entry) in history.iter().zip(entries) {
        assert_eq!(fact.sequence, entry.sequence);
        assert_eq!(fact.snapshot, entry.snapshot);
    }
    let replayed = GroupProjection::replay(room_id(), &script.rows).unwrap();
    assert!(replayed.phase_entries() == entries);
    assert!(replayed == script.projection);
}

#[test]
fn a_terminal_room_keeps_its_last_running_entry() {
    let script = full_history();
    assert_eq!(script.room().phase, GroupPhase::Closed);
    let entry = script.projection.phase_entry().unwrap();
    assert_eq!(entry.snapshot.phase, GroupPhase::AwaitingFinal);
}

#[test]
fn a_rejected_phase_change_records_no_entry() {
    let mut script = Script::new();
    script.phase(GroupPhase::Proposing);
    let good = script.next_phase(GroupPhase::Reviewing);
    let mut snapshot = good.snapshot;
    snapshot.phase_generation = 1;
    let bad = Event::PhaseChanged(PhaseChanged { snapshot, ..good });

    assert_eq!(script.refuse(bad.clone()), "phase generation must increase");
    assert_eq!(script.projection.phase_entries().len(), 1);

    let mut batch = script.projection.clone();
    let rows = [
        script.envelope(Event::PhaseChanged(good)),
        GroupEventEnvelope::new(script.next() + 1, 9, bad).unwrap(),
    ];
    assert!(batch.apply_all(&rows).is_err());
    assert!(batch == script.projection, "the whole batch rolled back");
    assert_eq!(batch.phase_entries().len(), 1);
}

#[test]
fn an_entry_shows_positions_and_no_digest_in_debug() {
    let script = planned();
    let entry = script.projection.phase_entry().unwrap();
    let shown = format!("{entry:?} {:?}", entry.plan);
    assert!(shown.contains("GroupPhaseEntry"));
    assert!(!shown.contains(&digest('a')));
    assert!(!shown.contains(SECRET));
}
