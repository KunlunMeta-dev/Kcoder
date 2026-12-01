//! Binds a handle to the actual session, group, log and lock objects.
//!
//! Creation stages a complete private directory and publishes it with one no-replace
//! rename, so a crash leaves either nothing named `group` or a whole store. Nothing else
//! here can create an entry, change a mode or follow a link.
use super::control::{self, CommitPrefix, ControlBinding};
use super::fault::{self, FaultPoint};
use super::model::{GroupLogError, storage};
use kcoder_config::{
    PortableLeaseIdentity, PrivateDirectory, PrivateLeaseMode, VerifiedPrivateLease,
};
use std::ffi::OsStr;
use std::fs::File;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

pub(super) const GROUP_DIRECTORY: &str = "group";
pub(super) const LOG_FILE: &str = "events.jsonl";
pub(super) const LOCK_FILE: &str = "events.lock";
pub(super) const RECOVERY_DIRECTORY: &str = "recovery";

/// A writer holds the lock only across one short operation, including its syncs.
const WRITE_LOCK_WAIT: Duration = Duration::from_secs(5);
/// A reader reports `Busy` rather than wait out a slow or stalled writer.
const READ_LOCK_WAIT: Duration = Duration::from_secs(1);
const LOCK_POLL: Duration = Duration::from_millis(2);

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum LogAccess {
    ReadOnly,
    ReadWrite,
}

/// Held directory handles pin their inodes, so an identity cannot be reused while bound.
pub(super) struct StoreBinding {
    session_path: PathBuf,
    _session: PrivateDirectory,
    session_identity: String,
    group: PrivateDirectory,
    group_identity: String,
    recovery: PrivateDirectory,
    recovery_identity: String,
    log_identity: PortableLeaseIdentity,
    /// Without this handle a deleted lock's inode could be reused by a replacement, which
    /// would then pass as the same identity while other processes lock a different file.
    lock_pin: File,
    lock_identity: PortableLeaseIdentity,
}

pub(super) fn is_missing(error: &anyhow::Error) -> bool {
    error.chain().any(|cause| {
        cause
            .downcast_ref::<std::io::Error>()
            .is_some_and(|error| error.kind() == ErrorKind::NotFound)
    })
}

pub(super) fn is_occupied(error: &anyhow::Error) -> bool {
    error.chain().any(|cause| {
        cause
            .downcast_ref::<std::io::Error>()
            .is_some_and(|error| error.kind() == ErrorKind::AlreadyExists)
    })
}

fn stale(reason: &'static str) -> GroupLogError {
    GroupLogError::Stale { reason }
}

/// The session directory belongs to the host and is normally mode 0755, so it gets the
/// user-owned parent check. The private check applies from `group/` downward.
fn open_session(path: &Path) -> Result<PrivateDirectory, GroupLogError> {
    let session = PrivateDirectory::open_existing(path).map_err(|error| {
        if is_missing(&error) {
            GroupLogError::StoreMissing
        } else {
            storage("open session directory")(error)
        }
    })?;
    session
        .verify_trusted_config_directory()
        .map_err(storage("verify session directory"))?;
    Ok(session)
}

fn open_private_child(
    parent: &PrivateDirectory,
    name: &str,
    operation: &'static str,
) -> Result<PrivateDirectory, GroupLogError> {
    let child = parent
        .open_child(OsStr::new(name), false)
        .map_err(|error| {
            if is_missing(&error) {
                GroupLogError::StoreMissing
            } else {
                storage(operation)(error)
            }
        })?;
    child
        .verify_private_directory()
        .map_err(storage(operation))?;
    Ok(child)
}

fn create_staged_store(staging: &PrivateDirectory) -> anyhow::Result<()> {
    staging.create_private_child(OsStr::new(RECOVERY_DIRECTORY))?;
    staging
        .open_read_write_file(OsStr::new(LOCK_FILE), true)?
        .sync_all()?;
    let log = staging.open_read_write_file(OsStr::new(LOG_FILE), true)?;
    log.sync_all()?;
    // A new store starts from an explicit zero prefix, never from the absence of one.
    let binding = ControlBinding {
        store_id: uuid::Uuid::new_v4().to_string(),
        log_identity: staging.portable_regular_handle_identity(&log)?,
    };
    control::write_checkpoint(staging, &binding, &CommitPrefix::genesis())?;
    staging.sync()
}

