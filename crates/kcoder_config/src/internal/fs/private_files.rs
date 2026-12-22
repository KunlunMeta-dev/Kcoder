use anyhow::{Context, Result};
#[cfg(unix)]
use cap_primitives::fs::open_dir_nofollow;
#[cfg(unix)]
use cap_primitives::fs::{remove_file, rename};
use std::ffi::{OsStr, OsString};
use std::fs::File;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicU64;
#[path = "../../private_files/disk.rs"]
mod disk;
#[path = "private_files/entry_removal.rs"]
mod entry_removal;
#[path = "../../private_files/native_facts.rs"]
mod native_facts;
pub use native_facts::NativeEntryFacts;
#[cfg(target_os = "linux")]
#[path = "../../private_files/namespace_watch.rs"]
mod namespace_watch;
#[cfg(target_os = "linux")]
pub use namespace_watch::DirectoryNamespaceWatch;
#[path = "../../private_files/native_sqlite_path.rs"]
mod native_sqlite_path;
#[cfg(windows)]
#[path = "../../private_files/owned_empty_child.rs"]
mod owned_empty_child;
#[cfg(windows)]
pub use native_sqlite_path::NativeSqliteDirectoryPin;
#[path = "../../private_files/portable_lease.rs"]
mod portable_lease;
#[cfg(windows)]
#[path = "../../private_files/readonly_handles.rs"]
mod readonly_handles;
pub use disk::AvailableStorage;
#[cfg(windows)]
pub use readonly_handles::{ReadOnlyDirectoryPin, ReadOnlyDirectoryStamp, ReadOnlyFilePin};
#[path = "../../private_files/portable_retention.rs"]
mod portable_retention;
#[path = "../../private_files/prepared.rs"]
mod prepared;
pub use portable_lease::{PortableLeaseIdentity, VerifiedPrivateLease};
pub use portable_retention::VerifiedPortableEntry;
#[path = "../../private_files/regular_scan.rs"]
mod regular_scan;
#[path = "../../private_files/released_lock.rs"]
mod released_lock;
pub use released_lock::PrivateFileLock;
#[path = "../../private_files/source_snapshot.rs"]
mod source_snapshot;
pub use source_snapshot::SourceDocumentSnapshot;
#[path = "../../private_files/sqlite_source.rs"]
mod sqlite_source;
pub use sqlite_source::{SqliteSourceFileFact, SqliteSourcePart, SqliteSourceReadLease};
#[path = "../../private_files/retention_handles.rs"]
mod retention_handles;
pub use retention_handles::{
    AnonymousPrivateEntry, PrivateLeaseMode, PrivateManifestRemoval, PrivateRemovalEntry,
    VerifiedPrivateEntry,
};
#[cfg(windows)]
use std::sync::atomic::Ordering;
#[cfg(windows)]
#[path = "../../private_files/windows_directories.rs"]
mod windows_directories;

#[cfg(unix)]
#[path = "../../private_files/unix.rs"]
mod unix;
#[cfg(unix)]
use unix::{
    append_private_file, create_unique_temporary_file, open_private_artifact_directory,
    open_regular_file, sync_private_directory,
};

static TEMPORARY_FILE_SEQUENCE: AtomicU64 = AtomicU64::new(1);

#[path = "../../private_files/cache_links.rs"]
mod cache_links;

#[cfg(test)]
fn private_test_dir() -> Result<tempfile::TempDir> {
    Ok(tempfile::tempdir()?)
}

#[derive(Debug)]
pub struct PrivateDirectory {
    directory: File,
}

enum AtomicPublishMode {
    Replace,
    #[cfg(windows)]
    ReplaceWithContentionRetry,
    LinkNew,
    RenameNew,
}

/// A no-follow handle to one supported child entry under a held directory.
/// Directory callers may retain it while opening the same child name so its
/// identity can be compared without an ABA window.
pub struct PrivateEntryHandle<'a> {
    parent: &'a PrivateDirectory,
    name: OsString,
    file: File,
    metadata: std::fs::Metadata,
}

impl PrivateEntryHandle<'_> {
    pub fn metadata(&self) -> &std::fs::Metadata {
        &self.metadata
    }

    /// Identify this exact no-follow entry handle without reopening its path.
    /// Ordinary files use the portable stable identity; directories and links
    /// use the existing native held-handle identity because portable leases
    /// intentionally do not admit reparse points.
    pub fn identity(&self) -> Result<String> {
        if self.metadata.is_file() {
            return serde_json::to_string(&PortableLeaseIdentity::from_regular_handle(&self.file)?)
                .context("private_entry_identity_unavailable");
        }

        anyhow::ensure!(
            self.metadata.is_dir() || self.metadata.file_type().is_symlink(),
            "private_entry_identity_unavailable"
        );
        let (volume, index) = private_file_identity(&self.file)?;
        #[cfg(unix)]
        {
            Ok(format!("unix:{volume}:{index}"))
        }
        #[cfg(windows)]
        {
            Ok(format!(
                "windows:{volume}:{}:{}",
                (index >> 32) as u32,
                index as u32
            ))
        }
        #[cfg(not(any(unix, windows)))]
        {
            let _ = (volume, index);
            anyhow::bail!("private_entry_identity_unavailable")
        }
    }

    /// Open the entry as a child directory and verify it is still the same
    /// object as the held no-follow entry handle.
    pub fn open_child_directory(&self) -> Result<PrivateDirectory> {
        anyhow::ensure!(
            self.metadata.is_dir() && !self.metadata.file_type().is_symlink(),
            "entry handle is not an ordinary directory"
        );
        let expected_identity = private_file_identity(&self.file)?;
        let child = self.parent.open_child(&self.name, false)?;
        let child_metadata = child.directory_metadata()?;
        anyhow::ensure!(
            child_metadata.is_dir(),
            "directory entry changed while opening child"
        );
        let opened_identity = private_file_identity(&child.directory)?;
        anyhow::ensure!(
            expected_identity == opened_identity,
            "directory entry changed while opening child"
        );
        Ok(child)
    }
}

#[cfg(unix)]
fn private_file_identity(file: &File) -> Result<(u64, u64)> {
    use std::os::unix::fs::MetadataExt;

    let metadata = file.metadata()?;
    anyhow::ensure!(metadata.ino() != 0, "entry identity is unavailable");
    Ok((metadata.dev(), metadata.ino()))
}

#[cfg(windows)]
fn private_file_identity(file: &File) -> Result<(u64, u64)> {
    let identity = windows_native::handle_identity(file)?;
    anyhow::ensure!(
        identity.0 != 0 && identity.1 != 0,
        "entry identity is unavailable"
    );
    Ok(identity)
}

impl PrivateDirectory {
    /// Duplicate an already-held native directory handle without reopening a path,
    /// creating storage, changing permissions, or granting a new authorization scope.
    pub fn duplicate_handle(&self) -> Result<Self> {
        self.try_clone()
    }
    #[doc(hidden)]
    pub fn try_clone(&self) -> Result<Self> {
        Ok(Self {
            directory: self.directory.try_clone()?,
        })
    }
    /// Create missing components while retaining held-handle and no-follow checks.
    pub fn open_or_create(path: &Path) -> Result<Self> {
        Ok(Self {
            directory: open_private_artifact_directory(path, true)?,
        })
    }

    /// Open an existing directory without creating it or modifying permissions or ACLs.
    pub fn open_existing(path: &Path) -> Result<Self> {
        Ok(Self {
            directory: open_private_artifact_directory(path, false)?,
        })
    }

    /// Reopen the current name of a previously verified directory and require
    /// the same filesystem identity. Never create or follow a reparse point.
    pub fn reopen_with_identity(path: &Path, expected: &str) -> Result<Self> {
        #[cfg(windows)]
        let directory = open_existing_identity_directory(path)?;
        #[cfg(not(windows))]
        let directory = open_private_artifact_directory(path, false)?;
        let current = Self { directory };
        anyhow::ensure!(
            current.directory_identity()? == expected,
            "storage directory identity changed"
        );
        Ok(current)
    }

    /// Open an ordinary configuration root, creating only missing components.
    /// Existing directories retain their permissions, including creation races.
    pub fn open_config_root(path: &Path) -> Result<Self> {
        anyhow::ensure!(
            path.is_absolute()
                && !path
                    .components()
                    .any(|part| matches!(part, std::path::Component::ParentDir)),
            "invalid configuration root path"
        );
        let mut ancestor = path;
        let mut missing = Vec::new();
        let mut directory = loop {
            match Self::open_existing(ancestor) {
                Ok(directory) => break directory,
                Err(error)
                    if error.chain().any(|cause| {
                        cause
                            .downcast_ref::<std::io::Error>()
                            .is_some_and(|error| error.kind() == std::io::ErrorKind::NotFound)
                    }) =>
                {
                    missing.push(
                        ancestor
                            .file_name()
                            .context("invalid configuration root path")?,
                    );
                    ancestor = ancestor
                        .parent()
                        .context("configuration root unavailable")?;
                }
                Err(error) => return Err(error),
            }
        };
        for component in missing.into_iter().rev() {
            directory = directory.open_child(component, true)?;
        }
        directory.verify_config_root_directory()?;
        Ok(directory)
    }

    /// Inspect the held directory handle without reopening its path or changing permissions.
    /// Metadata alone does not establish retention authority.
    pub fn directory_metadata(&self) -> std::io::Result<std::fs::Metadata> {
        self.directory.metadata()
    }

    /// Borrow the original handle for metadata operations on an already owned directory.
    /// This does not revalidate its name or grant relocation or retention authority.
    #[doc(hidden)]
    pub fn directory_handle(&self) -> &File {
        &self.directory
    }

