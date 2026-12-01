//! Bounded extraction into one owned staging directory and no-replace publication.
//!
//! All filesystem changes are relative to held directory handles below the
//! staging root this run created. Only that staging directory is ever removed.

use super::{
    ArchiveFormat, ErrorCode, InstallError, InstallLimits, MANIFEST_NAME,
    archive_path::{self, EntryPath},
    has_io_kind,
};
use kcoder_config::PrivateDirectory;
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    ffi::OsStr,
    fs::File,
    io::{Read, Write},
};

const COPY_BUFFER_BYTES: usize = 64 * 1024;
const STAGING_ATTEMPTS: u32 = 8;
const FILE_TYPE_MASK: u32 = 0o170000;
const MODE_DIRECTORY: u32 = 0o040000;
const MODE_REGULAR: u32 = 0o100000;
const MODE_SYMLINK: u32 = 0o120000;

pub(super) struct Published {
    pub(super) manifest_sha256: String,
    pub(super) files: usize,
    pub(super) bytes: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Kind {
    File,
    Directory,
    Symlink,
}

impl Kind {
    fn manifest_name(self) -> &'static str {
        match self {
            Self::File => "file",
            Self::Directory => "dir",
            Self::Symlink => "symlink",
        }
    }
}

struct Entry {
    kind: Kind,
    size: u64,
    sha256: Option<String>,
    target: Option<String>,
    executable: bool,
}

fn unsafe_entry(message: &str) -> InstallError {
    InstallError::new(ErrorCode::ArchiveUnsafe, message)
}

fn limit(message: &str) -> InstallError {
    InstallError::new(ErrorCode::ArchiveLimit, message)
}

fn invalid_archive(message: &str) -> InstallError {
    InstallError::new(ErrorCode::ArchiveInvalid, message)
}

/// The staging tree and every fact recorded while creating it.
struct Tree<'a> {
    root: PrivateDirectory,
    limits: &'a InstallLimits,
    /// Keyed by the original `/`-joined path; iteration is the manifest order.
    entries: BTreeMap<String, Entry>,
    /// Case-folded path to original spelling, rejecting case-only collisions.
    folded: BTreeMap<String, String>,
    links: Vec<(Vec<String>, String)>,
    total_bytes: u64,
}

impl<'a> Tree<'a> {
    fn new(root: PrivateDirectory, limits: &'a InstallLimits) -> Self {
        Self {
            root,
            limits,
            entries: BTreeMap::new(),
            folded: BTreeMap::new(),
            links: Vec::new(),
            total_bytes: 0,
        }
    }

    fn kind_of(&self, path: &str) -> Option<(&str, Kind)> {
        let original = self.folded.get(&path.to_lowercase())?;
        Some((original.as_str(), self.entries.get(original)?.kind))
    }

    fn record(&mut self, path: String, entry: Entry) {
        self.folded.insert(path.to_lowercase(), path.clone());
        self.entries.insert(path, entry);
    }

    /// Reject a new leaf whose path, in any letter case, is already claimed.
    fn claim_leaf(&self, path: &str) -> Result<(), InstallError> {
        if self.kind_of(path).is_some() {
            return Err(unsafe_entry("duplicate or colliding path"));
        }
        if !path.contains('/') && path.eq_ignore_ascii_case(MANIFEST_NAME) {
            return Err(unsafe_entry("reserved manifest name"));
        }
        Ok(())
    }

    /// Open (creating as needed) the directory chain; never through a link or file.
    fn directory(&mut self, components: &[String]) -> Result<PrivateDirectory, InstallError> {
        let mut current = self
            .root
            .try_clone()
            .map_err(|error| InstallError::io_any("open staging directory", &error))?;
        let mut path = String::new();
        for name in components {
            if !path.is_empty() {
                path.push('/');
            }
            path.push_str(name);
            match self.kind_of(&path) {
                Some((original, Kind::Directory)) if original == path => {
                    current = current
                        .open_child(OsStr::new(name), false)
                        .map_err(|error| InstallError::io_any("open directory", &error))?;
                }
                Some(_) => return Err(unsafe_entry("path crosses a file, link or collision")),
                None => {
                    if !path.contains('/') && path.eq_ignore_ascii_case(MANIFEST_NAME) {
                        return Err(unsafe_entry("reserved manifest name"));
                    }
                    current = current
                        .create_child(OsStr::new(name))
                        .map_err(|error| InstallError::io_any("create directory", &error))?;
                    self.record(
                        path.clone(),
                        Entry {
                            kind: Kind::Directory,
                            size: 0,
                            sha256: None,
                            target: None,
                            executable: false,
                        },
                    );
                }
            }
        }
        Ok(current)
    }

