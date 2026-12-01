//! Durable identity and outcome for a host-validated group creation request.

use super::coordinator::GroupRoomHost;
use anyhow::{Context, Result, ensure};
use kcoder_config::{PortableLeaseIdentity, PrivateDirectory};
use kcoder_state::{
    AppState, SessionMode, artifact_id_path_component,
    group_chat::{
        GroupBallotCoordinator, GroupEventLogReader, GroupProjection, GroupSessionLease,
        MAX_GROUP_EVENT_BYTES,
    },
    session_dir_path,
};
use kcoder_types::group_chat::{
    GroupEvent, GroupPhase, GroupRoomConfiguration, GroupRoomId, GroupRoomState,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    ffi::OsStr,
    io::{ErrorKind, Read},
    path::{Path, PathBuf},
};

const JOURNAL_DIR: &str = ".group-creations";
const MAX_RECORD_BYTES: u64 = 256 * 1024;
mod listing;
pub use listing::GroupCreationListEntry;

pub struct GroupCreationJournal {
    history: PathBuf,
    history_identity: String,
    workspace: PathBuf,
    workspace_identity: String,
    records: PrivateDirectory,
    records_identity: String,
}

pub struct GroupCreation {
    /// The original snapshot at sequence one, including on a successful replay.
    pub room: GroupRoomState,
    pub new_owner: Option<NewGroupOwner>,
}

pub struct NewGroupOwner {
    pub state: AppState,
    pub host: GroupRoomHost,
}