impl StoreBinding {
    /// Publishes a new empty store. An error after the rename does not prove that no
    /// store exists.
    ///
    /// A failed or interrupted attempt, including losing the race for `group`, leaves its
    /// `.group-create-*` directory in place. Nothing adopts it, and it is deliberately not
    /// removed here: `PrivateDirectory` offers no handle-relative removal of a child
    /// directory, and removing by path could hit whatever now occupies that name. Reclaiming
    /// it belongs to explicitly owned session lifecycle work.
    pub(super) fn create(session_path: &Path) -> Result<(Self, File), GroupLogError> {
        let session = open_session(session_path)?;
        match session.open_entry_handle(OsStr::new(GROUP_DIRECTORY)) {
            Err(error) if is_missing(&error) => {}
            Ok(_) => return Err(GroupLogError::StoreExists),
            Err(error) => return Err(storage("inspect group entry")(error)),
        }
        let staging_name = format!(".group-create-{}", uuid::Uuid::new_v4());
        let staging = session
            .create_private_child(OsStr::new(&staging_name))
            .map_err(storage("create staging directory"))?;
        create_staged_store(&staging).map_err(storage("prepare staged store"))?;
        let staged_identity = staging
            .directory_identity()
            .map_err(storage("identify staged store"))?;
        // Windows refuses to rename a directory while a handle to it or inside it is held.
        drop(staging);
        fault::hit(FaultPoint::BeforeStorePublish);
        let published =
            session.rename_no_replace(OsStr::new(&staging_name), OsStr::new(GROUP_DIRECTORY));
        if let Err(error) = published {
            if is_occupied(&error) {
                return Err(GroupLogError::StoreExists);
            }
            return Err(storage("publish store")(error));
        }
        let opened = Self::open(session_path, LogAccess::ReadWrite)?;
        if opened.0.group_identity != staged_identity {
            return Err(stale("published group directory was replaced"));
        }
        Ok(opened)
    }

    /// Opens an existing store. This creates nothing and changes no permission.
    pub(super) fn open(
        session_path: &Path,
        access: LogAccess,
    ) -> Result<(Self, File), GroupLogError> {
        let session = open_session(session_path)?;
        let group = open_private_child(&session, GROUP_DIRECTORY, "open group directory")?;
        let recovery = open_private_child(&group, RECOVERY_DIRECTORY, "open recovery directory")?;
        let name = OsStr::new(LOG_FILE);
        let log = match access {
            LogAccess::ReadOnly => group.open_single_link_regular_file(name),
            LogAccess::ReadWrite => group.open_read_write_file(name, false),
        }
        .map_err(|error| {
            if is_missing(&error) {
                GroupLogError::StoreMissing
            } else {
                storage("open event log")(error)
            }
        })?;
        let log_identity = group
            .portable_regular_handle_identity(&log)
            .map_err(storage("identify event log"))?;
        let lock_pin = group
            .open_single_link_regular_file(OsStr::new(LOCK_FILE))
            .map_err(|error| {
                if is_missing(&error) {
                    GroupLogError::StoreMissing
                } else {
                    storage("open lock file")(error)
                }
            })?;
        let lock_identity = group
            .portable_regular_handle_identity(&lock_pin)
            .map_err(storage("identify lock file"))?;
        let identify = storage("identify store directories");
        let binding = Self {
            session_path: session_path.to_owned(),
            session_identity: session.directory_identity().map_err(identify)?,
            _session: session,
            group_identity: group
                .directory_identity()
                .map_err(storage("identify store directories"))?,
            group,
            recovery_identity: recovery
                .directory_identity()
                .map_err(storage("identify store directories"))?,
            recovery,
            log_identity,
            lock_pin,
            lock_identity,
        };
        Ok((binding, log))
    }