    /// Stable identity of the held directory for durable operation binding.
    pub fn directory_identity(&self) -> Result<String> {
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            let metadata = self.directory.metadata()?;
            Ok(format!("unix:{}:{}", metadata.dev(), metadata.ino()))
        }
        #[cfg(windows)]
        {
            use std::os::windows::io::AsRawHandle;
            use windows_sys::Win32::Storage::FileSystem::{
                BY_HANDLE_FILE_INFORMATION, GetFileInformationByHandle,
            };
            let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
            // SAFETY: the held directory owns a live handle and info is valid output storage.
            anyhow::ensure!(
                unsafe {
                    GetFileInformationByHandle(self.directory.as_raw_handle().cast(), &mut info)
                } != 0,
                "cannot identify private directory"
            );
            Ok(format!(
                "windows:{}:{}:{}",
                info.dwVolumeSerialNumber, info.nFileIndexHigh, info.nFileIndexLow
            ))
        }
        #[cfg(not(any(unix, windows)))]
        anyhow::bail!("directory identity is unavailable on this platform")
    }

    /// Verify that the held handle still names a directory; no owner, mode, or ACL policy applies.
    pub fn verify_private_directory(&self) -> Result<()> {
        self.verify_private_temp_directory()
    }

    /// Validate a source directory without imposing an owner, mode, or ACL policy.
    pub fn verify_trusted_config_directory(&self) -> Result<()> {
        self.verify_config_root_directory()
    }

    /// Create a new child without adopting or repairing an existing entry.
    pub fn create_private_child(&self, name: &OsStr) -> Result<Self> {
        self.create_child(name)
    }

    /// Verify that an existing hierarchy component is a directory.
    #[doc(hidden)]
    pub fn verify_private_temp_directory(&self) -> Result<()> {
        let metadata = self.directory.metadata()?;
        anyhow::ensure!(metadata.is_dir(), "storage component is not a directory");
        Ok(())
    }

    /// Check an already opened ordinary profile root without ACL, owner, or mode preflight.
    /// Native no-follow and identity checks remain separate.
    #[doc(hidden)]
    pub fn verify_config_root_directory(&self) -> Result<()> {
        anyhow::ensure!(
            self.directory.metadata()?.is_dir(),
            "configuration root is not a directory"
        );
        Ok(())
    }

    /// Create a new ordinary child directory relative to this handle.
    /// Existing entries are reported as collisions and are never adopted.
    #[doc(hidden)]
    pub fn create_child(&self, name: &OsStr) -> Result<Self> {
        validate_single_name(name)?;
        #[cfg(unix)]
        let directory = {
            use cap_primitives::fs::{DirOptions, create_dir};

            let options = DirOptions::new();
            create_dir(&self.directory, Path::new(name), &options)?;
            let directory = open_dir_nofollow(&self.directory, Path::new(name))?;
            sync_private_directory(&directory)?;
            sync_private_directory(&self.directory)?;
            directory
        };
        #[cfg(windows)]
        let directory = {
            let (directory, created) =
                windows_native::open_or_create_directory(&self.directory, name, true)?;
            if !created {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::AlreadyExists,
                    "private child already exists",
                )
                .into());
            }
            windows_directories::finish_created(&self.directory, name, directory)?
        };
        Ok(Self { directory })
    }

    /// Return bounded child names without opening or following any child.
    #[doc(hidden)]
    pub fn entry_names_bounded(&self, limit: usize) -> Result<Vec<OsString>> {
        #[cfg(unix)]
        {
            let mut names = Vec::new();
            for entry in cap_primitives::fs::read_base_dir(&self.directory)? {
                if names.len() >= limit {
                    break;
                }
                names.push(entry?.file_name());
            }
            Ok(names)
        }
        #[cfg(windows)]
        {
            let mut names = windows_native::directory_names_bounded(&self.directory, limit)?;
            names.retain(|name| name != OsStr::new(".") && name != OsStr::new(".."));
            Ok(names)
        }
    }

    /// Remove one ordinary child tree relative to this directory handle.
    /// The child is opened without following links before removal.
    #[doc(hidden)]
    pub fn remove_child_tree(&self, name: &OsStr) -> Result<()> {
        validate_single_name(name)?;
        let child = self.open_child(name, false)?;
        anyhow::ensure!(
            child.directory.metadata()?.is_dir(),
            "private child is not an ordinary directory"
        );
        drop(child);
        cap_primitives::fs::remove_dir_all(&self.directory, Path::new(name))?;
        sync_private_directory(&self.directory)?;
        Ok(())
    }

    /// Remove one ordinary child directory only when it is empty.
    #[doc(hidden)]
    pub fn remove_empty_child_directory(&self, name: &OsStr) -> Result<bool> {
        validate_single_name(name)?;
        let child = self.open_child(name, false)?;
        if !child.entry_names_bounded(1)?.is_empty() {
            return Ok(false);
        }
        drop(child);
        match cap_primitives::fs::remove_dir(&self.directory, Path::new(name)) {
            Ok(()) => {
                sync_private_directory(&self.directory)?;
                Ok(true)
            }
            Err(error)
                if matches!(
                    error.kind(),
                    std::io::ErrorKind::NotFound | std::io::ErrorKind::DirectoryNotEmpty
                ) =>
            {
                Ok(false)
            }
            Err(error) => Err(error.into()),
        }
    }

    /// Stream a complete file, verify the caller's revision immediately before
    /// publication, and keep all directory operations relative to this handle.
    pub fn atomic_publish_from_reader(
        &self,
        name: &OsStr,
        reader: &mut impl std::io::Read,
        replace: bool,
        verify: impl FnOnce() -> Result<()>,
    ) -> Result<u64> {
        self.atomic_publish_observed_from_reader(name, reader, replace, verify, |_| Ok(()))
    }

    /// Publish a complete new file by a no-replace rename. The destination
    /// is visible as one regular link from its first observation.
    pub fn atomic_publish_single_link_from_reader(
        &self,
        name: &OsStr,
        reader: &mut impl std::io::Read,
        verify: impl FnOnce() -> Result<()>,
    ) -> Result<u64> {
        self.atomic_publish_with_mode(
            name,
            reader,
            AtomicPublishMode::RenameNew,
            None,
            verify,
            |_| Ok(()),
        )
    }

    /// Stage a single-link file with the caller's optional Unix creation mode
    /// (subject to umask), then let the owner verify the flushed handle.
    pub fn atomic_publish_staged_from_reader(
        &self,
        name: &OsStr,
        reader: &mut impl std::io::Read,
        replace: bool,
        unix_creation_mode: Option<u32>,
        verify: impl FnOnce(&File) -> Result<()>,
    ) -> Result<u64> {
        let mode = if replace {
            AtomicPublishMode::Replace
        } else {
            AtomicPublishMode::RenameNew
        };
        self.atomic_publish_with_mode(name, reader, mode, unix_creation_mode, || Ok(()), verify)
    }

    /// Observe the exact flushed temporary descriptor before any destination name
    /// becomes visible. Native owners may durably record that identity; this does
    /// not grant deletion authority. An error never replays the observer.
    pub fn atomic_publish_observed_from_reader(
        &self,
        name: &OsStr,
        reader: &mut impl std::io::Read,
        replace: bool,
        verify: impl FnOnce() -> Result<()>,
        observe: impl FnOnce(&File) -> Result<()>,
    ) -> Result<u64> {
        let mode = if replace {
            AtomicPublishMode::Replace
        } else {
            AtomicPublishMode::LinkNew
        };
        self.atomic_publish_with_mode(name, reader, mode, None, verify, observe)
    }

    /// Keep storage payload staging under kernel cleanup where supported.
    /// The storage owner records the exact prepared identity before no-replace publication.
    #[doc(hidden)]
    pub fn atomic_publish_storage_copy_from_reader(
        &self,
        name: &OsStr,
        reader: &mut impl std::io::Read,
        verify: impl FnOnce() -> Result<()>,
        observe: impl FnOnce(&File, u64) -> Result<()>,
    ) -> Result<u64> {
        validate_single_name(name)?;
        #[cfg(windows)]
        {
            let temporary = self.prepare_crash_safe_immutable_stream(name, reader)?;
            verify()?;
            observe(temporary.file(), 1)?;
            temporary.publish()
        }
        #[cfg(target_os = "linux")]
        match self.create_anonymous_private_entry() {
            Ok(mut temporary) => {
                let size = temporary.copy_storage_payload(reader)?;
                verify()?;
                observe(temporary.file(), 0)?;
                self.publish_anonymous_private_entry(&temporary, name)?;
                self.sync()?;
                return Ok(size);
            }
            // Only filesystem support selects the named compatibility path.
            Err(error)
                if error.downcast_ref::<std::io::Error>().is_some_and(|error| {
                    matches!(
                        error.raw_os_error(),
                        Some(libc::EOPNOTSUPP | libc::EINVAL | libc::ENOSYS)
                    )
                }) => {}
            Err(error) => return Err(error),
        }
        #[cfg(not(windows))]
        self.atomic_publish_observed_from_reader(name, reader, false, verify, |file| {
            observe(file, 1)
        })
    }

    /// Publish a post-authority receipt with a short Windows sharing-contention retry.
    /// The reader and observer run once. Only a rejected rename may be retried.
    #[cfg(windows)]
    pub fn atomic_publish_observed_replacement_with_contention_retry(
        &self,
        name: &OsStr,
        reader: &mut impl std::io::Read,
        observe: impl FnOnce(&File) -> Result<()>,
    ) -> Result<u64> {
        self.atomic_publish_with_mode(
            name,
            reader,
            AtomicPublishMode::ReplaceWithContentionRetry,
            None,
            || Ok(()),
            observe,
        )
    }

    fn atomic_publish_with_mode(
        &self,
        name: &OsStr,
        reader: &mut impl std::io::Read,
        mode: AtomicPublishMode,
        unix_creation_mode: Option<u32>,
        verify: impl FnOnce() -> Result<()>,
        observe: impl FnOnce(&File) -> Result<()>,
    ) -> Result<u64> {
        validate_single_name(name)?;
        #[cfg(unix)]
        {
            let (temporary, mut file) = if let Some(bits) = unix_creation_mode {
                unix::create_unique_temporary_file_with_mode(
                    &self.directory,
                    name,
                    (bits & 0o777) as _,
                )?
            } else {
                create_unique_temporary_file(&self.directory, name)?
            };
            let mut cleanup = TemporaryFileGuard {
                parent: self.directory.try_clone()?,
                name: Some(temporary.clone()),
            };
            let size = std::io::copy(reader, &mut file)?;
            file.sync_all()?;
            verify()?;
            observe(&file)?;
            match mode {
                AtomicPublishMode::Replace => {
                    rename(
                        &self.directory,
                        &temporary,
                        &self.directory,
                        Path::new(name),
                    )?;
                    cleanup.name = None;
                }
                AtomicPublishMode::LinkNew => cap_primitives::fs::hard_link(
                    &self.directory,
                    &temporary,
                    &self.directory,
                    Path::new(name),
                )?,
                AtomicPublishMode::RenameNew => {
                    unix::rename_no_replace(&self.directory, temporary.as_os_str(), name)?;
                    // The rename consumed this name. Do not unlink a future entry at it.
                    cleanup.name = None;
                }
            }
            drop(cleanup);
            sync_private_directory(&self.directory)?;
            Ok(size)
        }
        #[cfg(windows)]
        {
            let _ = unix_creation_mode;
            let mut temporary = create_unique_temporary_file(&self.directory, name)
                .context("failed to create Windows publication staging file")?;
            let size = std::io::copy(reader, temporary.file_mut())
                .context("failed to write Windows publication staging file")?;
            temporary
                .file_mut()
                .sync_all()
                .context("failed to flush Windows publication staging file")?;
            verify()?;
            observe(temporary.file())?;
            let rename = if matches!(mode, AtomicPublishMode::ReplaceWithContentionRetry) {
                windows_native::replace_with_contention_retry(
                    temporary.file(),
                    &self.directory,
                    name,
                )
            } else {
                windows_native::rename_handle_relative_with_replace(
                    temporary.file(),
                    &self.directory,
                    name,
                    matches!(mode, AtomicPublishMode::Replace),
                )
            };
            rename.context("failed to rename Windows publication staging file")?;
            temporary.disarm();
            sync_private_directory(&self.directory)?;
            Ok(size)
        }
    }

    /// Publish a replacement while retaining the entry actually removed from
    /// the destination. Callers serialize participating writers with a lease.
    /// External editors need not obey that lease: recheck after staging and after
    /// moving the old entry, and never overwrite a newly created destination.
    pub fn publish_retaining_previous(
        &self,
        name: &OsStr,
        reader: &mut impl std::io::Read,
        previous_name: &OsStr,
        verify: impl FnMut(&File) -> Result<()>,
    ) -> Result<File> {
        self.publish_retaining_previous_impl(name, reader, previous_name, |_| Ok(()), verify)
    }

    /// Give the caller the current regular file and the empty staging file for
    /// compatibility checks before transferring any content to the stage. The
    /// regular publication checks still run before and after moving the old file.
    #[cfg(windows)]
    pub fn publish_retaining_previous_with_stage_check(
        &self,
        name: &OsStr,
        reader: &mut impl std::io::Read,
        previous_name: &OsStr,
        verify_stage: impl FnOnce(&File, &File) -> Result<()>,
        verify: impl FnMut(&File) -> Result<()>,
    ) -> Result<File> {
        self.publish_retaining_previous_impl(
            name,
            reader,
            previous_name,
            |stage| verify_stage(&self.open_regular_file(name)?, stage),
            verify,
        )
    }

    fn publish_retaining_previous_impl(
        &self,
        name: &OsStr,
        reader: &mut impl std::io::Read,
        previous_name: &OsStr,
        verify_stage: impl FnOnce(&File) -> Result<()>,
        mut verify: impl FnMut(&File) -> Result<()>,
    ) -> Result<File> {
        validate_single_name(name)?;
        validate_single_name(previous_name)?;
        anyhow::ensure!(
            name != previous_name,
            "previous version must have a distinct name"
        );
        #[cfg(unix)]
        let cleanup_parent = self.directory.try_clone()?;
        #[cfg(unix)]
        let (temporary_name, mut temporary_file) =
            create_unique_temporary_file(&self.directory, name)?;
        #[cfg(unix)]
        let mut temporary_guard = TemporaryFileGuard {
            parent: cleanup_parent,
            name: Some(temporary_name.clone()),
        };
        #[cfg(windows)]
        let mut temporary_guard = create_unique_temporary_file(&self.directory, name)?;
        #[cfg(windows)]
        let temporary_file = temporary_guard.file_mut();
        #[cfg(unix)]
        verify_stage(&temporary_file)?;
        #[cfg(windows)]
        verify_stage(temporary_file)?;
        #[cfg(unix)]
        std::io::copy(reader, &mut temporary_file)?;
        #[cfg(windows)]
        std::io::copy(reader, temporary_file)?;
        temporary_file.sync_all()?;
        let current = self.open_regular_file(name)?;
        verify(&current)?;
        drop(current);
        self.rename_no_replace_unflushed(name, previous_name)?;
        // A crash from this point leaves the previous version with its unique
        // recovery name. Flush that name before publishing the new version.
        let result = (|| -> Result<()> {
            self.sync()?;
            let previous = self.open_regular_file(previous_name)?;
            verify(&previous)?;
            #[cfg(unix)]
            unix::rename_no_replace(&self.directory, temporary_name.as_os_str(), name)?;
            #[cfg(windows)]
            windows_native::rename_handle_relative_with_replace(
                temporary_file,
                &self.directory,
                name,
                false,
            )?;
            Ok(())
        })();
        if let Err(error) = result {
            // Restoration is also no-replace: an external new entry always wins.
            let restored = self
                .rename_no_replace_unflushed(previous_name, name)
                .is_ok();
            let _ = self.sync();
            return Err(error.context(if restored {
                "publication failed; previous version restored".to_string()
            } else {
                format!(
                    "publication failed; previous version retained as {}",
                    previous_name.to_string_lossy()
                )
            }));
        }
        #[cfg(unix)]
        {
            temporary_guard.name = None;
            self.sync().map_err(|error| {
                error.context(format!(
                    "file published; previous version retained as {}",
                    previous_name.to_string_lossy()
                ))
            })?;
            Ok(temporary_file)
        }
        #[cfg(windows)]
        {
            temporary_guard.disarm();
            self.sync().map_err(|error| {
                error.context(format!(
                    "file published; previous version retained as {}",
                    previous_name.to_string_lossy()
                ))
            })?;
            Ok(temporary_guard.into_file())
        }
    }

    /// Rename a child file or directory atomically without replacing any target.
    /// Unsupported filesystems fail closed; an existence precheck is insufficient.
    pub fn rename_no_replace(&self, source: &OsStr, destination: &OsStr) -> Result<()> {
        self.rename_no_replace_unflushed(source, destination)?;
        self.sync()
    }

    /// Move a child between held directories without replacing the destination entry.
    pub fn rename_to_no_replace(
        &self,
        source: &OsStr,
        target_parent: &Self,
        destination: &OsStr,
    ) -> Result<()> {
        validate_single_name(source)?;
        validate_single_name(destination)?;
        #[cfg(unix)]
        unix::rename_to_no_replace(
            &self.directory,
            source,
            &target_parent.directory,
            destination,
        )?;
        #[cfg(windows)]
        windows_native::rename_entry_to_no_replace(
            &self.directory,
            source,
            &target_parent.directory,
            destination,
        )?;
        self.sync()?;
        target_parent.sync()
    }

    fn rename_no_replace_unflushed(&self, source: &OsStr, destination: &OsStr) -> Result<()> {
        validate_single_name(source)?;
        validate_single_name(destination)?;
        #[cfg(unix)]
        unix::rename_no_replace(&self.directory, source, destination)?;
        #[cfg(windows)]
        windows_native::rename_entry_no_replace(&self.directory, source, destination)?;
        Ok(())
    }

    /// Obtain metadata from an opened child entry without following a leaf link.
    pub fn entry_metadata(&self, name: &OsStr) -> Result<std::fs::Metadata> {
        Ok(self.open_entry_handle(name)?.metadata.clone())
    }

    /// Open and retain a no-follow handle to one child entry.
    ///
    /// Regular files, directories and leaf links are represented by their actual
    /// entry metadata. Unsupported special entries and OS open/metadata errors
    /// are returned as errors. Links are never followed by this operation.
    pub fn open_entry_handle(&self, name: &OsStr) -> Result<PrivateEntryHandle<'_>> {
        validate_single_name(name)?;
        #[cfg(unix)]
        let file = unix::open_entry(&self.directory, name)?;
        #[cfg(windows)]
        let file = windows_native::open_entry(&self.directory, name, false)?;
        let metadata = file.metadata()?;
        Ok(PrivateEntryHandle {
            parent: self,
            name: name.to_os_string(),
            file,
            metadata,
        })
    }

    pub fn atomic_replace(&self, name: &OsStr, bytes: &[u8]) -> Result<()> {
        validate_single_name(name)?;
        #[cfg(unix)]
        {
            let cleanup_parent = self.directory.try_clone()?;
            let (temporary, mut file) = create_unique_temporary_file(&self.directory, name)?;
            let mut cleanup = TemporaryFileGuard {
                parent: cleanup_parent,
                name: Some(temporary.clone()),
            };
            unix_test_failure_point(UnixFailurePoint::AfterTemporaryCreate)?;
            file.write_all(bytes)?;
            #[cfg(all(target_os = "linux", feature = "private-file-test-hooks"))]
            atomic_replace_test_checkpoint(
                self,
                name,
                AtomicReplaceTestCheckpoint::AfterWriteBeforeFileSync,
            )?;
            file.sync_all()?;
            #[cfg(all(target_os = "linux", feature = "private-file-test-hooks"))]
            atomic_replace_test_checkpoint(
                self,
                name,
                AtomicReplaceTestCheckpoint::AfterFileSyncBeforeRename,
            )?;
            drop(file);
            rename(
                &self.directory,
                &temporary,
                &self.directory,
                Path::new(name),
            )?;
            cleanup.name = None;
            #[cfg(all(target_os = "linux", feature = "private-file-test-hooks"))]
            atomic_replace_test_checkpoint(
                self,
                name,
                AtomicReplaceTestCheckpoint::AfterRenameBeforeDirectorySync,
            )?;
            sync_private_directory(&self.directory)?;
            Ok(())
        }
        #[cfg(windows)]
        {
            let mut temporary = create_unique_temporary_file(&self.directory, name)
                .context("failed to create Windows replacement staging file")?;
            windows_test_failure_point(WindowsFailurePoint::AfterTemporaryCreate)?;
            temporary
                .file_mut()
                .write_all(bytes)
                .context("failed to write Windows replacement staging file")?;
            temporary
                .file_mut()
                .sync_all()
                .context("failed to flush Windows replacement staging file")?;
            windows_test_before_rename();
            windows_test_failure_point(WindowsFailurePoint::BeforeRename)?;
            windows_native::rename_handle_relative(temporary.file(), &self.directory, name)
                .context("failed to publish Windows replacement staging file")?;
            temporary.disarm();
            sync_private_directory(&self.directory)?;
            Ok(())
        }
    }

    pub fn append(&self, name: &OsStr, bytes: &[u8]) -> Result<()> {
        self.append_held(name, bytes).map(drop)
    }

    /// Append and flush through one private, no-follow file handle and keep
    /// that actual handle open for the caller to compare against the name.
    /// An error can occur after some or all bytes were written; it is not proof
    /// that the append did not happen and must not trigger an automatic replay.
    pub fn append_held(&self, name: &OsStr, bytes: &[u8]) -> Result<File> {
        validate_single_name(name)?;
        append_private_file(&self.directory, name, bytes)
    }

    pub fn open_regular_files(
        &self,
        predicate: impl FnMut(&OsStr) -> bool,
    ) -> Result<Vec<(OsString, File)>> {
        let mut files = Vec::new();
        self.visit_regular_files(predicate, |name, file| {
            files.push((name.to_os_string(), file.try_clone()?));
            Ok(())
        })?;
        Ok(files)
    }

    /// Count matching regular leaves with at most one leaf handle open at once.
    /// Matching unreadable/reparse/non-regular entries fail closed, never undercount.
    pub fn count_regular_files_bounded(
        &self,
        mut predicate: impl FnMut(&OsStr) -> bool,
        limit: usize,
    ) -> Result<usize> {
        #[cfg(unix)]
        {
            let mut count = 0;
            for entry in cap_primitives::fs::read_base_dir(&self.directory)? {
                let name = entry?.file_name();
                if !predicate(&name) {
                    continue;
                }
                let file = self.open_regular_file(&name)?;
                anyhow::ensure!(file.metadata()?.is_file(), "count target must be regular");
                drop(file);
                count += 1;
                if count >= limit {
                    return Ok(count);
                }
            }
            Ok(count)
        }
        #[cfg(windows)]
        {
            let mut count = 0;
            for name in windows_native::directory_names(&self.directory)? {
                if validate_single_name(&name).is_err() || !predicate(&name) {
                    continue;
                }
                let file = self.open_regular_file(&name)?;
                anyhow::ensure!(file.metadata()?.is_file(), "count target must be regular");
                drop(file);
                count += 1;
                if count >= limit {
                    return Ok(count);
                }
            }
            Ok(count)
        }
    }

    /// Safely open a regular file relative to an open directory.
    pub fn open_regular_file(&self, name: &OsStr) -> Result<File> {
        validate_single_name(name)?;
        open_regular_file(&self.directory, name)
    }

    /// Read an ordinary leaf without following links or accepting a hard-link alias.
    pub fn open_single_link_regular_file(&self, name: &OsStr) -> Result<File> {
        let file = self.open_regular_file(name)?;
        verify_reader_links(&file, false)?;
        Ok(file)
    }

    /// Open a snapshot input without following links, and obtain its type,
    /// link count, identity, and revision facts from that same handle.
    #[cfg(windows)]
    pub fn open_single_link_regular_file_with_facts(
        &self,
        name: &OsStr,
    ) -> Result<(File, NativeEntryFacts)> {
        let file = windows_native::open_file_leaf(&self.directory, name)?;
        let facts = NativeEntryFacts::of_file(&file)?;
        anyhow::ensure!(
            facts.is_file && !facts.is_link,
            "target is not a regular file"
        );
        anyhow::ensure!(
            facts.link_count == 1,
            "file identity unavailable or multiply linked"
        );
        Ok((file, facts))
    }

    /// An atomically replaced journal may be unlinked after opening. The held
    /// ordinary inode is still a valid snapshot; linked aliases remain forbidden.
    pub fn open_regular_file_snapshot(&self, name: &OsStr) -> Result<File> {
        let file = self.open_regular_file(name)?;
        verify_reader_links(&file, true)?;
        Ok(file)
    }

    /// Open a regular leaf for positional updates, optionally requiring exclusive creation.
    pub fn open_read_write_file(&self, name: &OsStr, create_new: bool) -> Result<File> {
        validate_single_name(name)?;
        #[cfg(unix)]
        let file = unix::open_read_write_file(&self.directory, name, create_new)?;
        #[cfg(windows)]
        let file = windows_native::open_read_write_file(&self.directory, name, create_new)?;
        if create_new {
            sync_private_directory(&self.directory)?;
        }
        Ok(file)
    }

    /// Acquire an advisory shared lease without following a lock-file symlink.
    /// Keep this leaf in place while any participant may acquire the same lease.
    pub fn try_shared_lock(&self, name: &OsStr) -> Result<Option<File>> {
        self.try_file_lock(name, false, true)
    }

    /// Observe an existing ancestor's fence without creating a new file there.
    pub fn try_existing_shared_lock(&self, name: &OsStr) -> Result<Option<File>> {
        self.try_file_lock(name, false, false)
    }

    /// Acquire an existing writer fence without creating a leaf during a stopped-tree scan.
    pub fn try_existing_exclusive_lock(&self, name: &OsStr) -> Result<Option<File>> {
        self.try_file_lock(name, true, false)
    }

    /// Acquire an advisory exclusive lease. None means another owner is active.
    pub fn try_exclusive_lock(&self, name: &OsStr) -> Result<Option<File>> {
        self.try_file_lock(name, true, true)
    }

    /// Acquire an advisory shared lock that is released on drop even while a
    /// concurrently forked child still carries an inherited descriptor.
    /// See [`PrivateFileLock`]. None means an exclusive owner is active.
    pub fn try_shared_lock_guard(&self, name: &OsStr) -> Result<Option<PrivateFileLock>> {
        Ok(self
            .try_shared_lock(name)?
            .map(PrivateFileLock::from_locked))
    }

    /// Acquire an advisory exclusive lock that is released on drop even while
    /// a concurrently forked child still carries an inherited descriptor.
    /// See [`PrivateFileLock`]. None means another owner is active.
    pub fn try_exclusive_lock_guard(&self, name: &OsStr) -> Result<Option<PrivateFileLock>> {
        Ok(self
            .try_exclusive_lock(name)?
            .map(PrivateFileLock::from_locked))
    }

    /// Acquire an advisory exclusive lease for a short critical section,
    /// waiting up to `wait` for a transient holder. A child process between
    /// fork and exec shares the lock's open file description, so it can keep
    /// the lease for a moment after this process released it. None means a
    /// holder outlasted the wait. Long-lived ownership leases must keep using
    /// `try_exclusive_lock`, where any holder means "owned elsewhere".
    pub fn exclusive_lock_within(
        &self,
        name: &OsStr,
        wait: std::time::Duration,
    ) -> Result<Option<File>> {
        const POLL: std::time::Duration = std::time::Duration::from_millis(10);
        let deadline = std::time::Instant::now() + wait;
        loop {
            if let Some(lock) = self.try_exclusive_lock(name)? {
                return Ok(Some(lock));
            }
            let now = std::time::Instant::now();
            if now >= deadline {
                return Ok(None);
            }
            std::thread::sleep(POLL.min(deadline - now));
        }
    }

    fn try_file_lock(&self, name: &OsStr, exclusive: bool, create: bool) -> Result<Option<File>> {
        let file = match self.open_read_write_file(name, create) {
            Ok(file) => file,
            Err(error)
                if error
                    .downcast_ref::<std::io::Error>()
                    .is_some_and(|error| error.kind() == std::io::ErrorKind::AlreadyExists) =>
            {
                self.open_read_write_file(name, false)?
            }
            Err(error) => return Err(error),
        };
        let result = if exclusive {
            fs2::FileExt::try_lock_exclusive(&file)
        } else {
            fs2::FileExt::try_lock_shared(&file)
        };
        match result {
            Ok(()) => Ok(Some(file)),
            Err(error)
                if error.kind() == std::io::ErrorKind::WouldBlock
                    || error.raw_os_error().is_some_and(|code| {
                        Some(code) == fs2::lock_contended_error().raw_os_error()
                    }) =>
            {
                Ok(None)
            }
            Err(error) => Err(error.into()),
        }
    }

    /// Sync directory entry changes after a caller has flushed a file handle.
    pub fn sync(&self) -> Result<()> {
        sync_private_directory(&self.directory)
    }

    /// Remove an existing ordinary leaf file without changing permissions or following links.
    /// The caller must serialize concurrent mutations of the same name.
    /// A directory-sync error can be returned after the file has been removed.
    pub fn remove_regular_file(&self, name: &OsStr) -> Result<()> {
        validate_single_name(name)?;
        #[cfg(unix)]
        unix::remove_regular_file(&self.directory, name)?;
        #[cfg(windows)]
        windows_native::remove_regular_file(&self.directory, name)?;
        sync_private_directory(&self.directory)
    }
    /// Remove only the opened Windows leaf that still matches a caller-held
    /// file. The caller owns the entry; identity evidence supplies no authority.
    #[cfg(windows)]
    pub fn remove_regular_file_if_handle(&self, name: &OsStr, original: &File) -> Result<()> {
        validate_single_name(name)?;
        anyhow::ensure!(
            original.metadata()?.is_file(),
            "owned removal requires a regular file"
        );
        let expected = private_file_identity(original)?;
        windows_native::remove_regular_file_if_identity(&self.directory, name, expected)?;
        sync_private_directory(&self.directory)
    }

    /// Open an ordinary child directory relative to this handle, optionally creating it.
    /// Existing permissions are left unchanged; new directories use OS defaults.
    pub fn open_child(&self, name: &OsStr, create_missing: bool) -> Result<Self> {
        validate_single_name(name)?;
        #[cfg(unix)]
        let directory = unix::open_child_directory(&self.directory, name, create_missing)?;
        #[cfg(windows)]
        let directory = {
            let (directory, created) =
                windows_native::open_or_create_directory(&self.directory, name, create_missing)?;
            if created {
                windows_directories::finish_created(&self.directory, name, directory)?
            } else {
                directory
            }
        };
        Ok(Self { directory })
    }
}

