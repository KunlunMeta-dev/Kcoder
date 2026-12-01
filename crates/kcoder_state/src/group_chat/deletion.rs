//! Terminal group deletion under the original session lease and source tombstone.

use super::GroupSessionLease;
use crate::{
    DeletedHistoryProof, artifact_id_path_component, delete_session_history_files,
    history_store::{GroupDeletionBinding, mark_group_deleted_with_proof, read_deletion_proof},
    session_dir_path,
};
use anyhow::{Context, Result, ensure};
use kcoder_config::{PrivateDirectory, PrivateLeaseMode};
use kcoder_types::group_chat::{GroupPhase, GroupRoomId};
use std::{ffi::OsStr, io::ErrorKind, path::Path};

#[derive(Debug, thiserror::Error)]
pub enum GroupRoomDeletionError {
    #[error("group deletion sequence changed")]
    Stale,
    #[error("group room is still open")]
    NotTerminal,
    #[error(transparent)]
    Unavailable(#[from] anyhow::Error),
}

pub enum GroupRoomDeleteOutcome {
    Deleted(Box<DeletedHistoryProof>),
    NeedsSettlement(Box<GroupSessionLease>),
}

/// A closed room may be deleted only under its verified original lease.
/// After a lost reply, the same sequence can finish cleanup using the durable tombstone.
pub fn delete_terminal_group_room(
    history: &Path,
    workspace: &Path,
    room: GroupRoomId,
    expected_sequence: u64,
) -> Result<GroupRoomDeleteOutcome, GroupRoomDeletionError> {
    validate_history_name(history, &room, expected_sequence)?;
    if let Some(proof) = read_deletion_proof(history, workspace)? {
        return finish_deleted_room(history, workspace, &room, expected_sequence, proof)
            .map(|proof| GroupRoomDeleteOutcome::Deleted(Box::new(proof)));
    }
    let lease = GroupSessionLease::acquire_existing(history, room.clone())?;
    ensure_workspace(&lease, workspace)?;
    let settled = lease.with_confirmed_group(|projection| {
        let Some(state) = projection.room() else {
            return Err(GroupRoomDeletionError::Unavailable(anyhow::anyhow!(
                "group room missing"
            )));
        };
        if state.last_sequence != expected_sequence {
            return Err(GroupRoomDeletionError::Stale);
        }
        if !matches!(state.phase, GroupPhase::Closed | GroupPhase::Finalized) {
            return Err(GroupRoomDeletionError::NotTerminal);
        }
        Ok(projection.unresolved_calls().next().is_none())
    })??;
    if !settled {
        return Ok(GroupRoomDeleteOutcome::NeedsSettlement(Box::new(lease)));
    }

    let group = lease.deletion_binding(expected_sequence)?;
    let proof = mark_group_deleted_with_proof(history, workspace, &group)?;
    finish_cleanup(history, workspace, &group, &proof)?;
    Ok(GroupRoomDeleteOutcome::Deleted(Box::new(proof)))
}

fn validate_history_name(history: &Path, room: &GroupRoomId, sequence: u64) -> Result<()> {
    let name = format!("{}.jsonl", artifact_id_path_component(room.as_str()));
    ensure!(
        history.is_absolute()
            && room.is_valid()
            && sequence > 0
            && history.file_name() == Some(OsStr::new(&name)),
        "group deletion does not name the original history"
    );
    Ok(())
}

fn ensure_workspace(lease: &GroupSessionLease, workspace: &Path) -> Result<()> {
    ensure!(
        dunce::canonicalize(lease.workspace())? == dunce::canonicalize(workspace)?,
        "group deletion workspace changed"
    );
    Ok(())
}

fn finish_deleted_room(
    history: &Path,
    workspace: &Path,
    room: &GroupRoomId,
    sequence: u64,
    proof: DeletedHistoryProof,
) -> Result<DeletedHistoryProof, GroupRoomDeletionError> {
    let group = proof
        .group()
        .context("deletion proof does not name a group")?;
    if group.confirmed_sequence != sequence {
        return Err(GroupRoomDeletionError::Stale);
    }
    check_deleted_room_identity(group, room, &proof)?;
    let parent =
        PrivateDirectory::open_existing(history.parent().context("group history has no parent")?)?;
    parent.verify_trusted_config_directory()?;
    let lease_name = history.with_extension("lease");
    let lease_name = lease_name.file_name().context("group lease has no name")?;
    let _held = parent
        .try_existing_portable_lock_in_trusted_directory(
            lease_name,
            &group.lease,
            PrivateLeaseMode::Exclusive,
        )?
        .context("group session is already owned")?;
    finish_cleanup(history, workspace, group, &proof)?;
    Ok(proof)
}

fn check_deleted_room_identity(
    group: &GroupDeletionBinding,
    room: &GroupRoomId,
    proof: &DeletedHistoryProof,
) -> Result<()> {
    ensure!(
        &group.room == room && proof.thread_id() == room.as_str(),
        "group deletion proof room changed"
    );
    Ok(())
}

fn finish_cleanup(
    history: &Path,
    workspace: &Path,
    group: &GroupDeletionBinding,
    proof: &DeletedHistoryProof,
) -> Result<()> {
    check_deleted_room_identity(group, &group.room, proof)?;
    proof.verify(history, workspace)?;
    let session = session_dir_path(
        history.parent().context("group history has no parent")?,
        group.room.as_str(),
    );
    match std::fs::symlink_metadata(&session) {
        Ok(metadata) => {
            ensure!(
                metadata.file_type().is_dir(),
                "group session directory was replaced"
            );
            let current = PrivateDirectory::open_existing(&session)?;
            current.verify_trusted_config_directory()?;
            ensure!(
                current.directory_identity()? == group.session_directory,
                "group session directory identity changed"
            );
        }
        Err(error) if error.kind() == ErrorKind::NotFound => {}
        Err(error) => return Err(error.into()),
    }
    delete_session_history_files(history)?;
    proof.verify(history, workspace)
}

#[cfg(all(test, any(target_os = "linux", windows)))]
mod tests;
