//! The long-lived group owner uses the ordinary history lease name. The group's
//! persisted binding pins its original identity across process restarts.
use super::{GroupProjection, GroupProjectionReader, GroupWorkspaceLease};
use crate::{
    AppState, SessionMode, artifact_id_path_component, history_persisted_base_cwd,
    history_persisted_session_mode, history_store, session_dir_path,
};
use anyhow::{Context, Result, ensure};
use kcoder_config::{
    PortableLeaseIdentity, PrivateDirectory, PrivateLeaseMode, VerifiedPrivateLease,
};
use kcoder_types::group_chat::GroupRoomId;
use serde::{Deserialize, Serialize};
use std::{
    ffi::{OsStr, OsString},
    fs::File,
    io::Read,
    path::{Path, PathBuf},
    sync::Mutex,
};

const OWNER_BINDING: &str = "owner.binding.json";
const MAX_BINDING_BYTES: u64 = 4096;

#[cfg(test)]
mod tests;

#[derive(Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct LeaseBinding {
    room: GroupRoomId,
    lease: PortableLeaseIdentity,
    history: PortableLeaseIdentity,
    group_directory: String,
}

/// Owns the same exclusive session lease used by ordinary thread lifecycle.
/// It does not grant Native execution or tool permissions.
pub struct GroupSessionLease {
    parent_path: PathBuf,
    parent: PrivateDirectory,
    parent_identity: String,
    history_name: OsString,
    history_pin: File,
    history_identity: PortableLeaseIdentity,
    lease_name: OsString,
    held: VerifiedPrivateLease,
    session_directory: PathBuf,
    workspace: PathBuf,
    room: GroupRoomId,
    group: Option<BoundGroup>,
    workspace_owner: Option<GroupWorkspaceLease>,
    reader: Mutex<Option<GroupProjectionReader>>,
}

struct BoundGroup {
    directory: PrivateDirectory,
    directory_identity: String,
    binding_identity: PortableLeaseIdentity,
    binding_pin: File,
}

impl GroupSessionLease {
    pub fn has_workspace_owner(&self) -> bool {
        self.workspace_owner.is_some()
    }

    pub fn attach_workspace_owner(&mut self, owner: GroupWorkspaceLease) -> Result<()> {
        ensure!(
            self.workspace_owner.is_none(),
            "group workspace already owned"
        );
        owner.verify_workspace(&self.workspace)?;
        self.verify()?;
        self.workspace_owner = Some(owner);
        Ok(())
    }

    /// Rebuild the room's parent identity without restoring a normal conversation.
    /// The original room owner must already hold and verify the group binding.
    pub fn restore_state(&self) -> Result<AppState> {
        ensure!(self.group.is_some(), "group ownership is not published");
        self.verify()?;
        let path = self.parent_path.join(&self.history_name);
        let state = AppState::restore_group_history(&path, self.room.as_str(), &self.workspace)?;
        self.verify()?;
        Ok(state)
    }

    /// Acquire the ordinary lease for a new room's already materialized task.
    /// The caller must publish the group and bind it before admitting workers.
    pub fn acquire_for_creation(history: &Path, room: GroupRoomId) -> Result<Self> {
        Self::acquire(history, room, true)
    }

    /// Reopen only with the original persisted room ownership identity.
    pub fn acquire_existing(history: &Path, room: GroupRoomId) -> Result<Self> {
        Self::acquire(history, room, false)
    }