#[cfg(windows)]
fn open_private_artifact_directory(path: &Path, create_missing: bool) -> Result<File> {
    let (anchor, components) = absolute_path_components(path)?;
    anyhow::ensure!(
        !components.is_empty() || !create_missing,
        "a filesystem root cannot be created or made private"
    );
    let mut current = windows_native::open_absolute_directory(&anchor)?;
    for component in &components {
        let (next, created) =
            windows_native::open_or_create_directory(&current, component, create_missing)
                .with_context(|| {
                    format!(
                        "artifact directory component must be an ordinary directory: {}",
                        component.to_string_lossy()
                    )
                })?;
        if created {
            current = windows_directories::finish_created(&current, component, next)?;
        } else {
            current = next;
        }
    }
    Ok(current)
}

#[cfg(windows)]
fn open_existing_identity_directory(path: &Path) -> Result<File> {
    use std::path::{Component, Prefix};

    let (anchor, components) = absolute_path_components(path)?;
    if let Some(Component::Prefix(prefix)) = anchor.components().next()
        && matches!(prefix.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_))
        && windows_native::is_fixed_drive(&anchor)
    {
        let root = windows_native::open_absolute_directory(&anchor)?;
        if components.is_empty() {
            return Ok(root);
        }
        if let Ok(directory) = windows_native::open_directory_without_reparse(&root, &components) {
            return Ok(directory);
        }
    }
    // Retain the component walk for UNC and filesystems that cannot resolve
    // a complete local path with the no-reparse object attribute.
    open_private_artifact_directory(path, false)
}

