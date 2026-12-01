//! Binds a handle to the actual session, group, private store, manifest and lock objects.
//!
//! Creation stages a complete private directory and publishes it with one no-replace rename,
//! so a crash leaves either nothing named `ballots` or a whole store. Opening creates nothing,
//! repairs nothing, changes no mode and follows no link.
use super::super::binding::{LogAccess, StoreBinding, is_missing};
use super::super::control::{self, ControlBinding};
use super::envelope::{RecordBinding, read_bounded};
use super::fault::{self, BallotFaultPoint};
use super::model::{GroupBallotError, GroupBallotIoCounters, storage};
use kcoder_config::{
    PortableLeaseIdentity, PrivateDirectory, PrivateLeaseMode, VerifiedPrivateLease,
};
use kcoder_types::group_chat::GroupRoomId;
use serde::{Deserialize, Serialize};
use std::cell::Cell;
use std::ffi::OsStr;
use std::fs::File;
use std::io::ErrorKind;
use std::path::Path;
use std::time::{Duration, Instant};

const BALLOTS_DIRECTORY: &str = "ballots";
const LEGACY_BALLOTS_FILE: &str = "ballots.jsonl";
const MANIFEST_FILE: &str = "store.json";
const LOCK_FILE: &str = "store.lock";
const RECORDS_DIRECTORY: &str = "records";

const MANIFEST_VERSION: u32 = 1;
/// A manifest is a few identifiers, far smaller than this.
const MAX_MANIFEST_BYTES: usize = 4096;

/// A writer holds the lock across one batch, including its syncs.
const WRITE_LOCK_WAIT: Duration = Duration::from_secs(5);
/// A reader reports `Busy` rather than wait out a slow or stalled writer.
const READ_LOCK_WAIT: Duration = Duration::from_secs(1);
const LOCK_POLL: Duration = Duration::from_millis(2);

/// The public log this store belongs to. The identities are read from the log's own binding
/// and checkpoint, and no caller supplies them.
pub(super) struct SourceBinding {
    session_identity: String,
    binding: StoreBinding,
    log: File,
    control: ControlBinding,
}

impl SourceBinding {
    pub(super) fn open(session_path: &Path) -> Result<Self, GroupBallotError> {
        let (binding, log) = StoreBinding::open(session_path, LogAccess::ReadOnly)?;
        let lease = binding.lock(PrivateLeaseMode::Shared)?;
        let (control, _) = control::read_checkpoint(binding.group(), None)?;
        drop(lease);
        if control.log_identity != *binding.log_identity() {
            return Err(GroupBallotError::ForeignStore(
                "the public checkpoint names another log file",
            ));
        }
        let session_identity = session_identity(session_path)?;
        binding.verify(&log)?;
        Ok(Self {
            session_identity,
            binding,
            log,
            control,
        })
    }

    pub(super) fn verify(&self) -> Result<(), GroupBallotError> {
        self.binding.verify(&self.log)?;
        Ok(())
    }

    /// Whether `held`, the binding of another open handle, is the log this one holds.
    ///
    /// Live checks cannot answer this. Each compares one handle with the namespace at its own
    /// moment, so a namespace going from A to B and back lets a handle on A and a handle on B
    /// both pass. These two values were captured at opening and each handle's open file pins
    /// its identity, so comparing them needs no I/O and no timing. This only pairs two handles:
    /// the live checks still decide whether that log is current, and nothing here authorizes.
    pub(super) fn ensure_same_log(&self, held: &ControlBinding) -> Result<(), GroupBallotError> {
        if *held != self.control {
            return Err(GroupBallotError::SourceMismatch);
        }
        Ok(())
    }

    /// The public log's shared lease. It stops appends while held, so hold it only across
    /// short local work, and never across a Provider call or a public append.
    pub(super) fn lock_shared(&self) -> Result<VerifiedPrivateLease, GroupBallotError> {
        Ok(self.binding.lock(PrivateLeaseMode::Shared)?)
    }

    fn group(&self) -> &PrivateDirectory {
        self.binding.group()
    }
}

fn session_identity(session_path: &Path) -> Result<String, GroupBallotError> {
    PrivateDirectory::open_existing(session_path)
        .and_then(|session| session.directory_identity())
        .map_err(storage("identify session directory"))
}