    fn acquire(history: &Path, room: GroupRoomId, creating: bool) -> Result<Self> {
        ensure!(
            room.is_valid() && history.is_absolute(),
            "invalid group history identity"
        );
        let history_name = history.file_name().context("group history has no name")?;
        let expected_name = format!("{}.jsonl", artifact_id_path_component(room.as_str()));
        ensure!(
            history_name == OsStr::new(&expected_name),
            "history does not belong to the group room"
        );
        let parent_path = history
            .parent()
            .context("group history has no directory")?
            .to_owned();
        let parent = PrivateDirectory::open_existing(&parent_path)?;
        parent.verify_trusted_config_directory()?;
        let parent_identity = parent.directory_identity()?;
        let lease_name = Path::new(history_name)
            .with_extension("lease")
            .into_os_string();
        let session_directory = session_dir_path(&parent_path, room.as_str());

        let history_pin = parent.open_single_link_regular_file(history_name)?;
        ensure!(
            history_pin.metadata()?.len() == 0,
            "group history must have an empty transcript"
        );
        let history_identity = PortableLeaseIdentity::from_regular_handle(&history_pin)?;
        ensure!(
            history_store::has_source_record(history)?,
            "group requires a materialized history source"
        );
        ensure!(
            history_persisted_session_mode(history)? == SessionMode::GroupChat,
            "group ownership requires a persisted group_chat session"
        );
        let expected = if creating {
            if let Err(error) = parent.open_read_write_file(&lease_name, true)
                && !super::binding::is_occupied(&error)
            {
                return Err(error);
            }
            parent.portable_regular_identity_in_trusted_directory(&lease_name)?
        } else {
            let group = PrivateDirectory::open_existing(&session_directory.join("group"))?;
            let (binding, _) = read_binding(&group)?;
            ensure!(binding.room == room, "group lease room changed");
            binding.lease
        };
        let held = parent
            .try_existing_portable_lock_in_trusted_directory(
                &lease_name,
                &expected,
                PrivateLeaseMode::Exclusive,
            )?
            .context("group session is already owned")?;

        history_store::HistorySource::bind(history)?.check()?;
        let workspace =
            history_persisted_base_cwd(history)?.context("group history has no workspace")?;
        let mut lease = Self {
            parent_path,
            parent,
            parent_identity,
            history_name: history_name.to_owned(),
            history_pin,
            history_identity,
            lease_name,
            held,
            session_directory,
            workspace,
            room,
            group: None,
            workspace_owner: None,
            reader: Mutex::new(None),
        };
        if !creating {
            lease.bind_group(false)?;
        }
        lease.verify()?;
        Ok(lease)
    }

    pub fn bind_new_group(&mut self) -> Result<()> {
        ensure!(self.group.is_none(), "group session lease is already bound");
        self.verify()?;
        self.bind_group(true)?;
        self.verify()
    }

    fn bind_group(&mut self, creating: bool) -> Result<()> {
        let directory = PrivateDirectory::open_existing(&self.session_directory.join("group"))?;
        directory.verify_private_directory()?;
        let directory_identity = directory.directory_identity()?;
        let expected = LeaseBinding {
            room: self.room.clone(),
            lease: self.held.identity().clone(),
            history: self.history_identity.clone(),
            group_directory: directory_identity.clone(),
        };
        if creating {
            let bytes = serde_json::to_vec(&expected)?;
            directory.atomic_publish_from_reader(
                OsStr::new(OWNER_BINDING),
                &mut bytes.as_slice(),
                false,
                || {
                    self.verify()?;
                    Ok(())
                },
            )?;
        }
        let (binding, binding_pin) = read_binding(&directory)?;
        ensure!(
            binding == expected,
            "group session ownership binding changed"
        );
        let binding_identity = directory.portable_regular_handle_identity(&binding_pin)?;
        self.group = Some(BoundGroup {
            directory,
            directory_identity,
            binding_identity,
            binding_pin,
        });
        Ok(())
    }

    pub(super) fn deletion_binding(
        &self,
        sequence: u64,
    ) -> Result<history_store::GroupDeletionBinding> {
        self.verify()?;
        ensure!(self.group.is_some(), "group owner is not bound");
        let directory = PrivateDirectory::open_existing(&self.session_directory)?;
        directory.verify_trusted_config_directory()?;
        Ok(history_store::GroupDeletionBinding {
            room: self.room.clone(),
            confirmed_sequence: sequence,
            lease: self.held.identity().clone(),
            session_directory: directory.directory_identity()?,
        })
    }

    pub fn session_directory(&self) -> &Path {
        &self.session_directory
    }