#[cfg(windows)]
fn absolute_path_components(path: &Path) -> Result<(PathBuf, Vec<OsString>)> {
    use std::path::{Component, Prefix};

    let mut iter = path.components();
    let prefix = match iter.next() {
        Some(Component::Prefix(prefix)) => match prefix.kind() {
            Prefix::Disk(_)
            | Prefix::UNC(_, _)
            | Prefix::VerbatimDisk(_)
            | Prefix::VerbatimUNC(_, _) => prefix.as_os_str().to_os_string(),
            Prefix::DeviceNS(_) => {
                anyhow::bail!("artifact directory device namespace paths are unsupported")
            }
            Prefix::Verbatim(_) => {
                anyhow::bail!("artifact directory device namespace paths are unsupported")
            }
        },
        _ => anyhow::bail!("artifact directory must be an absolute drive path"),
    };
    anyhow::ensure!(
        matches!(iter.next(), Some(Component::RootDir)),
        "artifact directory must be an absolute drive path"
    );
    let mut anchor = PathBuf::from(prefix);
    anchor.push(Path::new(r"\"));
    let mut components = Vec::new();
    for component in iter {
        match component {
            Component::Normal(component) => components.push(component.to_os_string()),
            _ => anyhow::bail!("artifact directory contains an unsupported path component"),
        }
    }
    Ok((anchor, components))
}

#[cfg(windows)]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum WindowsFailurePoint {
    AfterTemporaryCreate,
    BeforeRename,
}

#[cfg(unix)]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum UnixFailurePoint {
    AfterTemporaryCreate = 1,
    DirectorySynced,
}

#[cfg(all(target_os = "linux", feature = "private-file-test-hooks"))]
#[doc(hidden)]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum AtomicReplaceTestCheckpoint {
    AfterWriteBeforeFileSync,
    AfterFileSyncBeforeRename,
    AfterRenameBeforeDirectorySync,
}

#[cfg(all(target_os = "linux", feature = "private-file-test-hooks"))]
struct AtomicReplaceTestGate {
    directory_dev: u64,
    directory_ino: u64,
    name: OsString,
    checkpoint: AtomicReplaceTestCheckpoint,
    callback: Box<dyn FnOnce()>,
}

#[cfg(all(target_os = "linux", feature = "private-file-test-hooks"))]
std::thread_local! {
    static ATOMIC_REPLACE_TEST_GATE: std::cell::RefCell<Option<AtomicReplaceTestGate>> = const { std::cell::RefCell::new(None) };
}

#[cfg(all(target_os = "linux", feature = "private-file-test-hooks"))]
impl PrivateDirectory {
    /// Install a one-shot gate for one atomic replacement in this exact directory.
    #[doc(hidden)]
    pub fn install_atomic_replace_test_gate(
        &self,
        name: &OsStr,
        checkpoint: AtomicReplaceTestCheckpoint,
        callback: impl FnOnce() + 'static,
    ) -> Result<()> {
        use std::os::unix::fs::MetadataExt;

        validate_single_name(name)?;
        let metadata = self.directory.metadata()?;
        ATOMIC_REPLACE_TEST_GATE.with(|gate| {
            let mut gate = gate.borrow_mut();
            anyhow::ensure!(gate.is_none(), "atomic replacement test gate already armed");
            *gate = Some(AtomicReplaceTestGate {
                directory_dev: metadata.dev(),
                directory_ino: metadata.ino(),
                name: name.to_os_string(),
                checkpoint,
                callback: Box::new(callback),
            });
            Ok(())
        })
    }
}

