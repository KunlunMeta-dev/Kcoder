use super::*;
use crate::{AppState, SessionMode, group_chat::*};
use kcoder_types::{StudioWorkMode, group_chat::*};
use std::cell::Cell;

use GroupCallPurpose as Purpose;
use GroupEvent as Event;

#[allow(clippy::duplicate_mod)]
#[path = "../projection/tests/fixtures.rs"]
mod fixtures;

fn owned_room(root: &Path, workspace: &Path) -> (GroupSessionLease, GroupProjectionWriter) {
    let state = AppState::new(workspace);
    let id = GroupRoomId::new(state.session_id());
    let history = root.join(format!("{}.jsonl", id.as_str()));
    state.with_deferred_history_path(&history);
    state
        .enter_session_mode_before_first_message(SessionMode::GroupChat)
        .unwrap();
    state.materialize_history().unwrap();
    let mut lease = GroupSessionLease::acquire_for_creation(&history, id.clone()).unwrap();
    let log = GroupEventLog::create(lease.session_directory()).unwrap();
    let mut writer = GroupProjectionWriter::new(log, id.clone());
    assert!(matches!(
        writer
            .append(
                0,
                1,
                Event::RoomCreated(fixtures::configuration(id.as_str()))
            )
            .unwrap(),
        GroupAppendOutcome::Committed(_)
    ));
    lease.bind_new_group().unwrap();
    (lease, writer)
}

#[test]
fn native_read_snapshot_excludes_a_writer_and_then_observes_its_revocation() {
    let root = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (lease, mut writer) = owned_room(root.path(), workspace.path());
    let pause = || {
        Event::Paused(Paused {
            reason: PauseReason::User,
        })
    };
    let attempt = lease
        .with_confirmed_group(|projection| {
            assert_eq!(projection.room().unwrap().paused, None);
            writer.append(1, 2, pause())
        })
        .unwrap();
    assert!(matches!(
        attempt,
        Err(GroupProjectionWriteError::Log(GroupLogError::Busy))
    ));
    assert!(matches!(
        writer.append(1, 2, pause()).unwrap(),
        GroupAppendOutcome::Committed(_)
    ));
    assert_eq!(
        lease
            .with_confirmed_group(|projection| projection.room().unwrap().paused)
            .unwrap(),
        Some(PauseReason::User)
    );
}

#[test]
fn native_read_snapshot_never_runs_its_callback_on_an_uncertain_append() {
    use super::super::fault::{self, FaultAction, FaultPoint};
    let root = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (lease, mut writer) = owned_room(root.path(), workspace.path());
    fault::arm(FaultPoint::AfterWriteBeforeSync, FaultAction::Fail);
    let GroupAppendOutcome::Uncertain(uncertain) = writer
        .append(
            1,
            2,
            Event::Paused(Paused {
                reason: PauseReason::User,
            }),
        )
        .unwrap()
    else {
        panic!("expected an uncertain original append");
    };
    let invoked = Cell::new(false);
    assert!(lease.with_confirmed_group(|_| invoked.set(true)).is_err());
    assert!(!invoked.get());
    assert!(matches!(
        writer.reconcile(&uncertain.pending.identity).unwrap(),
        GroupReconciliation::Committed(_)
    ));
    assert_eq!(
        lease
            .with_confirmed_group(|projection| projection.room().unwrap().paused)
            .unwrap(),
        Some(PauseReason::User)
    );
}