    pub(super) fn group(&self) -> &PrivateDirectory {
        &self.group
    }

    pub(super) fn session_directory(&self) -> &Path {
        &self.session_path
    }

    pub(super) fn log_identity(&self) -> &PortableLeaseIdentity {
        &self.log_identity
    }

    pub(super) fn recovery(&self) -> &PrivateDirectory {
        &self.recovery
    }

    /// Walks the real namespace again and compares it with the bound objects. The cost
    /// depends on path depth only, never on the log. Any failure counts as stale: a
    /// mutation must not proceed on an object that cannot be proven current.
    pub(super) fn verify(&self, log: &File) -> Result<(), GroupLogError> {
        let session = PrivateDirectory::open_existing(&self.session_path)
            .map_err(|_| stale("session directory no longer resolves"))?;
        session
            .verify_trusted_config_directory()
            .map_err(|_| stale("session directory is no longer safe"))?;
        let identity = session
            .directory_identity()
            .map_err(|_| stale("session directory identity is unavailable"))?;
        if identity != self.session_identity {
            return Err(stale("session directory was replaced"));
        }
        let group = current_child(&session, GROUP_DIRECTORY, &self.group_identity)?;
        current_child(&group, RECOVERY_DIRECTORY, &self.recovery_identity)?;
        let named = group
            .open_single_link_regular_file(OsStr::new(LOG_FILE))
            .map_err(|_| stale("event log no longer resolves"))?;
        for file in [&named, log] {
            let identity = group
                .portable_regular_handle_identity(file)
                .map_err(|_| stale("event log is no longer a safe single-link file"))?;
            if identity != self.log_identity {
                return Err(stale("event log was replaced"));
            }
        }
        let named = group
            .open_single_link_regular_file(OsStr::new(LOCK_FILE))
            .map_err(|_| stale("lock file no longer resolves"))?;
        for file in [&named, &self.lock_pin] {
            let identity = group
                .portable_regular_handle_identity(file)
                .map_err(|_| stale("lock file is no longer a safe single-link file"))?;
            if identity != self.lock_identity {
                return Err(stale("lock file was replaced"));
            }
        }
        Ok(())
    }

    /// Takes the cross-process lock on the existing, verified lock file; this can never
    /// create it. Writers hold it exclusively and readers shared, so a reader cannot see a
    /// checkpoint, an intent and a log length from different moments of an append. The
    /// lease releases it on drop.
    pub(super) fn lock(
        &self,
        mode: PrivateLeaseMode,
    ) -> Result<VerifiedPrivateLease, GroupLogError> {
        let wait = match mode {
            PrivateLeaseMode::Shared => READ_LOCK_WAIT,
            PrivateLeaseMode::Exclusive => WRITE_LOCK_WAIT,
        };
        let deadline = Instant::now() + wait;
        loop {
            let attempt = self.group.try_existing_portable_lock(
                OsStr::new(LOCK_FILE),
                &self.lock_identity,
                mode,
            );
            match attempt {
                Ok(Some(lease)) => return Ok(lease),
                Ok(None) if Instant::now() >= deadline => return Err(GroupLogError::Busy),
                Ok(None) => std::thread::sleep(LOCK_POLL),
                Err(_) => return Err(stale("lock file no longer matches the store")),
            }
        }
    }
}

fn current_child(
    parent: &PrivateDirectory,
    name: &str,
    expected: &str,
) -> Result<PrivateDirectory, GroupLogError> {
    let child = parent
        .open_child(OsStr::new(name), false)
        .map_err(|_| stale("store directory no longer resolves"))?;
    child
        .verify_private_directory()
        .map_err(|_| stale("store directory is no longer private"))?;
    let identity = child
        .directory_identity()
        .map_err(|_| stale("store directory identity is unavailable"))?;
    if identity != expected {
        return Err(stale("store directory was replaced"));
    }
    Ok(child)
}