#[cfg(all(target_os = "linux", feature = "private-file-test-hooks"))]
fn atomic_replace_test_checkpoint(
    directory: &PrivateDirectory,
    name: &OsStr,
    checkpoint: AtomicReplaceTestCheckpoint,
) -> Result<()> {
    use std::os::unix::fs::MetadataExt;

    let expected_identity = ATOMIC_REPLACE_TEST_GATE.with(|gate| {
        gate.borrow()
            .as_ref()
            .filter(|gate| gate.name.as_os_str() == name && gate.checkpoint == checkpoint)
            .map(|gate| (gate.directory_dev, gate.directory_ino))
    });
    let Some((expected_dev, expected_ino)) = expected_identity else {
        return Ok(());
    };

    let metadata = directory.directory.metadata()?;
    if metadata.dev() != expected_dev || metadata.ino() != expected_ino {
        return Ok(());
    }

    let callback =
        ATOMIC_REPLACE_TEST_GATE.with(|gate| gate.borrow_mut().take().map(|gate| gate.callback));
    if let Some(callback) = callback {
        callback();
    }
    Ok(())
}

// Opt-in downstream tests can fail exactly one directory fsync on this thread.
// The failure occurs before the syscall; existing after-sync unit hooks remain.
#[cfg(all(target_os = "linux", feature = "private-file-test-hooks"))]
std::thread_local! {
    static UNIX_PRE_SYNC_FAILURE: std::cell::Cell<Option<(u64, u64)>> = const { std::cell::Cell::new(None) };
}

#[cfg(all(target_os = "linux", feature = "private-file-test-hooks"))]
impl PrivateDirectory {
    /// Test-only feature: inject simulated EIO before the next sync_all of this
    /// exact native directory on the calling thread. No environment switch.
    pub fn inject_pre_sync_failure_once(&self) -> Result<()> {
        use std::os::unix::fs::MetadataExt;
        self.retention_identity()?;
        let metadata = self.directory.metadata()?;
        UNIX_PRE_SYNC_FAILURE.with(|failure| {
            anyhow::ensure!(
                failure.get().is_none(),
                "private directory pre-sync failure already armed"
            );
            failure.set(Some((metadata.dev(), metadata.ino())));
            Ok(())
        })
    }
}

#[cfg(all(target_os = "linux", feature = "private-file-test-hooks"))]
fn unix_before_directory_sync(directory: &File) -> Result<()> {
    use std::os::unix::fs::MetadataExt;
    let metadata = directory.metadata()?;
    if UNIX_PRE_SYNC_FAILURE.with(|failure| {
        if failure.get() == Some((metadata.dev(), metadata.ino())) {
            failure.set(None);
            true
        } else {
            false
        }
    }) {
        return Err(std::io::Error::from_raw_os_error(libc::EIO).into());
    }
    Ok(())
}

#[cfg(all(unix, test))]
std::thread_local! {
    static UNIX_TEST_FAILURE_POINT: std::cell::Cell<u8> = const { std::cell::Cell::new(0) };
}

#[cfg(unix)]
fn unix_test_failure_point(point: UnixFailurePoint) -> Result<()> {
    #[cfg(test)]
    if UNIX_TEST_FAILURE_POINT.with(|failure| {
        if failure.get() == point as u8 {
            failure.set(0);
            true
        } else {
            false
        }
    }) {
        anyhow::bail!("injected Unix private-file failure at {point:?}");
    }
    #[cfg(not(test))]
    let _ = point;
    Ok(())
}

#[cfg(all(windows, test))]
thread_local! {
    static WINDOWS_TEST_FAILURE_POINT: std::cell::Cell<Option<WindowsFailurePoint>> = const { std::cell::Cell::new(None) };
    static WINDOWS_TEST_RENAME_SELECTED: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}
#[cfg(all(windows, test))]
static WINDOWS_TEST_PAUSE_BEFORE_RENAME: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);
#[cfg(all(windows, test))]
static WINDOWS_TEST_RENAME_REACHED: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

#[cfg(windows)]
fn windows_test_failure_point(point: WindowsFailurePoint) -> Result<()> {
    #[cfg(test)]
    if WINDOWS_TEST_FAILURE_POINT.with(|failure| {
        if failure.get() == Some(point) {
            failure.set(None);
            true
        } else {
            false
        }
    }) {
        anyhow::bail!("injected Windows private-file failure at {point:?}");
    }
    #[cfg(not(test))]
    let _ = point;
    Ok(())
}

#[cfg(windows)]
fn windows_test_before_rename() {
    #[cfg(test)]
    {
        if !WINDOWS_TEST_RENAME_SELECTED.with(|selected| selected.get()) {
            return;
        }
        WINDOWS_TEST_RENAME_REACHED.store(true, Ordering::Release);
        while WINDOWS_TEST_PAUSE_BEFORE_RENAME.load(Ordering::Acquire) {
            std::thread::yield_now();
        }
    }
}

fn verify_reader_links(file: &File, allow_unlinked: bool) -> Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let links = file.metadata()?.nlink();
        anyhow::ensure!(
            links == 1 || (allow_unlinked && links == 0),
            "file has multiple links"
        );
    }
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Storage::FileSystem::{
            BY_HANDLE_FILE_INFORMATION, GetFileInformationByHandle,
        };
        let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
        // SAFETY: the file owns a live handle and info is valid output storage.
        anyhow::ensure!(
            unsafe { GetFileInformationByHandle(file.as_raw_handle().cast(), &mut info) } != 0
                && (info.nNumberOfLinks == 1 || (allow_unlinked && info.nNumberOfLinks == 0)),
            "file identity unavailable or multiply linked"
        );
    }
    Ok(())
}

#[cfg(test)]
#[derive(Clone, Copy)]
enum AppendFailurePoint {
    AfterPrefix = 1,
    FileSync = 2,
    DirectorySync = 3,
}

#[cfg(test)]
std::thread_local! {
    static APPEND_FAILURE_POINT: std::cell::Cell<u8> = const { std::cell::Cell::new(0) };
}

#[cfg(test)]
fn take_append_failure(point: AppendFailurePoint) -> bool {
    APPEND_FAILURE_POINT.with(|failure| {
        if failure.get() == point as u8 {
            failure.set(0);
            true
        } else {
            false
        }
    })
}

fn finish_private_append(parent: &File, mut file: File, bytes: &[u8]) -> Result<File> {
    #[cfg(test)]
    if take_append_failure(AppendFailurePoint::AfterPrefix) {
        file.write_all(&bytes[..bytes.len().min(3)])?;
        anyhow::bail!("injected partial append failure");
    }
    file.write_all(bytes)?;
    #[cfg(test)]
    if take_append_failure(AppendFailurePoint::FileSync) {
        anyhow::bail!("injected append file sync failure");
    }
    file.sync_all()?;
    #[cfg(test)]
    if take_append_failure(AppendFailurePoint::DirectorySync) {
        anyhow::bail!("injected append directory sync failure");
    }
    sync_private_directory(parent)?;
    // A concurrent unlink or hard-link creation makes this observation
    // uncertain. Callers must still compare the held handle with the name.
    verify_reader_links(&file, false)?;
    Ok(file)
}

/// Check a Windows artifact component without opening a filesystem object.
#[cfg(windows)]
pub fn is_windows_artifact_component(name: &OsStr) -> bool {
    validate_single_name(name).is_ok()
}

fn validate_single_name(name: &OsStr) -> Result<()> {
    let path = Path::new(name);
    anyhow::ensure!(
        path.components().count() == 1
            && matches!(
                path.components().next(),
                Some(std::path::Component::Normal(_))
            ),
        "private file name must be one ordinary path component"
    );
    #[cfg(windows)]
    windows_native::validate_single_component(name)?;
    Ok(())
}

#[cfg(windows)]
fn append_private_file(parent: &File, name: &OsStr, bytes: &[u8]) -> Result<File> {
    let (file, created) = windows_native::open_or_create_append_file(parent, name)?;
    verify_reader_links(&file, false)?;
    let _ = created;
    finish_private_append(parent, file, bytes)
}

#[cfg(windows)]
fn open_regular_file(parent: &File, name: &OsStr) -> Result<File> {
    windows_native::open_regular_file(parent, name).map_err(Into::into)
}

#[cfg(windows)]
fn create_unique_temporary_file(
    parent: &File,
    target_name: &OsStr,
) -> Result<windows_native::HandleDeleteGuard> {
    for _ in 0..64 {
        let sequence = TEMPORARY_FILE_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let temporary = OsString::from(format!(".kcoder.{}.{}.tmp", std::process::id(), sequence));
        if temporary.as_os_str().eq_ignore_ascii_case(target_name) {
            continue;
        }
        match windows_native::create_new_file(parent, &temporary) {
            Ok(file) => return Ok(windows_native::HandleDeleteGuard::new(file)),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(error.into()),
        }
    }
    anyhow::bail!("failed to allocate a unique artifact temporary file")
}

#[cfg(windows)]
fn sync_private_directory(_directory: &File) -> Result<()> {
    // Windows does not support fsync on directory handles; the replacement itself is issued
    // through the capability directory handle and the file content is flushed before rename.
    Ok(())
}

#[cfg(windows)]
#[path = "../../private_files/windows_stream_publication.rs"]
mod windows_stream_publication;
#[cfg(windows)]
pub use windows_stream_publication::{
    PreparedWindowsImmutableStream, PublishedWindowsImmutableStream,
};

#[cfg(windows)]
mod windows_native {
    use super::*;
    use std::ffi::c_void;
    use std::mem::size_of;
    use std::os::windows::ffi::{OsStrExt, OsStringExt};
    use std::os::windows::fs::OpenOptionsExt;
    use std::os::windows::io::{AsRawHandle, FromRawHandle};
    use windows_sys::Wdk::Foundation::OBJECT_ATTRIBUTES;
    use windows_sys::Wdk::Storage::FileSystem::{
        FILE_BOTH_DIR_INFORMATION, FILE_CREATE, FILE_DIRECTORY_FILE, FILE_NON_DIRECTORY_FILE,
        FILE_OPEN, FILE_OPEN_REPARSE_POINT, FILE_RENAME_INFORMATION, FILE_RENAME_POSIX_SEMANTICS,
        FILE_RENAME_REPLACE_IF_EXISTS, FILE_SYNCHRONOUS_IO_NONALERT, FileBothDirectoryInformation,
        FileRenameInformation, FileRenameInformationEx, NtCreateFile, NtQueryDirectoryFile,
        NtSetInformationFile,
    };
    use windows_sys::Win32::Foundation::{
        ERROR_INVALID_FUNCTION, ERROR_INVALID_PARAMETER, ERROR_NOT_SUPPORTED, GENERIC_READ,
        GENERIC_WRITE, HANDLE, OBJ_CASE_INSENSITIVE, OBJ_DONT_REPARSE, RtlNtStatusToDosError,
        STATUS_INVALID_INFO_CLASS, STATUS_INVALID_PARAMETER, STATUS_NO_MORE_FILES,
        STATUS_NOT_SUPPORTED, UNICODE_STRING,
    };
    use windows_sys::Win32::Storage::FileSystem::{
        BY_HANDLE_FILE_INFORMATION, DELETE, FILE_APPEND_DATA, FILE_ATTRIBUTE_NORMAL,
        FILE_ATTRIBUTE_REPARSE_POINT, FILE_ATTRIBUTE_TAG_INFO, FILE_DISPOSITION_FLAG_DELETE,
        FILE_DISPOSITION_FLAG_IGNORE_READONLY_ATTRIBUTE, FILE_DISPOSITION_FLAG_POSIX_SEMANTICS,
        FILE_DISPOSITION_INFO, FILE_DISPOSITION_INFO_EX, FILE_FLAG_BACKUP_SEMANTICS,
        FILE_FLAG_OPEN_REPARSE_POINT, FILE_LIST_DIRECTORY, FILE_READ_ATTRIBUTES, FILE_SHARE_DELETE,
        FILE_SHARE_READ, FILE_SHARE_WRITE, FileAttributeTagInfo, FileDispositionInfo,
        FileDispositionInfoEx, GetDriveTypeW, GetFileInformationByHandle,
        GetFileInformationByHandleEx, SYNCHRONIZE, SetFileInformationByHandle,
    };
    use windows_sys::Win32::System::IO::IO_STATUS_BLOCK;