    fn add_directory(&mut self, path: &EntryPath) -> Result<(), InstallError> {
        self.directory(&path.components).map(drop)
    }

    fn add_file(
        &mut self,
        path: &EntryPath,
        reader: &mut dyn Read,
        executable: bool,
        declared: u64,
    ) -> Result<(), InstallError> {
        if path.directory_hint {
            return Err(unsafe_entry("file entry has a directory name"));
        }
        if declared > self.limits.max_file_bytes {
            return Err(limit("file exceeds the per-file size limit"));
        }
        let joined = path.components.join("/");
        self.claim_leaf(&joined)?;
        let (parents, name) = path.components.split_at(path.components.len() - 1);
        let parent = self.directory(parents)?;
        let mut output = parent
            .open_read_write_file(OsStr::new(&name[0]), true)
            .map_err(|error| InstallError::io_any("create file", &error))?;
        let (size, sha256) = self.copy_contents(reader, &mut output)?;
        if size != declared {
            return Err(invalid_archive("entry size does not match its header"));
        }
        #[cfg(unix)]
        if executable {
            use std::os::unix::fs::PermissionsExt;
            // Only add execute bits; setuid, setgid and sticky are never applied.
            let mode = output
                .metadata()
                .map_err(|error| InstallError::io("inspect file", &error))?
                .permissions()
                .mode()
                & 0o777;
            output
                .set_permissions(std::fs::Permissions::from_mode(mode | 0o111))
                .map_err(|error| InstallError::io("set executable bit", &error))?;
        }
        output
            .sync_all()
            .map_err(|error| InstallError::io("sync file", &error))?;
        self.record(
            joined,
            Entry {
                kind: Kind::File,
                size,
                sha256: Some(sha256),
                target: None,
                executable: cfg!(unix) && executable,
            },
        );
        Ok(())
    }

    fn copy_contents(
        &mut self,
        reader: &mut dyn Read,
        output: &mut File,
    ) -> Result<(u64, String), InstallError> {
        let mut hasher = Sha256::new();
        let mut buffer = vec![0u8; COPY_BUFFER_BYTES];
        let mut size = 0u64;
        loop {
            let count = match reader.read(&mut buffer) {
                Ok(0) => break,
                Ok(count) => count,
                Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(_) => return Err(invalid_archive("entry data cannot be decoded")),
            };
            size += count as u64;
            if size > self.limits.max_file_bytes {
                return Err(limit("file exceeds the per-file size limit"));
            }
            self.total_bytes += count as u64;
            if self.total_bytes > self.limits.max_total_bytes {
                return Err(limit("archives exceed the total extracted size limit"));
            }
            hasher.update(&buffer[..count]);
            output
                .write_all(&buffer[..count])
                .map_err(|error| InstallError::io("write file", &error))?;
        }
        Ok((size, format!("{:x}", hasher.finalize())))
    }

    fn add_symlink(&mut self, path: &EntryPath, raw_target: &[u8]) -> Result<(), InstallError> {
        if !cfg!(unix) {
            return Err(unsafe_entry("links are not supported on this platform"));
        }
        if path.directory_hint {
            return Err(unsafe_entry("link entry has a directory name"));
        }
        let target = archive_path::validate_link_target(&path.components, raw_target, self.limits)?;
        let joined = path.components.join("/");
        self.claim_leaf(&joined)?;
        let (parents, name) = path.components.split_at(path.components.len() - 1);
        let parent = self.directory(parents)?;
        create_symlink(&parent, &name[0], &target)
            .map_err(|error| InstallError::io("create link", &error))?;
        self.links.push((path.components.clone(), target.clone()));
        self.record(
            joined,
            Entry {
                kind: Kind::Symlink,
                size: target.len() as u64,
                sha256: None,
                target: Some(target),
                executable: false,
            },
        );
        Ok(())
    }

    fn extract_zip(&mut self, archive: usize, file: &mut File) -> Result<(), InstallError> {
        let unreadable = format!("archive {} is not a readable ZIP", archive + 1);
        let opened = zip::ZipArchive::new(&mut *file);
        let mut zip = opened.map_err(|_| invalid_archive(&unreadable))?;
        if zip.len() > self.limits.max_entries_per_archive {
            let message = format!("archive {} has too many entries", archive + 1);
            return Err(limit(&message));
        }
        for index in 0..zip.len() {
            let entry = zip.by_index(index);
            let mut entry = entry.map_err(|_| invalid_archive(&unreadable))?;
            let name = archive_path::display_name(entry.name_raw());
            self.zip_entry(&mut entry)
                .map_err(|error| error.at(archive, &name))?;
        }
        Ok(())
    }