/// Binds the store to the objects it was created with, so a store carried to another session,
/// or left behind by a replaced log, fails closed. Like the public log's control records,
/// these identities do not survive a copy or a restore.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Manifest {
    version: u32,
    store_id: String,
    room_id: GroupRoomId,
    source_store_id: String,
    source_log_identity: PortableLeaseIdentity,
    session_identity: String,
    group_identity: String,
    ballots_identity: String,
    records_identity: String,
    lock_identity: PortableLeaseIdentity,
}

#[derive(Deserialize)]
struct ManifestVersion {
    version: u32,
}

fn invalid(problem: &'static str) -> GroupBallotError {
    GroupBallotError::InvalidStore(problem)
}

fn foreign(problem: &'static str) -> GroupBallotError {
    GroupBallotError::ForeignStore(problem)
}

fn stale(reason: &'static str) -> GroupBallotError {
    GroupBallotError::Stale { reason }
}

fn is_occupied(error: &anyhow::Error) -> bool {
    error.chain().any(|cause| {
        cause
            .downcast_ref::<std::io::Error>()
            .is_some_and(|error| error.kind() == ErrorKind::AlreadyExists)
    })
}

/// The earlier planned layout is not ours to read, rewrite or ignore. Any entry of that name
/// blocks the store, whatever it is, and stays exactly as it was found.
fn reject_legacy(group: &PrivateDirectory) -> Result<(), GroupBallotError> {
    match group.open_entry_handle(OsStr::new(LEGACY_BALLOTS_FILE)) {
        Err(error) if is_missing(&error) => Ok(()),
        Ok(_) | Err(_) => Err(GroupBallotError::LegacyStorePresent),
    }
}

fn open_store_directory(
    parent: &PrivateDirectory,
    name: &str,
    missing: GroupBallotError,
) -> Result<(PrivateDirectory, String), GroupBallotError> {
    let child = parent
        .open_child(OsStr::new(name), false)
        .map_err(|error| {
            if is_missing(&error) {
                missing
            } else {
                invalid("a store directory is not an ordinary directory")
            }
        })?;
    child
        .verify_private_directory()
        .map_err(|_| invalid("a store directory is not private"))?;
    let identity = child
        .directory_identity()
        .map_err(storage("identify store directory"))?;
    Ok((child, identity))
}