    const TRAVERSE_ACCESS: u32 = FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES | SYNCHRONIZE;
    const DIRECTORY_ACCESS: u32 = FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES | SYNCHRONIZE;
    const SHARE_ALL: u32 = FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE;

    pub(super) fn validate_single_component(name: &OsStr) -> Result<()> {
        let encoded: Vec<u16> = name.encode_wide().collect();
        anyhow::ensure!(!encoded.is_empty(), "artifact path component is empty");
        anyhow::ensure!(
            encoded.len() <= (u16::MAX as usize / size_of::<u16>()),
            "artifact path component is too long"
        );
        anyhow::ensure!(
            !encoded.iter().any(|unit| {
                *unit < 32
                    || [
                        b'/' as u16,
                        b'\\' as u16,
                        b':' as u16,
                        b'<' as u16,
                        b'>' as u16,
                        b'"' as u16,
                        b'|' as u16,
                        b'?' as u16,
                        b'*' as u16,
                    ]
                    .contains(unit)
            }),
            "artifact path component contains a forbidden Windows character"
        );
        anyhow::ensure!(
            name != "." && name != "..",
            "artifact path component is relative"
        );
        let text = name.to_string_lossy();
        anyhow::ensure!(
            !text.ends_with('.') && !text.ends_with(' '),
            "artifact path component has a forbidden Windows suffix"
        );
        let stem = text
            .split('.')
            .next()
            .unwrap_or_default()
            .to_ascii_uppercase();
        let reserved = matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
            || stem.strip_prefix("COM").is_some_and(|suffix| {
                matches!(suffix, "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9")
            })
            || stem.strip_prefix("LPT").is_some_and(|suffix| {
                matches!(suffix, "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9")
            });
        anyhow::ensure!(
            !reserved,
            "artifact path component is a reserved Windows name"
        );
        Ok(())
    }