    fn zip_entry(&mut self, entry: &mut zip::read::ZipFile<'_>) -> Result<(), InstallError> {
        let raw = entry.name_raw().to_vec();
        let Some(path) = archive_path::parse_entry_path(&raw, self.limits)? else {
            return Ok(());
        };
        let mode = entry.unix_mode().unwrap_or(0);
        let file_type = mode & FILE_TYPE_MASK;
        if entry.is_dir() {
            if file_type != 0 && file_type != MODE_DIRECTORY {
                return Err(unsafe_entry("special ZIP entry"));
            }
            return self.add_directory(&path);
        }
        match file_type {
            MODE_SYMLINK => {
                let mut target = Vec::new();
                let budget = self.limits.max_link_bytes as u64 + 1;
                entry
                    .by_ref()
                    .take(budget)
                    .read_to_end(&mut target)
                    .map_err(|_| invalid_archive("link target cannot be decoded"))?;
                self.add_symlink(&path, &target)
            }
            0 | MODE_REGULAR => {
                let declared = entry.size();
                self.add_file(&path, entry, mode & 0o111 != 0, declared)
            }
            _ => Err(unsafe_entry("special ZIP entry")),
        }
    }

    fn extract_tar_gz(&mut self, archive: usize, file: &mut File) -> Result<(), InstallError> {
        let unreadable = format!("archive {} is not a readable tar.gz", archive + 1);
        let mut tar = tar::Archive::new(flate2::read::GzDecoder::new(&mut *file));
        let entries = tar.entries().map_err(|_| invalid_archive(&unreadable))?;
        let mut count = 0usize;
        for entry in entries {
            let mut entry = entry.map_err(|_| invalid_archive(&unreadable))?;
            count += 1;
            if count > self.limits.max_entries_per_archive {
                let message = format!("archive {} has too many entries", archive + 1);
                return Err(limit(&message));
            }
            let raw = entry.path_bytes().into_owned();
            let name = archive_path::display_name(&raw);
            self.tar_entry(&mut entry, &raw)
                .map_err(|error| error.at(archive, &name))?;
        }
        Ok(())
    }

    fn tar_entry<R: Read>(
        &mut self,
        entry: &mut tar::Entry<'_, R>,
        raw: &[u8],
    ) -> Result<(), InstallError> {
        let kind = entry.header().entry_type();
        if kind.is_pax_global_extensions() {
            return Ok(());
        }
        let Some(path) = archive_path::parse_entry_path(raw, self.limits)? else {
            return Ok(());
        };
        if kind.is_dir() {
            self.add_directory(&path)
        } else if kind.is_file() {
            let mode = entry
                .header()
                .mode()
                .map_err(|_| invalid_archive("entry mode cannot be decoded"))?;
            let declared = entry.size();
            self.add_file(&path, entry, mode & 0o111 != 0, declared)
        } else if kind.is_symlink() {
            let target = entry
                .link_name_bytes()
                .ok_or_else(|| invalid_archive("link entry has no target"))?
                .into_owned();
            self.add_symlink(&path, &target)
        } else if kind.is_hard_link() {
            Err(unsafe_entry("hard links are not allowed"))
        } else {
            Err(unsafe_entry(
                "devices, FIFOs and other special entries are not allowed",
            ))
        }
    }

    /// A link may not resolve through another link before its final component:
    /// lexical `..` would then disagree with the operating system's resolution.
    fn verify_links(&self) -> Result<(), InstallError> {
        for (link, target) in &self.links {
            let mut resolved = link[..link.len() - 1].to_vec();
            let parts = target.split('/').collect::<Vec<_>>();
            for (index, part) in parts.iter().enumerate() {
                match *part {
                    "." => {}
                    ".." => {
                        resolved.pop();
                    }
                    name => {
                        resolved.push(name.to_owned());
                        let intermediate = index + 1 < parts.len();
                        let through = self.kind_of(&resolved.join("/"));
                        if intermediate && matches!(through, Some((_, Kind::Symlink))) {
                            let message = format!(
                                "link \"{}\" resolves through another link",
                                archive_path::display_name(link.join("/").as_bytes())
                            );
                            return Err(unsafe_entry(&message));
                        }
                    }
                }
            }
        }
        Ok(())
    }

