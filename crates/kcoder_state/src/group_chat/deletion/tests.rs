use super::*;
use crate::{AppState, SessionMode, group_chat::*};
use kcoder_types::{StudioWorkMode, group_chat::*};
use std::{fs, path::PathBuf};

use GroupCallPurpose as Purpose;
use GroupEvent as Event;

// Shares the projection's private fixtures, as the ballot tests do.
#[allow(clippy::duplicate_mod)]
#[path = "../projection/tests/fixtures.rs"]
mod fixtures;

struct Room {
    history: PathBuf,
    directory: PathBuf,
    id: GroupRoomId,
}

fn room(root: &Path, workspace: &Path, terminal: bool, unfinished: bool) -> Room {
    let state = AppState::new(workspace);
    let id = GroupRoomId::new(state.session_id());
    let history = root.join(format!("{}.jsonl", id.as_str()));
    state.with_deferred_history_path(&history);
    state
        .enter_session_mode_before_first_message(SessionMode::GroupChat)
        .unwrap();
    state.materialize_history().unwrap();
    let mut lease = GroupSessionLease::acquire_for_creation(&history, id.clone()).unwrap();
    let directory = lease.session_directory().to_path_buf();
    let mut writer =
        GroupProjectionWriter::new(GroupEventLog::create(&directory).unwrap(), id.clone());
    assert!(matches!(
        writer
            .append(
                0,
                1,
                GroupEvent::RoomCreated(fixtures::configuration(id.as_str()))
            )
            .unwrap(),
        GroupAppendOutcome::Committed(_)
    ));
    lease.bind_new_group().unwrap();
    let mut sequence = 1;
    if unfinished {
        let snapshot = GroupPhaseSnapshot {
            phase: GroupPhase::Proposing,
            charter_revision: 1,
            phase_generation: 2,
            input_event_watermark: sequence,
        };
        assert!(matches!(
            writer
                .append(
                    sequence,
                    2,
                    GroupEvent::PhaseChanged(PhaseChanged {
                        from: GroupPhase::Configuring,
                        snapshot,
                        reason: PhaseChangeReason::UserAdvanced,
                    }),
                )
                .unwrap(),
            GroupAppendOutcome::Committed(_)
        ));
        sequence += 1;
        assert!(matches!(
            writer
                .append(
                    sequence,
                    3,
                    GroupEvent::CallStarted(CallStarted {
                        call_id: GroupCallId::new("unfinished"),
                        member_id: fixtures::member("m1"),
                        purpose: GroupCallPurpose::Proposal {},
                        snapshot,
                        model_selection: fixtures::profile("m1").model_selection,
                        retry_of: None,
                    }),
                )
                .unwrap(),
            GroupAppendOutcome::Committed(_)
        ));
        sequence += 1;
    }
    if terminal {
        let closed_from = if unfinished {
            GroupPhase::Proposing
        } else {
            GroupPhase::Configuring
        };
        assert!(matches!(
            writer
                .append(
                    sequence,
                    4,
                    GroupEvent::RoomClosed(RoomClosed { closed_from })
                )
                .unwrap(),
            GroupAppendOutcome::Committed(_)
        ));
    }
    Room {
        history,
        directory,
        id,
    }
}

fn proof(outcome: GroupRoomDeleteOutcome) -> DeletedHistoryProof {
    let GroupRoomDeleteOutcome::Deleted(proof) = outcome else {
        panic!("expected a terminal group deletion proof");
    };
    *proof
}

fn fixture(root: &tempfile::TempDir) -> (PathBuf, PathBuf) {
    let base = root.path().canonicalize().unwrap();
    let workspace = base.join("workspace");
    fs::create_dir(&workspace).unwrap();
    let history = base.join("history");
    PrivateDirectory::open_or_create(&history).unwrap();
    (history, workspace)
}

#[test]
fn terminal_room_deletion_replays_the_same_receipt_and_preserves_its_peer() {
    let root = tempfile::tempdir().unwrap();
    let (history, workspace) = fixture(&root);
    let target = room(&history, &workspace, true, false);
    let peer = room(&history, &workspace, false, false);
    let peer_log = peer.directory.join("group/events.jsonl");
    let peer_before = fs::read(&peer_log).unwrap();
    assert!(matches!(
        delete_terminal_group_room(&peer.history, &workspace, peer.id.clone(), 1),
        Err(GroupRoomDeletionError::NotTerminal)
    ));
    assert!(matches!(
        delete_terminal_group_room(&target.history, &workspace, target.id.clone(), 1),
        Err(GroupRoomDeletionError::Stale)
    ));
    let first = proof(
        delete_terminal_group_room(&target.history, &workspace, target.id.clone(), 2).unwrap(),
    );
    let repeated = proof(
        delete_terminal_group_room(&target.history, &workspace, target.id.clone(), 2).unwrap(),
    );
    assert!(first.is_group());
    assert_eq!(first, repeated);
    assert!(!target.history.exists() && !target.directory.exists());
    assert!(target.history.with_extension("lease").is_file());
    assert!(peer.history.is_file());
    assert_eq!(fs::read(peer_log).unwrap(), peer_before);
    assert!(matches!(
        delete_terminal_group_room(&target.history, &workspace, target.id, 3),
        Err(GroupRoomDeletionError::Stale)
    ));
}

#[test]
fn retry_cleans_the_original_directory_after_the_tombstone_without_adopting_a_replacement() {
    let root = tempfile::tempdir().unwrap();
    let (history, workspace) = fixture(&root);
    let target = room(&history, &workspace, true, false);
    let lease = GroupSessionLease::acquire_existing(&target.history, target.id.clone()).unwrap();
    let binding = lease.deletion_binding(2).unwrap();
    let first = mark_group_deleted_with_proof(&target.history, &workspace, &binding).unwrap();
    drop(lease);
    assert!(!target.history.exists() && target.directory.is_dir());

    let original = target.directory.with_extension("original");
    fs::rename(&target.directory, &original).unwrap();
    fs::create_dir(&target.directory).unwrap();
    let marker = target.directory.join("foreign");
    fs::write(&marker, b"keep this replacement").unwrap();
    assert!(delete_terminal_group_room(&target.history, &workspace, target.id.clone(), 2).is_err());
    assert_eq!(fs::read(&marker).unwrap(), b"keep this replacement");
    assert!(original.is_dir());
    fs::remove_file(marker).unwrap();
    fs::remove_dir(&target.directory).unwrap();
    fs::rename(&original, &target.directory).unwrap();

    let repeated =
        proof(delete_terminal_group_room(&target.history, &workspace, target.id, 2).unwrap());
    assert_eq!(first, repeated);
    assert!(!target.directory.exists());
}

#[test]
fn unfinished_terminal_room_keeps_the_exact_lease_for_recovery() {
    let root = tempfile::tempdir().unwrap();
    let (history, workspace) = fixture(&root);
    let target = room(&history, &workspace, true, true);
    let GroupRoomDeleteOutcome::NeedsSettlement(lease) =
        delete_terminal_group_room(&target.history, &workspace, target.id.clone(), 4).unwrap()
    else {
        panic!("expected settlement under the original lease");
    };
    assert!(target.history.is_file());
    assert!(lease.matches_history(&target.history));
    assert_eq!(lease.room_id(), &target.id);
    assert!(GroupSessionLease::acquire_existing(&target.history, target.id).is_err());
    assert!(
        read_deletion_proof(&target.history, &workspace)
            .unwrap()
            .is_none()
    );
}