fn current_child(
    parent: &PrivateDirectory,
    name: &str,
    expected: &str,
) -> Result<PrivateDirectory, GroupBallotError> {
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

/// Opens a required leaf and observes its identity, which also applies the private owner,
/// mode and single-link checks.
fn open_private_leaf(
    directory: &PrivateDirectory,
    name: &str,
) -> Result<(File, PortableLeaseIdentity), GroupBallotError> {
    let file = directory
        .open_single_link_regular_file(OsStr::new(name))
        .map_err(|error| {
            if is_missing(&error) {
                invalid("a required store file is missing")
            } else {
                invalid("a required store file is not a safe single-link file")
            }
        })?;
    let identity = directory
        .portable_regular_handle_identity(&file)
        .map_err(|_| invalid("a required store file is not private"))?;
    Ok((file, identity))
}

fn stage_store(
    staging: &PrivateDirectory,
    source: &SourceBinding,
    room: &GroupRoomId,
) -> anyhow::Result<()> {
    let records = staging.create_private_child(OsStr::new(RECORDS_DIRECTORY))?;
    let lock = staging.open_read_write_file(OsStr::new(LOCK_FILE), true)?;
    lock.sync_all()?;
    let manifest = Manifest {
        version: MANIFEST_VERSION,
        store_id: uuid::Uuid::new_v4().to_string(),
        room_id: room.clone(),
        source_store_id: source.control.store_id.clone(),
        source_log_identity: source.control.log_identity.clone(),
        session_identity: source.session_identity.clone(),
        group_identity: source.group().directory_identity()?,
        // A rename keeps a directory's identity, so these hold after publication.
        ballots_identity: staging.directory_identity()?,
        records_identity: records.directory_identity()?,
        lock_identity: staging.portable_regular_handle_identity(&lock)?,
    };
    let bytes = serde_json::to_vec(&manifest)?;
    anyhow::ensure!(
        bytes.len() <= MAX_MANIFEST_BYTES,
        "manifest exceeds its size limit"
    );
    staging.atomic_publish_from_reader(
        OsStr::new(MANIFEST_FILE),
        &mut bytes.as_slice(),
        false,
        || Ok(()),
    )?;
    staging.sync()
}

/// Held handles pin their inodes, so an identity cannot be reused while bound.
pub(super) struct PrivateStore {
    source: SourceBinding,
    ballots: PrivateDirectory,
    ballots_identity: String,
    pub(super) records: PrivateDirectory,
    records_identity: String,
    manifest_pin: File,
    manifest_identity: PortableLeaseIdentity,
    manifest_bytes: Vec<u8>,
    /// Without this handle a deleted lock's inode could be reused by a replacement, which
    /// would then pass as the same identity while other processes lock a different file.
    lock_pin: File,
    lock_identity: PortableLeaseIdentity,
    pub(super) binding: RecordBinding,
    counters: Cell<GroupBallotIoCounters>,
    /// Set once the namespace stops matching; the handle never recovers.
    stale: Cell<Option<&'static str>>,
}

impl PrivateStore {
    /// Publishes a new empty store. An error after the rename does not prove that no store
    /// exists. A failed or interrupted attempt, including losing the race for `ballots`, leaves
    /// its `.ballots-create-*` directory in place: nothing adopts it, and it is deliberately
    /// not removed, because a removal by path could hit whatever now occupies that name.
    pub(super) fn create(
        source: SourceBinding,
        room: &GroupRoomId,
    ) -> Result<Self, GroupBallotError> {
        source.verify()?;
        let group = source.group();
        reject_legacy(group)?;
        match group.open_entry_handle(OsStr::new(BALLOTS_DIRECTORY)) {
            Err(error) if is_missing(&error) => {}
            Ok(_) => return Err(GroupBallotError::StoreExists),
            Err(error) => return Err(storage("inspect store entry")(error)),
        }
        let staging_name = format!(".ballots-create-{}", uuid::Uuid::new_v4());
        let staging = group
            .create_private_child(OsStr::new(&staging_name))
            .map_err(storage("create staging directory"))?;
        stage_store(&staging, &source, room).map_err(storage("prepare staged store"))?;
        // Windows refuses to rename a directory while a handle to it or inside it is held.
        drop(staging);
        fault::hit(BallotFaultPoint::BeforeStorePublish);
        let published =
            group.rename_no_replace(OsStr::new(&staging_name), OsStr::new(BALLOTS_DIRECTORY));
        if let Err(error) = published {
            if is_occupied(&error) {
                return Err(GroupBallotError::StoreExists);
            }
            return Err(storage("publish store")(error));
        }
        Self::open(source, room)
    }

    /// Opens a store that already exists and is bound to exactly this source and room. A
    /// missing store stays missing.
    pub(super) fn open(
        source: SourceBinding,
        room: &GroupRoomId,
    ) -> Result<Self, GroupBallotError> {
        source.verify()?;
        let group = source.group();
        reject_legacy(group)?;
        let (ballots, ballots_identity) =
            open_store_directory(group, BALLOTS_DIRECTORY, GroupBallotError::StoreMissing)?;
        let (records, records_identity) = open_store_directory(
            &ballots,
            RECORDS_DIRECTORY,
            invalid("the records directory is missing"),
        )?;
        let (manifest_pin, manifest_identity) = open_private_leaf(&ballots, MANIFEST_FILE)?;
        let manifest_bytes = read_bounded(&manifest_pin, MAX_MANIFEST_BYTES)
            .map_err(|error| storage("read manifest")(error.into()))?
            .ok_or(invalid("the manifest exceeds its size limit"))?;
        let manifest = decode_manifest(&manifest_bytes)?;
        let (lock_pin, lock_identity) = open_private_leaf(&ballots, LOCK_FILE)?;
        if manifest.room_id != *room {
            return Err(foreign("the manifest names another room"));
        }
        if manifest.source_store_id != source.control.store_id
            || manifest.source_log_identity != source.control.log_identity
        {
            return Err(foreign("the manifest names another public log"));
        }
        let group_identity = group
            .directory_identity()
            .map_err(storage("identify group directory"))?;
        if manifest.session_identity != source.session_identity
            || manifest.group_identity != group_identity
            || manifest.ballots_identity != ballots_identity
            || manifest.records_identity != records_identity
            || manifest.lock_identity != lock_identity
        {
            return Err(foreign("the manifest names other objects"));
        }
        let binding = RecordBinding {
            store_id: manifest.store_id,
            room_id: manifest.room_id,
            source_store_id: manifest.source_store_id,
            source_log_identity: manifest.source_log_identity,
        };
        let counters = GroupBallotIoCounters {
            manifest_reads: 1,
            ..GroupBallotIoCounters::default()
        };
        Ok(Self {
            source,
            ballots,
            ballots_identity,
            records,
            records_identity,
            manifest_pin,
            manifest_identity,
            manifest_bytes,
            lock_pin,
            lock_identity,
            binding,
            counters: Cell::new(counters),
            stale: Cell::new(None),
        })
    }

    pub(super) fn source(&self) -> &SourceBinding {
        &self.source
    }

    pub(super) fn counters(&self) -> GroupBallotIoCounters {
        self.counters.get()
    }

    pub(super) fn count(&self, change: impl FnOnce(&mut GroupBallotIoCounters)) {
        let mut counters = self.counters.get();
        change(&mut counters);
        self.counters.set(counters);
    }

    /// Walks the real namespace again and compares it with the bound objects. The cost depends
    /// on path depth only, never on the number of records or rows. Any failure counts as
    /// stale: a mutation must not proceed on an object that cannot be proven current.
    pub(super) fn verify(&self) -> Result<(), GroupBallotError> {
        if let Some(reason) = self.stale.get() {
            return Err(GroupBallotError::Stale { reason });
        }
        let verified = self.verify_namespace();
        if let Err(GroupBallotError::Stale { reason }) = &verified {
            self.stale.set(Some(reason));
        }
        verified
    }

    fn verify_namespace(&self) -> Result<(), GroupBallotError> {
        self.count(|counters| counters.identity_checks += 1);
        self.source.verify()?;
        let group = self.source.group();
        if reject_legacy(group).is_err() {
            return Err(stale("unsupported ballots.jsonl storage appeared"));
        }
        let ballots = current_child(group, BALLOTS_DIRECTORY, &self.ballots_identity)?;
        current_child(&ballots, RECORDS_DIRECTORY, &self.records_identity)?;
        let named = ballots
            .open_single_link_regular_file(OsStr::new(MANIFEST_FILE))
            .map_err(|_| stale("manifest no longer resolves"))?;
        for file in [&named, &self.manifest_pin] {
            let identity = ballots
                .portable_regular_handle_identity(file)
                .map_err(|_| stale("manifest is no longer a safe single-link file"))?;
            if identity != self.manifest_identity {
                return Err(stale("manifest was replaced"));
            }
        }
        // Small enough to compare on every check, so an in-place edit is caught at once.
        self.count(|counters| counters.manifest_reads += 1);
        let bytes = read_bounded(&named, MAX_MANIFEST_BYTES)
            .map_err(|_| stale("manifest could not be read"))?;
        if bytes.as_deref() != Some(self.manifest_bytes.as_slice()) {
            return Err(stale("manifest changed"));
        }
        let named = ballots
            .open_single_link_regular_file(OsStr::new(LOCK_FILE))
            .map_err(|_| stale("lock file no longer resolves"))?;
        for file in [&named, &self.lock_pin] {
            let identity = ballots
                .portable_regular_handle_identity(file)
                .map_err(|_| stale("lock file is no longer a safe single-link file"))?;
            if identity != self.lock_identity {
                return Err(stale("lock file was replaced"));
            }
        }
        Ok(())
    }

    /// Takes the private lock on the existing, verified lock file; this can never create it.
    /// The lease releases it on drop. See the module documentation for the lock order.
    pub(super) fn lock(
        &self,
        mode: PrivateLeaseMode,
    ) -> Result<VerifiedPrivateLease, GroupBallotError> {
        let wait = match mode {
            PrivateLeaseMode::Shared => READ_LOCK_WAIT,
            PrivateLeaseMode::Exclusive => WRITE_LOCK_WAIT,
        };
        let deadline = Instant::now() + wait;
        loop {
            let attempt = self.ballots.try_existing_portable_lock(
                OsStr::new(LOCK_FILE),
                &self.lock_identity,
                mode,
            );
            match attempt {
                Ok(Some(lease)) => return Ok(lease),
                Ok(None) if Instant::now() >= deadline => return Err(GroupBallotError::Busy),
                Ok(None) => std::thread::sleep(LOCK_POLL),
                Err(_) => return Err(stale("lock file no longer matches the store")),
            }
        }
    }
}

fn decode_manifest(bytes: &[u8]) -> Result<Manifest, GroupBallotError> {
    let probe: ManifestVersion =
        serde_json::from_slice(bytes).map_err(|_| invalid("the manifest is malformed"))?;
    if probe.version != MANIFEST_VERSION {
        return Err(invalid("the manifest version is unsupported"));
    }
    serde_json::from_slice(bytes).map_err(|_| invalid("the manifest is malformed"))
}