    /// The declared binary must be a regular file recorded and present on disk.
    fn verify_binary(&self, binary: &str) -> Result<(), InstallError> {
        let missing = || {
            InstallError::new(
                ErrorCode::BinaryMissing,
                "the runtime binary was not extracted as a regular file",
            )
        };
        if !matches!(self.entries.get(binary), Some(entry) if entry.kind == Kind::File) {
            return Err(missing());
        }
        let components = binary.split('/').collect::<Vec<_>>();
        let (parents, name) = components.split_at(components.len() - 1);
        let mut directory = self.root.try_clone().map_err(|_| missing())?;
        for parent in parents {
            directory = directory
                .open_child(OsStr::new(parent), false)
                .map_err(|_| missing())?;
        }
        let handle = directory
            .open_entry_handle(OsStr::new(name[0]))
            .map_err(|_| missing())?;
        let metadata = handle.metadata();
        if !metadata.is_file() || metadata.file_type().is_symlink() {
            return Err(missing());
        }
        Ok(())
    }

    fn write_manifest(&self) -> Result<Published, InstallError> {
        let files = self
            .entries
            .iter()
            .map(|(path, entry)| ManifestFile {
                path,
                kind: entry.kind.manifest_name(),
                size: entry.size,
                sha256: entry.sha256.as_deref(),
                target: entry.target.as_deref(),
                executable: (entry.kind == Kind::File).then_some(entry.executable),
            })
            .collect::<Vec<_>>();
        let mut bytes = serde_json::to_vec(&ManifestDocument { version: 1, files })
            .map_err(|_| InstallError::new(ErrorCode::Io, "manifest cannot be encoded"))?;
        bytes.push(b'\n');
        let mut file = self
            .root
            .open_read_write_file(OsStr::new(MANIFEST_NAME), true)
            .map_err(|error| InstallError::io_any("create manifest", &error))?;
        file.write_all(&bytes)
            .and_then(|()| file.sync_all())
            .map_err(|error| InstallError::io("write manifest", &error))?;
        let (mut files, mut total) = (0usize, 0u64);
        for entry in self.entries.values() {
            if entry.kind == Kind::File {
                files += 1;
                total += entry.size;
            }
        }
        Ok(Published {
            manifest_sha256: format!("{:x}", Sha256::digest(&bytes)),
            files,
            bytes: total,
        })
    }

    /// Flush every created directory's entries, then the staging root itself.
    fn sync_directories(&self) -> Result<(), InstallError> {
        let sync_error = |error: anyhow::Error| InstallError::io_any("sync directory", &error);
        for (path, entry) in &self.entries {
            if entry.kind != Kind::Directory {
                continue;
            }
            let mut directory = self.root.try_clone().map_err(sync_error)?;
            for name in path.split('/') {
                directory = directory
                    .open_child(OsStr::new(name), false)
                    .map_err(sync_error)?;
            }
            directory.sync().map_err(sync_error)?;
        }
        self.root.sync().map_err(sync_error)
    }
}

#[derive(Serialize)]
struct ManifestDocument<'a> {
    version: u32,
    files: Vec<ManifestFile<'a>>,
}

#[derive(Serialize)]
struct ManifestFile<'a> {
    path: &'a str,
    kind: &'static str,
    size: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    sha256: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    target: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    executable: Option<bool>,
}

#[cfg(unix)]
fn create_symlink(parent: &PrivateDirectory, name: &str, target: &str) -> std::io::Result<()> {
    use std::{ffi::CString, os::fd::AsRawFd};
    let name = CString::new(name).map_err(std::io::Error::other)?;
    let target = CString::new(target).map_err(std::io::Error::other)?;
    // SAFETY: both strings are NUL-terminated and the parent descriptor stays
    // live for the call; symlinkat creates only one name below that directory.
    let result = unsafe {
        libc::symlinkat(
            target.as_ptr(),
            parent.directory_handle().as_raw_fd(),
            name.as_ptr(),
        )
    };
    if result == 0 {
        Ok(())
    } else {
        Err(std::io::Error::last_os_error())
    }
}

#[cfg(not(unix))]
fn create_symlink(_parent: &PrivateDirectory, _name: &str, _target: &str) -> std::io::Result<()> {
    Err(std::io::Error::from(std::io::ErrorKind::Unsupported))
}