    pub(super) fn open_absolute_directory(path: &Path) -> Result<File> {
        let mut options = std::fs::OpenOptions::new();
        options
            .access_mode(TRAVERSE_ACCESS)
            .share_mode(SHARE_ALL)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT);
        let file = options.open(path).with_context(|| {
            format!("failed to open artifact filesystem root {}", path.display())
        })?;
        ensure_not_reparse_point(&file)?;
        Ok(file)
    }

    pub(super) fn is_fixed_drive(root: &Path) -> bool {
        const DRIVE_FIXED: u32 = 3;
        let root: Vec<u16> = root
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        // SAFETY: this is a live, NUL-terminated drive-root path.
        unsafe { GetDriveTypeW(root.as_ptr()) == DRIVE_FIXED }
    }

    pub(super) fn open_or_create_directory(
        parent: &File,
        name: &OsStr,
        create_missing: bool,
    ) -> std::io::Result<(File, bool)> {
        validate_single_component(name).map_err(std::io::Error::other)?;
        let existing_access = TRAVERSE_ACCESS;
        match nt_create_relative(
            parent,
            name,
            existing_access,
            FILE_OPEN,
            FILE_DIRECTORY_FILE | FILE_SYNCHRONOUS_IO_NONALERT | FILE_OPEN_REPARSE_POINT,
        ) {
            Ok(file) => {
                ensure_not_reparse_point(&file)?;
                Ok((file, false))
            }
            Err(error) if create_missing && error.kind() == std::io::ErrorKind::NotFound => {
                match nt_create_relative(
                    parent,
                    name,
                    DIRECTORY_ACCESS | DELETE,
                    FILE_CREATE,
                    FILE_DIRECTORY_FILE | FILE_SYNCHRONOUS_IO_NONALERT | FILE_OPEN_REPARSE_POINT,
                ) {
                    Ok(file) => Ok((file, true)),
                    Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                        let file = nt_create_relative(
                            parent,
                            name,
                            existing_access,
                            FILE_OPEN,
                            FILE_DIRECTORY_FILE
                                | FILE_SYNCHRONOUS_IO_NONALERT
                                | FILE_OPEN_REPARSE_POINT,
                        )?;
                        ensure_not_reparse_point(&file)?;
                        Ok((file, false))
                    }
                    Err(error) => Err(error),
                }
            }
            Err(error) => Err(error),
        }
    }

    pub(super) fn open_directory_without_reparse(
        root: &File,
        components: &[OsString],
    ) -> std::io::Result<File> {
        let mut relative = OsString::new();
        for component in components {
            validate_single_component(component).map_err(std::io::Error::other)?;
            if !relative.is_empty() {
                relative.push(r"\");
            }
            relative.push(component);
        }
        if relative.is_empty() {
            return Err(std::io::Error::other("artifact directory path is empty"));
        }
        // The object attribute fails on an intermediate reparse point.
        // Also inspect the returned handle because the final leaf is opened
        // with FILE_OPEN_REPARSE_POINT.
        let directory = nt_create_relative_with_attributes(
            root,
            &relative,
            TRAVERSE_ACCESS,
            FILE_OPEN,
            FILE_DIRECTORY_FILE | FILE_SYNCHRONOUS_IO_NONALERT | FILE_OPEN_REPARSE_POINT,
            SHARE_ALL,
            OBJ_CASE_INSENSITIVE | OBJ_DONT_REPARSE,
        )?;
        ensure_not_reparse_point(&directory)?;
        Ok(directory)
    }

    pub(super) fn open_directory_for_deletion(
        parent: &File,
        name: &OsStr,
    ) -> std::io::Result<File> {
        validate_single_component(name).map_err(std::io::Error::other)?;
        let file = nt_create_relative(
            parent,
            name,
            TRAVERSE_ACCESS | DELETE,
            FILE_OPEN,
            FILE_DIRECTORY_FILE | FILE_SYNCHRONOUS_IO_NONALERT | FILE_OPEN_REPARSE_POINT,
        )?;
        ensure_not_reparse_point(&file)?;
        Ok(file)
    }

    pub(super) fn create_new_file(parent: &File, name: &OsStr) -> std::io::Result<File> {
        validate_single_component(name).map_err(std::io::Error::other)?;
        nt_create_relative(
            parent,
            name,
            GENERIC_READ | GENERIC_WRITE | DELETE | SYNCHRONIZE,
            FILE_CREATE,
            FILE_NON_DIRECTORY_FILE | FILE_SYNCHRONOUS_IO_NONALERT | FILE_OPEN_REPARSE_POINT,
        )
    }

    pub(super) fn open_or_create_append_file(
        parent: &File,
        name: &OsStr,
    ) -> std::io::Result<(File, bool)> {
        validate_single_component(name).map_err(std::io::Error::other)?;
        let access = FILE_APPEND_DATA | FILE_READ_ATTRIBUTES | SYNCHRONIZE;
        let options =
            FILE_NON_DIRECTORY_FILE | FILE_SYNCHRONOUS_IO_NONALERT | FILE_OPEN_REPARSE_POINT;
        let (file, created) = match nt_create_relative(parent, name, access, FILE_OPEN, options) {
            Ok(file) => (file, false),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                match nt_create_relative(parent, name, access, FILE_CREATE, options) {
                    Ok(file) => (file, true),
                    Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => (
                        nt_create_relative(parent, name, access, FILE_OPEN, options)?,
                        false,
                    ),
                    Err(error) => return Err(error),
                }
            }
            Err(error) => return Err(error),
        };
        ensure_not_reparse_point(&file)?;
        if !file.metadata()?.is_file() {
            return Err(std::io::Error::other(
                "private append target is not a regular file",
            ));
        }
        Ok((file, created))
    }

    pub(super) fn directory_names(parent: &File) -> Result<Vec<OsString>> {
        directory_names_bounded(parent, usize::MAX)
    }

    pub(super) fn directory_names_bounded(parent: &File, limit: usize) -> Result<Vec<OsString>> {
        let mut names = Vec::new();
        let mut restart = true;
        loop {
            let mut storage = vec![0usize; 8192];
            let byte_len = u32::try_from(storage.len() * size_of::<usize>())
                .expect("directory query buffer length fits u32");
            let mut io_status = IO_STATUS_BLOCK::default();
            let status = unsafe {
                NtQueryDirectoryFile(
                    parent.as_raw_handle() as HANDLE,
                    std::ptr::null_mut(),
                    None,
                    std::ptr::null(),
                    &mut io_status,
                    storage.as_mut_ptr().cast(),
                    byte_len,
                    FileBothDirectoryInformation,
                    false,
                    std::ptr::null(),
                    restart,
                )
            };
            restart = false;
            if status == STATUS_NO_MORE_FILES {
                break;
            }
            if status < 0 {
                return Err(std::io::Error::from_raw_os_error(unsafe {
                    RtlNtStatusToDosError(status)
                } as i32)
                .into());
            }
            let used = io_status.Information;
            if used == 0 {
                break;
            }
            let mut offset = 0usize;
            loop {
                anyhow::ensure!(
                    offset + size_of::<FILE_BOTH_DIR_INFORMATION>() <= used,
                    "Windows directory query returned a truncated entry"
                );
                let info = unsafe {
                    &*storage
                        .as_ptr()
                        .cast::<u8>()
                        .add(offset)
                        .cast::<FILE_BOTH_DIR_INFORMATION>()
                };
                let name_len = usize::try_from(info.FileNameLength)? / size_of::<u16>();
                let name = unsafe {
                    std::slice::from_raw_parts(
                        std::ptr::addr_of!(info.FileName).cast::<u16>(),
                        name_len,
                    )
                };
                let name = OsString::from_wide(name);
                if name != OsStr::new(".") && name != OsStr::new("..") {
                    names.push(name);
                    if names.len() >= limit {
                        return Ok(names);
                    }
                }
                if info.NextEntryOffset == 0 {
                    break;
                }
                offset = offset
                    .checked_add(usize::try_from(info.NextEntryOffset)?)
                    .context("Windows directory entry offset overflow")?;
                anyhow::ensure!(offset < used, "Windows directory entry offset is invalid");
            }
        }

        Ok(names)
    }

    pub(super) fn open_file_leaf(parent: &File, name: &OsStr) -> std::io::Result<File> {
        validate_single_component(name).map_err(std::io::Error::other)?;
        nt_create_relative(
            parent,
            name,
            GENERIC_READ | SYNCHRONIZE,
            FILE_OPEN,
            FILE_NON_DIRECTORY_FILE | FILE_SYNCHRONOUS_IO_NONALERT | FILE_OPEN_REPARSE_POINT,
        )
    }

    pub(super) fn open_regular_file(parent: &File, name: &OsStr) -> std::io::Result<File> {
        let file = open_file_leaf(parent, name)?;
        ensure_not_reparse_point(&file)?;
        if !file.metadata()?.is_file() {
            return Err(std::io::Error::other("target is not a regular file"));
        }
        Ok(file)
    }

    pub(super) fn open_pinned_directory(parent: &File, name: &OsStr) -> std::io::Result<File> {
        validate_single_component(name).map_err(std::io::Error::other)?;
        let file = nt_create_relative_with_share(
            parent,
            name,
            TRAVERSE_ACCESS,
            FILE_OPEN,
            FILE_DIRECTORY_FILE | FILE_SYNCHRONOUS_IO_NONALERT | FILE_OPEN_REPARSE_POINT,
            FILE_SHARE_READ | FILE_SHARE_WRITE,
        )?;
        ensure_not_reparse_point(&file)?;
        Ok(file)
    }

    pub(super) fn open_pinned_regular(parent: &File, name: &OsStr) -> std::io::Result<File> {
        validate_single_component(name).map_err(std::io::Error::other)?;
        let file = nt_create_relative_with_share(
            parent,
            name,
            GENERIC_READ | SYNCHRONIZE,
            FILE_OPEN,
            FILE_NON_DIRECTORY_FILE | FILE_SYNCHRONOUS_IO_NONALERT | FILE_OPEN_REPARSE_POINT,
            FILE_SHARE_READ,
        )?;
        ensure_not_reparse_point(&file)?;
        Ok(file)
    }

    pub(super) fn open_read_write_file(
        parent: &File,
        name: &OsStr,
        create_new: bool,
    ) -> std::io::Result<File> {
        use windows_sys::Win32::Storage::FileSystem::{
            BY_HANDLE_FILE_INFORMATION, GetFileInformationByHandle,
        };
        validate_single_component(name).map_err(std::io::Error::other)?;
        let file = if create_new {
            self::create_new_file(parent, name)?
        } else {
            nt_create_relative(
                parent,
                name,
                GENERIC_READ | GENERIC_WRITE | SYNCHRONIZE,
                FILE_OPEN,
                FILE_NON_DIRECTORY_FILE | FILE_SYNCHRONOUS_IO_NONALERT | FILE_OPEN_REPARSE_POINT,
            )?
        };
        ensure_not_reparse_point(&file)?;
        if !file.metadata()?.is_file() {
            return Err(std::io::Error::other("update target is not a regular file"));
        }
        // SAFETY: the POD output is initialized and the owned file handle remains live.
        let mut information: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
        // SAFETY: the output points to a correctly sized live structure.
        if unsafe { GetFileInformationByHandle(file.as_raw_handle() as HANDLE, &mut information) }
            == 0
        {
            return Err(std::io::Error::last_os_error());
        }
        if information.nNumberOfLinks != 1 {
            return Err(std::io::Error::other(
                "update target must not have hard links",
            ));
        }
        Ok(file)
    }

    pub(super) fn open_entry(
        parent: &File,
        name: &OsStr,
        for_rename: bool,
    ) -> std::io::Result<File> {
        validate_single_component(name).map_err(std::io::Error::other)?;
        let file = nt_create_relative(
            parent,
            name,
            FILE_READ_ATTRIBUTES | SYNCHRONIZE | if for_rename { DELETE } else { 0 },
            FILE_OPEN,
            FILE_SYNCHRONOUS_IO_NONALERT | FILE_OPEN_REPARSE_POINT,
        )?;
        let metadata = file.metadata()?;
        if !metadata.is_file() && !metadata.is_dir() && !metadata.file_type().is_symlink() {
            return Err(std::io::Error::other(
                "entry must be a file, directory, or link",
            ));
        }
        Ok(file)
    }

    pub(super) fn handle_identity(file: &File) -> std::io::Result<(u64, u64)> {
        let mut information: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
        // SAFETY: `information` is a writable POD result and `file` owns a live handle.
        if unsafe { GetFileInformationByHandle(file.as_raw_handle() as HANDLE, &mut information) }
            == 0
        {
            return Err(std::io::Error::last_os_error());
        }
        let file_index =
            (u64::from(information.nFileIndexHigh) << 32) | u64::from(information.nFileIndexLow);
        Ok((u64::from(information.dwVolumeSerialNumber), file_index))
    }

    pub(super) fn rename_entry_no_replace(
        parent: &File,
        source: &OsStr,
        target: &OsStr,
    ) -> std::io::Result<()> {
        rename_entry_to_no_replace(parent, source, parent, target)
    }

    pub(super) fn rename_entry_to_no_replace(
        parent: &File,
        source: &OsStr,
        target_parent: &File,
        target: &OsStr,
    ) -> std::io::Result<()> {
        let file = open_entry(parent, source, true)?;
        rename_handle_relative_with_replace(&file, target_parent, target, false)
    }

    pub(super) fn remove_regular_file(parent: &File, name: &OsStr) -> std::io::Result<()> {
        remove_regular_file_bound(parent, name, None)
    }
    pub(super) fn remove_regular_file_if_identity(
        parent: &File,
        name: &OsStr,
        expected: (u64, u64),
    ) -> std::io::Result<()> {
        remove_regular_file_bound(parent, name, Some(expected))
    }
    fn remove_regular_file_bound(
        parent: &File,
        name: &OsStr,
        expected: Option<(u64, u64)>,
    ) -> std::io::Result<()> {
        validate_single_component(name).map_err(std::io::Error::other)?;
        let file = nt_create_relative(
            parent,
            name,
            DELETE | FILE_READ_ATTRIBUTES | SYNCHRONIZE,
            FILE_OPEN,
            FILE_NON_DIRECTORY_FILE | FILE_SYNCHRONOUS_IO_NONALERT | FILE_OPEN_REPARSE_POINT,
        )?;
        ensure_not_reparse_point(&file)?;
        if !file.metadata()?.is_file() {
            return Err(std::io::Error::other(
                "removal target is not a regular file",
            ));
        }
        if let Some(expected) = expected {
            if handle_identity(&file)? != expected {
                return Err(std::io::Error::other(
                    "owned removal entry identity changed",
                ));
            }
            let mut information: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
            if unsafe { GetFileInformationByHandle(file.as_raw_handle().cast(), &mut information) }
                == 0
            {
                return Err(std::io::Error::last_os_error());
            }
            if information.nNumberOfLinks != 1 {
                return Err(std::io::Error::other(
                    "owned removal entry is not single-link",
                ));
            }
        }
        remove_entry_handle(&file)
    }

    pub(super) fn remove_entry_handle(file: &File) -> std::io::Result<()> {
        let extended = FILE_DISPOSITION_INFO_EX {
            Flags: FILE_DISPOSITION_FLAG_DELETE | FILE_DISPOSITION_FLAG_POSIX_SEMANTICS,
        };
        // SAFETY: file owns the validated leaf handle and extended is a correctly sized buffer.
        if unsafe {
            SetFileInformationByHandle(
                file.as_raw_handle() as HANDLE,
                FileDispositionInfoEx,
                (&extended as *const FILE_DISPOSITION_INFO_EX).cast(),
                size_of::<FILE_DISPOSITION_INFO_EX>() as u32,
            )
        } != 0
        {
            return Ok(());
        }
        let error = std::io::Error::last_os_error();
        if !matches!(
            error.raw_os_error().map(|code| code as u32),
            Some(ERROR_INVALID_FUNCTION | ERROR_INVALID_PARAMETER | ERROR_NOT_SUPPORTED)
        ) {
            return Err(error);
        }
        // Only unsupported extended semantics fall back; access and readonly errors remain errors.
        let basic = FILE_DISPOSITION_INFO { DeleteFile: true };
        // SAFETY: file owns the validated leaf handle and basic is a correctly sized buffer.
        if unsafe {
            SetFileInformationByHandle(
                file.as_raw_handle() as HANDLE,
                FileDispositionInfo,
                (&basic as *const FILE_DISPOSITION_INFO).cast(),
                size_of::<FILE_DISPOSITION_INFO>() as u32,
            )
        } == 0
        {
            return Err(std::io::Error::last_os_error());
        }
        Ok(())
    }

    pub(super) fn nt_create_relative(
        parent: &File,
        name: &OsStr,
        access: u32,
        disposition: u32,
        options: u32,
    ) -> std::io::Result<File> {
        nt_create_relative_with_share(parent, name, access, disposition, options, SHARE_ALL)
    }

    pub(super) fn open_same_directory_no_delete_share(parent: &File) -> std::io::Result<File> {
        // An empty NT object name reopens RootDirectory itself. A dot is a
        // Win32 path component, not a valid native relative directory reopen.
        let file = nt_create_relative_with_share(
            parent,
            OsStr::new(""),
            TRAVERSE_ACCESS,
            FILE_OPEN,
            FILE_DIRECTORY_FILE | FILE_SYNCHRONOUS_IO_NONALERT | FILE_OPEN_REPARSE_POINT,
            FILE_SHARE_READ | FILE_SHARE_WRITE,
        )?;
        ensure_not_reparse_point(&file)?;
        Ok(file)
    }

    pub(super) fn pin_sqlite_file(parent: &File, name: &OsStr) -> std::io::Result<(File, bool)> {
        validate_single_component(name).map_err(std::io::Error::other)?;
        let options =
            FILE_NON_DIRECTORY_FILE | FILE_SYNCHRONOUS_IO_NONALERT | FILE_OPEN_REPARSE_POINT;
        let sharing = FILE_SHARE_READ | FILE_SHARE_WRITE;
        let fresh = nt_create_relative_with_share(
            parent,
            name,
            GENERIC_READ | GENERIC_WRITE | SYNCHRONIZE,
            FILE_CREATE,
            options,
            sharing,
        );
        let (file, created) = match fresh {
            Ok(file) => (file, true),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => (
                nt_create_relative_with_share(
                    parent,
                    name,
                    GENERIC_READ | GENERIC_WRITE | SYNCHRONIZE,
                    FILE_OPEN,
                    options,
                    sharing,
                )?,
                false,
            ),
            Err(error) => return Err(error),
        };
        ensure_not_reparse_point(&file)?;
        if !file.metadata()?.is_file() {
            return Err(std::io::Error::other("SQLite target is not a regular file"));
        }
        Ok((file, created))
    }

    fn nt_create_relative_with_share(
        parent: &File,
        name: &OsStr,
        access: u32,
        disposition: u32,
        options: u32,
        sharing: u32,
    ) -> std::io::Result<File> {
        nt_create_relative_with_attributes(
            parent,
            name,
            access,
            disposition,
            options,
            sharing,
            OBJ_CASE_INSENSITIVE,
        )
    }

    fn nt_create_relative_with_attributes(
        parent: &File,
        name: &OsStr,
        access: u32,
        disposition: u32,
        options: u32,
        sharing: u32,
        object_attributes: u32,
    ) -> std::io::Result<File> {
        let mut name: Vec<u16> = name.encode_wide().collect();
        let byte_len = name
            .len()
            .checked_mul(size_of::<u16>())
            .and_then(|length| u16::try_from(length).ok())
            .ok_or_else(|| {
                std::io::Error::new(
                    std::io::ErrorKind::InvalidInput,
                    "Windows component is too long",
                )
            })?;
        let unicode = UNICODE_STRING {
            Length: byte_len,
            MaximumLength: byte_len,
            Buffer: name.as_mut_ptr(),
        };
        let attributes = OBJECT_ATTRIBUTES {
            Length: size_of::<OBJECT_ATTRIBUTES>() as u32,
            RootDirectory: parent.as_raw_handle() as HANDLE,
            ObjectName: &unicode,
            Attributes: object_attributes,
            SecurityDescriptor: std::ptr::null(),
            SecurityQualityOfService: std::ptr::null(),
        };
        let mut handle: HANDLE = std::ptr::null_mut();
        let mut io_status = IO_STATUS_BLOCK::default();
        let status = unsafe {
            NtCreateFile(
                &mut handle,
                access,
                &attributes,
                &mut io_status,
                std::ptr::null(),
                FILE_ATTRIBUTE_NORMAL,
                sharing,
                disposition,
                options,
                std::ptr::null(),
                0,
            )
        };
        if status < 0 {
            return Err(std::io::Error::from_raw_os_error(
                unsafe { RtlNtStatusToDosError(status) } as i32,
            ));
        }
        if handle.is_null() {
            return Err(std::io::Error::other("NtCreateFile returned a null handle"));
        }
        Ok(unsafe { File::from_raw_handle(handle) })
    }

    fn ensure_not_reparse_point(file: &File) -> std::io::Result<()> {
        let mut info = FILE_ATTRIBUTE_TAG_INFO::default();
        if unsafe {
            GetFileInformationByHandleEx(
                file.as_raw_handle() as HANDLE,
                FileAttributeTagInfo,
                (&mut info as *mut FILE_ATTRIBUTE_TAG_INFO).cast(),
                size_of::<FILE_ATTRIBUTE_TAG_INFO>() as u32,
            )
        } == 0
        {
            return Err(std::io::Error::last_os_error());
        }
        if info.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "artifact directory component is a reparse point",
            ));
        }
        Ok(())
    }

    pub(super) fn rename_handle_relative(
        source: &File,
        target_parent: &File,
        target_name: &OsStr,
    ) -> std::io::Result<()> {
        rename_handle_relative_with_replace(source, target_parent, target_name, true)
    }

    pub(super) fn replace_with_contention_retry(
        source: &File,
        target_parent: &File,
        target_name: &OsStr,
    ) -> std::io::Result<()> {
        use windows_sys::Win32::Foundation::{
            ERROR_ACCESS_DENIED, ERROR_LOCK_VIOLATION, ERROR_SHARING_VIOLATION,
        };
        let mut result =
            rename_handle_relative_with_replace(source, target_parent, target_name, true);
        // A Windows reader or filter can temporarily prevent replacing the destination.
        // Retry only rejected rename calls on the same flushed file and held directory.
        for delay_ms in [10, 20, 40, 80, 160] {
            let retryable = result
                .as_ref()
                .err()
                .and_then(std::io::Error::raw_os_error)
                .is_some_and(|code| {
                    [
                        ERROR_SHARING_VIOLATION,
                        ERROR_LOCK_VIOLATION,
                        ERROR_ACCESS_DENIED,
                    ]
                    .contains(&(code as u32))
                });
            if !retryable {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(delay_ms));
            result = rename_handle_relative_with_replace(source, target_parent, target_name, true);
        }
        result
    }

    pub(super) fn rename_handle_relative_with_replace(
        source: &File,
        target_parent: &File,
        target_name: &OsStr,
        replace: bool,
    ) -> std::io::Result<()> {
        validate_single_component(target_name).map_err(std::io::Error::other)?;
        let name: Vec<u16> = target_name.encode_wide().collect();
        let name_bytes = name
            .len()
            .checked_mul(size_of::<u16>())
            .ok_or_else(|| std::io::Error::other("rename buffer overflow"))?;
        let byte_len = size_of::<FILE_RENAME_INFORMATION>()
            .checked_add(name_bytes)
            .ok_or_else(|| std::io::Error::other("rename buffer overflow"))?;
        let byte_len = u32::try_from(byte_len)
            .map_err(|_| std::io::Error::other("rename buffer is too large"))?;
        let words = (byte_len as usize).div_ceil(size_of::<usize>());
        let mut storage = vec![0usize; words];
        let info = storage.as_mut_ptr().cast::<FILE_RENAME_INFORMATION>();
        unsafe {
            (*info).Anonymous.Flags = (if replace {
                FILE_RENAME_REPLACE_IF_EXISTS
            } else {
                0
            }) | FILE_RENAME_POSIX_SEMANTICS;
            (*info).RootDirectory = target_parent.as_raw_handle() as HANDLE;
            (*info).FileNameLength = u32::try_from(name_bytes)
                .map_err(|_| std::io::Error::other("rename name is too long"))?;
            std::ptr::copy_nonoverlapping(
                name.as_ptr(),
                std::ptr::addr_of_mut!((*info).FileName).cast::<u16>(),
                name.len(),
            );
            std::ptr::addr_of_mut!((*info).FileName)
                .cast::<u16>()
                .add(name.len())
                .write(0);
        }
        let mut io_status = IO_STATUS_BLOCK::default();
        let mut status = unsafe {
            NtSetInformationFile(
                source.as_raw_handle() as HANDLE,
                &mut io_status,
                info.cast::<c_void>(),
                byte_len,
                FileRenameInformationEx,
            )
        };
        if matches!(
            status,
            STATUS_INVALID_INFO_CLASS | STATUS_INVALID_PARAMETER | STATUS_NOT_SUPPORTED
        ) {
            // Older filesystems retain legacy behavior; never bypass an access-denied result.
            unsafe {
                (*info).Anonymous.Flags = 0;
                (*info).Anonymous.ReplaceIfExists = replace;
                status = NtSetInformationFile(
                    source.as_raw_handle() as HANDLE,
                    &mut io_status,
                    info.cast::<c_void>(),
                    byte_len,
                    FileRenameInformation,
                );
            }
        }
        if status < 0 {
            return Err(std::io::Error::from_raw_os_error(
                unsafe { RtlNtStatusToDosError(status) } as i32,
            ));
        }
        Ok(())
    }

    pub(super) fn mark_handle_for_deletion(file: &File) -> std::io::Result<()> {
        let extended = FILE_DISPOSITION_INFO_EX {
            Flags: FILE_DISPOSITION_FLAG_DELETE
                | FILE_DISPOSITION_FLAG_POSIX_SEMANTICS
                | FILE_DISPOSITION_FLAG_IGNORE_READONLY_ATTRIBUTE,
        };
        if unsafe {
            SetFileInformationByHandle(
                file.as_raw_handle() as HANDLE,
                FileDispositionInfoEx,
                (&extended as *const FILE_DISPOSITION_INFO_EX).cast(),
                size_of::<FILE_DISPOSITION_INFO_EX>() as u32,
            )
        } != 0
        {
            return Ok(());
        }
        let basic = FILE_DISPOSITION_INFO { DeleteFile: true };
        if unsafe {
            SetFileInformationByHandle(
                file.as_raw_handle() as HANDLE,
                FileDispositionInfo,
                (&basic as *const FILE_DISPOSITION_INFO).cast(),
                size_of::<FILE_DISPOSITION_INFO>() as u32,
            )
        } == 0
        {
            return Err(std::io::Error::last_os_error());
        }
        Ok(())
    }

    pub(super) struct HandleDeleteGuard {
        file: Option<File>,
        armed: bool,
    }

    impl HandleDeleteGuard {
        pub(super) fn new(file: File) -> Self {
            Self {
                file: Some(file),
                armed: true,
            }
        }

        pub(super) fn file(&self) -> &File {
            self.file.as_ref().expect("guard always owns its file")
        }

        pub(super) fn file_mut(&mut self) -> &mut File {
            self.file.as_mut().expect("guard always owns its file")
        }

        pub(super) fn disarm(&mut self) {
            self.armed = false;
        }

        pub(super) fn into_file(mut self) -> File {
            self.armed = false;
            self.file.take().expect("guard always owns its file")
        }
    }

    impl Drop for HandleDeleteGuard {
        fn drop(&mut self) {
            if self.armed
                && let Some(file) = self.file.as_ref()
            {
                let _ = mark_handle_for_deletion(file);
            }
        }
    }
}