    pub(super) fn process_directory(&self) -> Result<&PrivateDirectory> {
        self.verify()?;
        Ok(&self
            .group
            .as_ref()
            .context("group owner is not bound")?
            .directory)
    }

    pub fn room_id(&self) -> &GroupRoomId {
        &self.room
    }

    pub fn workspace(&self) -> &Path {
        &self.workspace
    }

    pub fn matches_history(&self, history: &Path) -> bool {
        history.parent() == Some(self.parent_path.as_path())
            && history.file_name() == Some(self.history_name.as_os_str())
    }

    /// One cold reader for this room owner. Later Native rechecks consume only
    /// new committed rows and never act on an unresolved write or frozen prefix.
    pub fn with_confirmed_group<T>(&self, read: impl FnOnce(&GroupProjection) -> T) -> Result<T> {
        self.with_confirmed_reader(|reader| Ok(read(reader.projection())))
    }

    pub fn confirmed_receipt(&self, sequence: u64) -> Result<Option<super::GroupAppendReceipt>> {
        self.with_confirmed_reader(|reader| Ok(reader.confirmed_receipt(sequence)?))
    }

    fn with_confirmed_reader<T>(
        &self,
        read: impl FnOnce(&mut GroupProjectionReader) -> Result<T>,
    ) -> Result<T> {
        ensure!(self.group.is_some(), "group owner is not bound");
        self.verify()?;
        let mut shared = self
            .reader
            .lock()
            .map_err(|_| anyhow::anyhow!("group reader is unavailable"))?;
        if shared.is_none() {
            *shared = Some(GroupProjectionReader::open(
                &self.session_directory,
                self.room.clone(),
            )?);
        }
        let reader = shared.as_mut().context("group reader is unavailable")?;
        // A commit between poll and paging must not look like revoked admission.
        // The next observation acquires a fresh lease and sees any intervening pause.
        let _snapshot = reader.snapshot_lease()?;
        let report = reader.refresh()?;
        ensure!(
            report.write_rejection(report.log.last_sequence).is_none(),
            "group prefix is unconfirmed"
        );
        read(reader)
    }

    /// Verify the current namespace and the held handles, without rereading the
    /// room log, transcript body or the immutable ownership binding.
    pub fn verify(&self) -> Result<()> {
        if let Some(owner) = &self.workspace_owner {
            owner.verify_workspace(&self.workspace)?;
        }
        self.parent.verify_trusted_config_directory()?;
        let current = PrivateDirectory::open_existing(&self.parent_path)?;
        ensure!(
            current.directory_identity()? == self.parent_identity
                && current.portable_regular_identity_in_trusted_directory(&self.lease_name)?
                    == *self.held.identity()
                && PortableLeaseIdentity::from_regular_handle(
                    &current.open_single_link_regular_file(&self.history_name)?,
                )? == self.history_identity
                && self.history_pin.metadata()?.len() == 0
                && PortableLeaseIdentity::from_regular_handle(&self.history_pin)?
                    == self.history_identity,
            "group session lease or history changed"
        );
        if let Some(group) = &self.group {
            let current = PrivateDirectory::open_existing(&self.session_directory.join("group"))?;
            ensure!(
                current.directory_identity()? == group.directory_identity
                    && current.portable_regular_identity(OsStr::new(OWNER_BINDING))?
                        == group.binding_identity
                    && group
                        .directory
                        .portable_regular_handle_identity(&group.binding_pin)?
                        == group.binding_identity,
                "group session ownership binding changed"
            );
        }
        Ok(())
    }
}

fn read_binding(group: &PrivateDirectory) -> Result<(LeaseBinding, File)> {
    group.verify_private_directory()?;
    let mut file = group.open_single_link_regular_file(OsStr::new(OWNER_BINDING))?;
    let mut bytes = Vec::new();
    (&mut file)
        .take(MAX_BINDING_BYTES + 1)
        .read_to_end(&mut bytes)?;
    ensure!(
        bytes.len() as u64 <= MAX_BINDING_BYTES,
        "group ownership binding is oversized"
    );
    Ok((serde_json::from_slice(&bytes)?, file))
}