fn random_suffix(attempt: u32) -> String {
    use std::hash::{BuildHasher, Hasher};
    let mut hasher = std::collections::hash_map::RandomState::new().build_hasher();
    hasher.write_u32(std::process::id());
    hasher.write_u32(attempt);
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_nanos())
        .unwrap_or_default();
    hasher.write_u128(now);
    format!("{:016x}", hasher.finish())
}

/// Create a new sibling staging directory; an existing name is never adopted.
fn create_staging(
    parent: &PrivateDirectory,
    target_name: &str,
) -> Result<(String, PrivateDirectory), InstallError> {
    for attempt in 0..STAGING_ATTEMPTS {
        let name = format!(".{target_name}.staging-{}", random_suffix(attempt));
        match parent.create_child(OsStr::new(&name)) {
            Ok(directory) => return Ok((name, directory)),
            Err(error) if has_io_kind(&error, std::io::ErrorKind::AlreadyExists) => continue,
            Err(error) => return Err(InstallError::io_any("create staging directory", &error)),
        }
    }
    Err(InstallError::new(
        ErrorCode::Io,
        "no unique staging directory name is available",
    ))
}

fn identity_of(parent: &PrivateDirectory, name: &str) -> Option<String> {
    parent
        .open_child(OsStr::new(name), false)
        .ok()?
        .directory_identity()
        .ok()
}

/// Remove the staging directory only while it is still this run's object.
fn remove_owned_staging(parent: &PrivateDirectory, name: &str, identity: &str) {
    if identity_of(parent, name).as_deref() == Some(identity) {
        let _ = parent.remove_child_tree(OsStr::new(name));
    }
}

fn publish(
    parent: &PrivateDirectory,
    staging_name: &str,
    target_name: &str,
    identity: &str,
) -> Result<(), InstallError> {
    let error = match parent.rename_no_replace(OsStr::new(staging_name), OsStr::new(target_name)) {
        Ok(()) => return Ok(()),
        Err(error) => error,
    };
    if identity_of(parent, target_name).as_deref() == Some(identity) {
        // The rename happened; only the following directory sync failed.
        let message = "the runtime was published but its parent directory could not be synced";
        return Err(InstallError::new(ErrorCode::Io, message));
    }
    let target_present = match parent.open_entry_handle(OsStr::new(target_name)) {
        Ok(_) => true,
        Err(error) => !has_io_kind(&error, std::io::ErrorKind::NotFound),
    };
    if target_present || has_io_kind(&error, std::io::ErrorKind::AlreadyExists) {
        let message = "the target directory appeared before publication";
        return Err(InstallError::new(ErrorCode::TargetExists, message));
    }
    Err(InstallError::io_any("publish runtime directory", &error))
}

fn populate(
    tree: &mut Tree<'_>,
    archives: &mut [(File, ArchiveFormat)],
    binary: Option<&str>,
) -> Result<Published, InstallError> {
    for (index, (file, format)) in archives.iter_mut().enumerate() {
        match format {
            ArchiveFormat::Zip => tree.extract_zip(index, file)?,
            ArchiveFormat::TarGz => tree.extract_tar_gz(index, file)?,
        }
    }
    tree.verify_links()?;
    if let Some(binary) = binary {
        tree.verify_binary(binary)?;
    }
    let published = tree.write_manifest()?;
    tree.sync_directories()?;
    Ok(published)
}

/// Extract every archive in order, write the manifest and publish `target_name`.
/// On failure only this run's staging directory is removed.
pub(super) fn install_archives(
    parent: &PrivateDirectory,
    target_name: &str,
    archives: &mut [(File, ArchiveFormat)],
    binary: Option<&str>,
    limits: &InstallLimits,
    before_publish: impl FnOnce() -> Result<(), InstallError>,
) -> Result<Published, InstallError> {
    let (staging_name, staging) = create_staging(parent, target_name)?;
    let identity = match staging.directory_identity() {
        Ok(identity) => identity,
        Err(error) => {
            drop(staging);
            let _ = parent.remove_child_tree(OsStr::new(&staging_name));
            return Err(InstallError::io_any("inspect staging directory", &error));
        }
    };
    let result = (|| -> Result<Published, InstallError> {
        let mut tree = Tree::new(staging, limits);
        let published = populate(&mut tree, archives, binary)?;
        // Windows cannot rename a directory while handles below it remain open.
        drop(tree);
        before_publish()?;
        publish(parent, &staging_name, target_name, &identity)?;
        Ok(published)
    })();
    if result.is_err() {
        remove_owned_staging(parent, &staging_name, &identity);
    }
    result
}