#[derive(Debug, thiserror::Error)]
pub enum GroupCreationError {
    #[error("GROUP_CHAT_INVALID_REQUEST_ID")]
    InvalidRequest,
    #[error("GROUP_CHAT_CREATION_REQUEST_CONFLICT")]
    Conflict,
    #[error("GROUP_CHAT_CREATION_BUSY")]
    Busy,
    #[error("GROUP_CHAT_CREATION_UNCONFIRMED")]
    Unconfirmed { room_id: GroupRoomId },
    #[error("GROUP_CHAT_CREATION_SOURCE_UNAVAILABLE")]
    SourceUnavailable { room_id: GroupRoomId },
    #[error(transparent)]
    Storage(#[from] anyhow::Error),
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Record {
    version: u8,
    workspace_identity: String,
    request_id_sha256: String,
    request_sha256: String,
    room_id: GroupRoomId,
    configuration_sha256: String,
    ready: Option<Ready>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Ready {
    storage: RoomStorageIdentity,
    room: GroupRoomState,
}

#[derive(PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RoomStorageIdentity {
    history: PortableLeaseIdentity,
    lease: PortableLeaseIdentity,
    group: String,
    ballots: String,
}

impl GroupCreationJournal {
    /// The caller must supply the authenticated account's project history root
    /// and the corresponding workspace. It owns provider and tool admission.
    pub fn open(history: &Path, workspace: &Path) -> Result<Self> {
        Self::open_with(history, workspace, true)?.context("group creation journal missing")
    }

    pub fn open_existing(history: &Path, workspace: &Path) -> Result<Option<Self>> {
        Self::open_with(history, workspace, false)
    }

    fn open_with(history: &Path, workspace: &Path, create: bool) -> Result<Option<Self>> {
        ensure!(
            history.is_absolute() && workspace.is_absolute(),
            "invalid group creation root"
        );
        let history = dunce::canonicalize(history)?;
        let workspace = dunce::canonicalize(workspace)?;
        let history_dir = PrivateDirectory::open_existing(&history)?;
        history_dir.verify_trusted_config_directory()?;
        let workspace_dir = PrivateDirectory::open_existing(&workspace)?;
        let name = OsStr::new(JOURNAL_DIR);
        let records = if !create {
            match history_dir.open_entry_handle(name) {
                Ok(entry) => entry.open_child_directory()?,
                Err(error) if missing(&error) => return Ok(None),
                Err(error) => return Err(error),
            }
        } else {
            match history_dir.create_private_child(name) {
                Ok(directory) => directory,
                Err(error)
                    if error.chain().any(|cause| {
                        cause
                            .downcast_ref::<std::io::Error>()
                            .is_some_and(|error| error.kind() == ErrorKind::AlreadyExists)
                    }) =>
                {
                    PrivateDirectory::open_existing(&history.join(JOURNAL_DIR))?
                }
                Err(error) => return Err(error),
            }
        };
        records.verify_private_directory()?;
        let journal = Self {
            history,
            history_identity: history_dir.directory_identity()?,
            workspace,
            workspace_identity: workspace_dir.directory_identity()?,
            records_identity: records.directory_identity()?,
            records,
        };
        journal.verify_roots()?;
        Ok(Some(journal))
    }

    /// Reserve a stable room identity before writing the session sidecar or log.
    /// Replays never run the configuration callback or assign another room ID.
    pub fn create(
        &self,
        request_id: &str,
        draft_sha256: &str,
        at_ms: u64,
        configure: impl FnOnce(GroupRoomId) -> Result<GroupRoomConfiguration>,
    ) -> Result<GroupCreation, GroupCreationError> {
        ensure_valid_request(request_id, draft_sha256)
            .map_err(|_| GroupCreationError::InvalidRequest)?;
        self.verify_roots()?;
        let Some(_lock) = self.records.exclusive_lock_within(
            OsStr::new("creation.lock"),
            std::time::Duration::from_secs(2),
        )?
        else {
            return Err(GroupCreationError::Busy);
        };
        let request_id_sha256 = format!("{:x}", Sha256::digest(request_id.as_bytes()));
        let name = format!("{request_id_sha256}.json");
        let leaf = OsStr::new(&name);
        if let Some(mut record) = self.read(leaf, &request_id_sha256)? {
            if record.request_sha256 != draft_sha256 {
                return Err(GroupCreationError::Conflict);
            }
            let path = self.history_path(&record.room_id);
            let room = if let Some(ready) = record.ready {
                self.verify_ready(&path, &record.room_id, &ready)
                    .map_err(|_| GroupCreationError::SourceUnavailable {
                        room_id: record.room_id.clone(),
                    })?;
                ready.room
            } else {
                let recovered = self.recover(&path, &record).and_then(|(ready, _lease)| {
                    let room = ready.room.clone();
                    record.ready = Some(ready);
                    self.write(leaf, &record, true)?;
                    Ok(room)
                });
                recovered.map_err(|_| GroupCreationError::Unconfirmed {
                    room_id: record.room_id,
                })?
            };
            return Ok(GroupCreation {
                room,
                new_owner: None,
            });
        }

        let state = AppState::new(&self.workspace);
        let room_id = GroupRoomId::new(state.session_id());
        let path = self.history_path(&room_id);
        ensure_history_absent(&path)?;
        ensure_history_absent(&session_dir_path(&self.history, room_id.as_str()))?;
        let configuration = configure(room_id.clone())?;
        ensure_configuration(&room_id, &configuration)?;
        let mut record = Record {
            version: 1,
            workspace_identity: self.workspace_identity.clone(),
            request_id_sha256,
            request_sha256: draft_sha256.to_owned(),
            configuration_sha256: digest(&configuration)?,
            room_id: room_id.clone(),
            ready: None,
        };
        let result = (|| -> Result<GroupCreation> {
            self.write(leaf, &record, false)?;
            state.with_deferred_history_path(&path);
            state.enter_session_mode_before_first_message(SessionMode::GroupChat)?;
            state.materialize_history()?;
            let host = GroupRoomHost::create(&path, configuration, at_ms)?;
            let room = host
                .projection()?
                .room()
                .context("group has no initial projection")?
                .clone();
            record.ready = Some(self.ready(&path, room.clone())?);
            self.write(leaf, &record, true)?;
            Ok(GroupCreation {
                room,
                new_owner: Some(NewGroupOwner { state, host }),
            })
        })();
        result.map_err(|_| GroupCreationError::Unconfirmed { room_id })
    }

    fn history_path(&self, room: &GroupRoomId) -> PathBuf {
        self.history.join(format!(
            "{}.jsonl",
            artifact_id_path_component(room.as_str())
        ))
    }

    fn group_path(&self, room: &GroupRoomId) -> PathBuf {
        session_dir_path(&self.history, room.as_str()).join("group")
    }

    fn verify_roots(&self) -> Result<()> {
        let history = PrivateDirectory::open_existing(&self.history)?;
        history.verify_trusted_config_directory()?;
        let records = PrivateDirectory::open_existing(&self.history.join(JOURNAL_DIR))?;
        records.verify_private_directory()?;
        ensure!(
            history.directory_identity()? == self.history_identity
                && records.directory_identity()? == self.records_identity
                && PrivateDirectory::open_existing(&self.workspace)?.directory_identity()?
                    == self.workspace_identity,
            "group creation root changed"
        );
        Ok(())
    }

    fn read(&self, leaf: &OsStr, request_id_sha256: &str) -> Result<Option<Record>> {
        let file = match self.records.open_single_link_regular_file(leaf) {
            Ok(file) => file,
            Err(error) if missing(&error) => return Ok(None),
            Err(error) => return Err(error),
        };
        let mut bytes = Vec::new();
        file.take(MAX_RECORD_BYTES + 1).read_to_end(&mut bytes)?;
        ensure!(
            bytes.len() as u64 <= MAX_RECORD_BYTES,
            "group creation receipt is oversized"
        );
        let record: Record = serde_json::from_slice(&bytes)?;
        ensure!(
            record.version == 1
                && record.workspace_identity == self.workspace_identity
                && record.room_id.is_valid()
                && record.request_id_sha256 == request_id_sha256
                && is_digest(&record.request_sha256)
                && is_digest(&record.configuration_sha256),
            "invalid group creation record"
        );
        Ok(Some(record))
    }

    fn write(&self, leaf: &OsStr, record: &Record, replace: bool) -> Result<()> {
        let bytes = serde_json::to_vec(record)?;
        ensure!(
            bytes.len() as u64 <= MAX_RECORD_BYTES,
            "group creation receipt is oversized"
        );
        self.records
            .atomic_publish_from_reader(leaf, &mut bytes.as_slice(), replace, || {
                self.verify_roots()
            })?;
        Ok(())
    }

    fn ready(&self, path: &Path, room: GroupRoomState) -> Result<Ready> {
        self.verify_roots()?;
        let storage = self.storage_identity(path, &room.room_id)?;
        Ok(Ready { storage, room })
    }

    fn storage_identity(&self, path: &Path, room: &GroupRoomId) -> Result<RoomStorageIdentity> {
        let history = PrivateDirectory::open_existing(&self.history)?;
        let name = path.file_name().context("history name missing")?;
        let file = history.open_single_link_regular_file(name)?;
        ensure!(file.metadata()?.len() == 0, "group transcript is not empty");
        let group_path = self.group_path(room);
        let group = PrivateDirectory::open_existing(&group_path)?;
        let ballots = PrivateDirectory::open_existing(&group_path.join("ballots"))?;
        group.verify_private_directory()?;
        ballots.verify_private_directory()?;
        Ok(RoomStorageIdentity {
            history: PortableLeaseIdentity::from_regular_handle(&file)?,
            lease: history.portable_regular_identity_in_trusted_directory(
                Path::new(name).with_extension("lease").as_os_str(),
            )?,
            group: group.directory_identity()?,
            ballots: ballots.directory_identity()?,
        })
    }

    fn verify_ready(&self, path: &Path, room: &GroupRoomId, ready: &Ready) -> Result<()> {
        ensure!(
            &ready.room.room_id == room
                && ready.room.last_sequence == 1
                && ready.room.phase == GroupPhase::Configuring,
            "invalid initial room snapshot"
        );
        ensure!(
            self.storage_identity(path, room)? == ready.storage,
            "original room storage changed"
        );
        self.verify_roots()
    }

    /// A crash after room publication may lose the final creation receipt.
    /// Rebuild it only from the original owner binding and clean, exact first event.
    fn recover(&self, path: &Path, record: &Record) -> Result<(Ready, GroupSessionLease)> {
        let lease = GroupSessionLease::acquire_existing(path, record.room_id.clone())?;
        ensure!(
            lease.workspace() == self.workspace,
            "group workspace changed"
        );
        let group = PrivateDirectory::open_existing(&self.group_path(&record.room_id))?;
        let events = group.open_single_link_regular_file(OsStr::new("events.jsonl"))?;
        ensure!(
            events.metadata()?.len() <= MAX_GROUP_EVENT_BYTES as u64 + 1,
            "pending group creation has more than one event of bytes"
        );
        let mut reader = GroupEventLogReader::open(lease.session_directory())?;
        let page = reader.read_after(0, 1)?;
        ensure!(
            page.status.last_sequence == 1
                && page.status.pending.is_none()
                && page.status.incomplete_tail.is_none()
                && page.status.unconfirmed_suffix.is_none(),
            "group creation is incomplete or has advanced"
        );
        let row = page
            .rows
            .first()
            .context("initial group event missing")?
            .envelope();
        let Some(GroupEvent::RoomCreated(configuration)) = row.known_event() else {
            anyhow::bail!("initial group event differs")
        };
        ensure!(
            digest(configuration)? == record.configuration_sha256,
            "initial group configuration changed"
        );
        let mut projection = GroupProjection::new(record.room_id.clone());
        let _ = projection.apply(row)?;
        lease.verify()?;
        // At sequence one there cannot be an admitted ballot. If the original
        // private directory was never published, complete that same room.
        let session = lease.session_directory();
        let _ballots = match std::fs::symlink_metadata(session.join("group/ballots")) {
            Err(error) if error.kind() == ErrorKind::NotFound => {
                GroupBallotCoordinator::create(session, record.room_id.clone())?
            }
            Err(error) => return Err(error.into()),
            Ok(_) => GroupBallotCoordinator::open_existing(session, record.room_id.clone())?,
        };
        lease.verify()?;
        let ready = self.ready(
            path,
            projection.room().context("initial room missing")?.clone(),
        )?;
        Ok((ready, lease))
    }
}

fn ensure_valid_request(request_id: &str, sha256: &str) -> Result<()> {
    ensure!(
        !request_id.is_empty()
            && request_id.len() <= 256
            && request_id
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b"._-".contains(&byte))
            && is_digest(sha256),
        "invalid group creation request identity"
    );
    Ok(())
}

fn ensure_history_absent(path: &Path) -> Result<()> {
    match std::fs::symlink_metadata(path) {
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.into()),
        Ok(_) => anyhow::bail!("new group history identity is already present"),
    }
}

fn ensure_configuration(room: &GroupRoomId, configuration: &GroupRoomConfiguration) -> Result<()> {
    ensure!(
        &configuration.room_id == room,
        "configuration does not match reserved room"
    );
    configuration.validate_shape().map_err(anyhow::Error::msg)?;
    Ok(())
}

fn missing(error: &anyhow::Error) -> bool {
    error
        .downcast_ref::<std::io::Error>()
        .is_some_and(|error| error.kind() == ErrorKind::NotFound)
}

fn is_digest(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn digest(configuration: &GroupRoomConfiguration) -> Result<String> {
    Ok(format!(
        "{:x}",
        Sha256::digest(serde_json::to_vec(configuration)?)
    ))
}

#[cfg(test)]
mod tests;