#[cfg(unix)]
struct TemporaryFileGuard {
    parent: File,
    name: Option<PathBuf>,
}

#[cfg(unix)]
impl Drop for TemporaryFileGuard {
    fn drop(&mut self) {
        if let Some(name) = self.name.take() {
            let _ = remove_file(&self.parent, &name);
        }
    }
}

#[cfg(test)]
#[path = "../../private_files/tests.rs"]
mod tests;

#[cfg(test)]
mod bounded_count_tests {
    use super::*;
    #[test]
    fn count_regular_files_is_bounded_and_does_not_retain_leaf_handles() {
        let root = tempfile::tempdir().unwrap();
        let private = PrivateDirectory::open_or_create(root.path()).unwrap();
        for n in 0..100 {
            private
                .atomic_replace(OsStr::new(&format!("receipt-{n}")), b"record")
                .unwrap();
        }
        assert_eq!(
            private
                .count_regular_files_bounded(
                    |name| name.to_string_lossy().starts_with("receipt-"),
                    80
                )
                .unwrap(),
            80
        );
        assert_eq!(
            private.count_regular_files_bounded(|_| true, 101).unwrap(),
            100
        );
    }
    #[cfg(unix)]
    #[test]
    fn count_regular_files_matching_symlink_fails_closed() {
        let root = tempfile::tempdir().unwrap();
        let private = PrivateDirectory::open_or_create(root.path()).unwrap();
        std::os::unix::fs::symlink("missing", root.path().join("receipt-bad")).unwrap();
        assert!(private.count_regular_files_bounded(|_| true, 100).is_err());
    }
    #[cfg(unix)]
    #[test]
    fn count_regular_files_under_low_descriptor_budget() {
        let root = tempfile::tempdir().unwrap();
        let private = PrivateDirectory::open_or_create(root.path()).unwrap();
        for n in 0..100 {
            private
                .atomic_replace(OsStr::new(&format!("r-{n}")), b"x")
                .unwrap();
        }
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "private_files::bounded_count_tests::count_low_descriptor_child",
                "--ignored",
            ])
            .env("KCODER_COUNT_TEST_ROOT", root.path())
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
    }
    #[cfg(unix)]
    #[test]
    #[ignore = "isolated child only"]
    fn count_low_descriptor_child() {
        let root = std::env::var_os("KCODER_COUNT_TEST_ROOT").unwrap();
        let private = PrivateDirectory::open_existing(Path::new(&root)).unwrap();
        let limit = libc::rlimit {
            rlim_cur: 32,
            rlim_max: 32,
        };
        assert_eq!(unsafe { libc::setrlimit(libc::RLIMIT_NOFILE, &limit) }, 0);
        assert_eq!(
            private.count_regular_files_bounded(|_| true, 101).unwrap(),
            100
        );
    }
}

#[cfg(test)]
#[path = "../../private_files/observed_publish_tests.rs"]
mod observed_publish_tests;
