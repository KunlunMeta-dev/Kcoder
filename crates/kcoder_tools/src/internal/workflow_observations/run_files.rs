//! Workflow run artifact I/O and original resume lease acquisition.
use kcoder_tool_error::ToolError;
#[cfg(any(target_os = "linux", windows))]
use std::time::Duration;
use std::{
    fs,
    io::{Read, Write},
    path::{Component, Path, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
};

static NEXT_ARTIFACT_WRITE_ID: AtomicU64 = AtomicU64::new(1);
#[cfg(any(target_os = "linux", windows))]
const RESUME_LOCK_NAME: &str = ".resume.lock";

pub struct ResumeLease {
    _file: fs::File,
    #[cfg(target_os = "linux")]
    release_on_drop: bool,
    #[cfg(windows)]
    _directory_pin: Option<kcoder_config::ReadOnlyDirectoryPin>,
}

#[cfg(target_os = "linux")]
impl Drop for ResumeLease {
    fn drop(&mut self) {
        if self.release_on_drop {
            // The probe never transfers ownership to a forked child.
            let _ = fs2::FileExt::unlock(&self._file);
        }
    }
}

pub fn lexical_normalize(path: &Path) -> PathBuf {
    let mut output = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                output.pop();
            }
            other => output.push(other.as_os_str()),
        }
    }
    output
}

#[cfg(target_os = "linux")]
fn open_resume_lock(parent: &fs::File, create: bool) -> std::io::Result<fs::File> {
    use nix::fcntl::{OFlag, openat};
    use nix::sys::stat::Mode;

    let mut flags = OFlag::O_RDWR | OFlag::O_CLOEXEC | OFlag::O_NOFOLLOW;
    if create {
        flags |= OFlag::O_CREAT;
    } else {
        flags |= OFlag::O_NONBLOCK;
    }
    openat(
        parent,
        RESUME_LOCK_NAME,
        flags,
        Mode::S_IRUSR
            | Mode::S_IWUSR
            | Mode::S_IRGRP
            | Mode::S_IWGRP
            | Mode::S_IROTH
            | Mode::S_IWOTH,
    )
    .map(fs::File::from)
    .map_err(nix_io_error)
}

#[cfg(target_os = "linux")]
fn resume_lock_name_is_current(parent: &fs::File, held: &fs::Metadata) -> std::io::Result<bool> {
    use nix::fcntl::AtFlags;
    use nix::sys::stat::fstatat;
    use std::os::unix::fs::MetadataExt;

    let named = match fstatat(parent, RESUME_LOCK_NAME, AtFlags::AT_SYMLINK_NOFOLLOW) {
        Ok(named) => named,
        Err(nix::errno::Errno::ENOENT) => return Ok(false),
        Err(error) => return Err(nix_io_error(error)),
    };
    if named.st_mode & libc::S_IFMT != libc::S_IFREG
        || named.st_nlink != 1
        || named.st_dev != held.dev()
        || named.st_ino != held.ino()
    {
        return Err(std::io::Error::other("lease changed during acquisition"));
    }
    Ok(true)
}

#[cfg(any(target_os = "linux", windows))]
fn resume_open_error(error: impl std::fmt::Display) -> ToolError {
    ToolError::Execution(format!("failed to open resume lease: {error}"))
}

#[cfg(any(target_os = "linux", windows))]
fn resume_busy_error(error: std::io::Error) -> ToolError {
    ToolError::InvalidInput(format!(
        "workflow resume is already being prepared or is running: {error}"
    ))
}

#[cfg(target_os = "linux")]
pub fn try_acquire_resume_lease(run_dir: &Path) -> Result<ResumeLease, ToolError> {
    let parent = secure_open_dir(run_dir).map_err(|error| {
        ToolError::Execution(format!(
            "failed to open workflow run directory `{}`: {error}",
            run_dir.display()
        ))
    })?;
    let file = open_resume_lock(&parent, true).map_err(resume_open_error)?;
    fs2::FileExt::try_lock_exclusive(&file).map_err(resume_busy_error)?;
    Ok(ResumeLease {
        _file: file,
        release_on_drop: false,
    })
}

#[cfg(windows)]
fn exclusive_resume_options() -> fs::OpenOptions {
    use std::os::windows::fs::OpenOptionsExt;

    let mut options = fs::OpenOptions::new();
    // Share mode zero is the Windows resume lease.
    options.read(true).write(true).share_mode(0);
    options
}

#[cfg(windows)]
pub fn try_acquire_resume_lease(run_dir: &Path) -> Result<ResumeLease, ToolError> {
    let file = exclusive_resume_options()
        .create(true)
        .truncate(false)
        .open(run_dir.join(RESUME_LOCK_NAME))
        .map_err(resume_busy_error)?;
    Ok(ResumeLease {
        _file: file,
        _directory_pin: None,
    })
}

#[cfg(all(not(target_os = "linux"), not(windows)))]
pub fn try_acquire_resume_lease(_run_dir: &Path) -> Result<ResumeLease, ToolError> {
    Err(ToolError::Execution(
        "workflow resume locking is not supported on this platform".to_string(),
    ))
}

/// Observe the same resume lease used by execution. An absent or busy lease cannot
/// establish inactivity. This never creates or repairs a file or grants permission.
#[cfg(target_os = "linux")]
pub fn try_acquire_existing_resume_lease(run_dir: &Path) -> Result<Option<ResumeLease>, ToolError> {
    use std::io::ErrorKind::{NotFound, WouldBlock};
    use std::os::unix::fs::MetadataExt;

    let parent = match secure_open_dir(run_dir) {
        Ok(parent) => parent,
        Err(error) if error.kind() == NotFound => return Ok(None),
        Err(error) => return Err(resume_open_error(error)),
    };
    let file = match open_resume_lock(&parent, false) {
        Ok(file) => file,
        Err(error) if error.kind() == NotFound => return Ok(None),
        Err(error) => return Err(resume_open_error(error)),
    };
    let metadata = file.metadata().map_err(resume_open_error)?;
    if !metadata.is_file() || metadata.nlink() != 1 {
        return Err(resume_open_error(
            "lease must be an ordinary single-link file",
        ));
    }
    match fs2::FileExt::try_lock_exclusive(&file) {
        Ok(()) => {}
        Err(error) if error.kind() == WouldBlock => return Ok(None),
        Err(error) => return Err(resume_open_error(error)),
    }
    let lease = ResumeLease {
        _file: file,
        release_on_drop: true,
    };
    if !resume_lock_name_is_current(&parent, &metadata).map_err(resume_open_error)? {
        return Ok(None);
    }
    Ok(Some(lease))
}

#[cfg(windows)]
pub fn try_acquire_existing_resume_lease(run_dir: &Path) -> Result<Option<ResumeLease>, ToolError> {
    use kcoder_config::{NativeEntryFacts, ReadOnlyDirectoryPin};
    use std::io::ErrorKind::NotFound;
    use std::os::windows::fs::OpenOptionsExt;

    const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
    const ERROR_SHARING_VIOLATION: i32 = 32;

    // Pin every parent against rename/reparse while acquiring the existing leaf.
    let directory = match ReadOnlyDirectoryPin::open_existing(run_dir) {
        Ok(directory) => directory,
        Err(error)
            if error
                .downcast_ref::<std::io::Error>()
                .is_some_and(|error| error.kind() == NotFound) =>
        {
            return Ok(None);
        }
        Err(error) => return Err(resume_open_error(error)),
    };
    let path = directory.path().join(RESUME_LOCK_NAME);
    let named = match NativeEntryFacts::of_path_no_follow(&path) {
        Ok(facts) => facts,
        Err(error) if error.kind() == NotFound => return Ok(None),
        Err(error) => return Err(resume_open_error(error)),
    };
    if !named.is_file || named.is_link || named.link_count != 1 {
        return Err(resume_open_error(
            "lease must be an ordinary single-link file",
        ));
    }
    let file = match exclusive_resume_options()
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(&path)
    {
        Ok(file) => file,
        Err(error)
            if error.kind() == NotFound
                || error.raw_os_error() == Some(ERROR_SHARING_VIOLATION) =>
        {
            return Ok(None);
        }
        Err(error) => return Err(resume_open_error(error)),
    };
    let held = NativeEntryFacts::of_file(&file).map_err(resume_open_error)?;
    if !held.is_file
        || held.is_link
        || held.link_count != 1
        || held.device != named.device
        || held.file_id != named.file_id
    {
        return Err(resume_open_error("lease changed during acquisition"));
    }
    Ok(Some(ResumeLease {
        _file: file,
        _directory_pin: Some(directory),
    }))
}

#[cfg(all(not(target_os = "linux"), not(windows)))]
pub fn try_acquire_existing_resume_lease(run_dir: &Path) -> Result<Option<ResumeLease>, ToolError> {
    try_acquire_resume_lease(run_dir).map(Some)
}

#[cfg(any(target_os = "linux", windows))]
pub async fn acquire_resume_lease(run_dir: &Path) -> Result<ResumeLease, ToolError> {
    const RETRY_COUNT: usize = 25;
    const RETRY_DELAY: Duration = Duration::from_millis(10);

    for attempt in 0..=RETRY_COUNT {
        match try_acquire_resume_lease(run_dir) {
            Ok(lease) => return Ok(lease),
            Err(ToolError::InvalidInput(_)) if attempt < RETRY_COUNT => {
                tokio::time::sleep(RETRY_DELAY).await;
            }
            Err(error) => return Err(error),
        }
    }
    unreachable!("bounded resume lease loop always returns")
}

#[cfg(all(not(target_os = "linux"), not(windows)))]
pub async fn acquire_resume_lease(run_dir: &Path) -> Result<ResumeLease, ToolError> {
    try_acquire_resume_lease(run_dir)
}

#[cfg(any(target_os = "linux", windows))]
pub async fn acquire_initial_resume_lease(
    run_dir: &Path,
) -> Result<Option<ResumeLease>, ToolError> {
    acquire_resume_lease(run_dir).await.map(Some)
}

#[cfg(all(not(target_os = "linux"), not(windows)))]
pub async fn acquire_initial_resume_lease(
    _run_dir: &Path,
) -> Result<Option<ResumeLease>, ToolError> {
    // Initial execution remains available on platforms where crash-resume
    // locking itself is unsupported.
    Ok(None)
}

#[cfg(not(target_os = "linux"))]
fn secure_reject_symlink_components(path: &Path) -> std::io::Result<()> {
    let absolute = absolute_lexical_path(path)?;
    let mut current = PathBuf::new();
    for component in absolute.components() {
        current.push(component.as_os_str());
        match fs::symlink_metadata(&current) {
            Ok(metadata) if metadata.file_type().is_symlink() => {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    format!(
                        "workflow artifact path contains a symbolic link: {}",
                        current.display()
                    ),
                ));
            }
            Ok(_) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error),
        }
    }
    Ok(())
}

#[cfg(not(target_os = "linux"))]
pub fn atomic_write_file(path: &Path, bytes: impl AsRef<[u8]>) -> std::io::Result<()> {
    secure_reject_symlink_components(path.parent().unwrap_or_else(|| Path::new(".")))?;
    let file_name = path
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or("artifact");
    let temporary = path.with_file_name(format!(
        ".{file_name}.tmp-{}-{}",
        std::process::id(),
        NEXT_ARTIFACT_WRITE_ID.fetch_add(1, Ordering::Relaxed)
    ));
    let result = (|| {
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temporary)?;
        file.write_all(bytes.as_ref())?;
        file.sync_all()?;
        if fs::symlink_metadata(path).is_ok_and(|metadata| metadata.file_type().is_symlink()) {
            fs::remove_file(path)?;
        }
        fs::rename(&temporary, path)?;
        sync_parent_directory(path)
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    result
}

#[cfg(windows)]
fn sync_parent_directory(_path: &Path) -> std::io::Result<()> {
    // Windows does not allow directories to be opened with std::fs::File, and
    // the preceding rename is already the atomic publication point.
    Ok(())
}

#[cfg(all(not(target_os = "linux"), not(windows)))]
fn sync_parent_directory(path: &Path) -> std::io::Result<()> {
    fs::File::open(path.parent().unwrap_or_else(|| Path::new(".")))?.sync_all()
}

#[cfg(target_os = "linux")]
pub fn atomic_write_file(path: &Path, bytes: impl AsRef<[u8]>) -> std::io::Result<()> {
    use nix::fcntl::{OFlag, openat, renameat};
    use nix::sys::stat::Mode;

    let (parent, file_name) = secure_open_parent(path)?;
    let temporary = format!(
        ".{}.tmp-{}-{}",
        file_name.to_string_lossy(),
        std::process::id(),
        NEXT_ARTIFACT_WRITE_ID.fetch_add(1, Ordering::Relaxed)
    );
    let fd = openat(
        &parent,
        temporary.as_str(),
        OFlag::O_WRONLY | OFlag::O_CREAT | OFlag::O_EXCL | OFlag::O_CLOEXEC | OFlag::O_NOFOLLOW,
        Mode::S_IRUSR
            | Mode::S_IWUSR
            | Mode::S_IRGRP
            | Mode::S_IWGRP
            | Mode::S_IROTH
            | Mode::S_IWOTH,
    )
    .map_err(nix_io_error)?;
    let mut file = fs::File::from(fd);
    let result = (|| {
        file.write_all(bytes.as_ref())?;
        file.sync_all()?;
        renameat(&parent, temporary.as_str(), &parent, file_name.as_os_str())
            .map_err(nix_io_error)?;
        parent.sync_all()
    })();
    if result.is_err() {
        use nix::unistd::{UnlinkatFlags, unlinkat};
        let _ = unlinkat(&parent, temporary.as_str(), UnlinkatFlags::NoRemoveDir);
    }
    result
}

#[cfg(target_os = "linux")]
fn secure_open_dir(path: &Path) -> std::io::Result<fs::File> {
    use nix::fcntl::{OFlag, OpenHow, ResolveFlag, openat2};

    let absolute = absolute_lexical_path(path)?;
    let relative = absolute
        .strip_prefix("/")
        .map_err(|_| std::io::Error::other("path is not absolute"))?;
    let root = fs::File::open("/")?;
    let fd = openat2(
        &root,
        relative,
        OpenHow::new()
            .flags(OFlag::O_RDONLY | OFlag::O_DIRECTORY | OFlag::O_CLOEXEC)
            .resolve(ResolveFlag::RESOLVE_BENEATH | ResolveFlag::RESOLVE_NO_SYMLINKS),
    )
    .map_err(nix_io_error)?;
    Ok(fs::File::from(fd))
}

#[cfg(target_os = "linux")]
fn secure_open_parent(path: &Path) -> std::io::Result<(fs::File, std::ffi::OsString)> {
    let parent = path
        .parent()
        .ok_or_else(|| std::io::Error::other("path has no parent"))?;
    let file_name = path
        .file_name()
        .ok_or_else(|| std::io::Error::other("path has no file name"))?
        .to_os_string();
    Ok((secure_open_dir(parent)?, file_name))
}

#[cfg(target_os = "linux")]
pub fn secure_create_dir(path: &Path) -> std::io::Result<()> {
    use nix::errno::Errno;
    use nix::sys::stat::{Mode, mkdirat};

    if secure_open_dir(path).is_ok() {
        return Ok(());
    }
    let parent_path = path
        .parent()
        .ok_or_else(|| std::io::Error::other("directory has no parent"))?;
    secure_create_dir(parent_path)?;
    let parent = secure_open_dir(parent_path)?;
    let name = path
        .file_name()
        .ok_or_else(|| std::io::Error::other("directory has no name"))?;
    match mkdirat(&parent, name, Mode::S_IRWXU | Mode::S_IRWXG | Mode::S_IRWXO) {
        Ok(()) | Err(Errno::EEXIST) => {
            secure_open_dir(path)?;
            parent.sync_all()?;
            Ok(())
        }
        Err(error) => Err(nix_io_error(error)),
    }
}

#[cfg(target_os = "linux")]
pub fn secure_create_new_dir(path: &Path) -> std::io::Result<()> {
    use nix::sys::stat::{Mode, mkdirat};

    let (parent, name) = secure_open_parent(path)?;
    mkdirat(
        &parent,
        name.as_os_str(),
        Mode::S_IRWXU | Mode::S_IRWXG | Mode::S_IRWXO,
    )
    .map_err(nix_io_error)?;
    secure_open_dir(path)?;
    parent.sync_all()?;
    Ok(())
}

#[cfg(not(target_os = "linux"))]
pub fn secure_create_new_dir(path: &Path) -> std::io::Result<()> {
    secure_reject_symlink_components(path.parent().unwrap_or_else(|| Path::new(".")))?;
    fs::create_dir(path)?;
    secure_reject_symlink_components(path)
}

#[cfg(not(target_os = "linux"))]
pub fn secure_create_dir(path: &Path) -> std::io::Result<()> {
    secure_reject_symlink_components(path)?;
    fs::create_dir_all(path)?;
    secure_reject_symlink_components(path)
}

#[cfg(target_os = "linux")]
pub fn secure_remove_file(path: &Path) -> std::io::Result<()> {
    use nix::errno::Errno;
    use nix::unistd::{UnlinkatFlags, unlinkat};

    let (parent, name) = secure_open_parent(path)?;
    match unlinkat(&parent, name.as_os_str(), UnlinkatFlags::NoRemoveDir) {
        Ok(()) => parent.sync_all(),
        Err(Errno::ENOENT) => Ok(()),
        Err(error) => Err(nix_io_error(error)),
    }
}

#[cfg(not(target_os = "linux"))]
pub fn secure_remove_file(path: &Path) -> std::io::Result<()> {
    secure_reject_symlink_components(path.parent().unwrap_or_else(|| Path::new(".")))?;
    match fs::remove_file(path) {
        Ok(()) => sync_parent_directory(path),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error),
    }
}

#[cfg(target_os = "linux")]
pub fn secure_read_file(path: &Path, maximum: usize) -> std::io::Result<Vec<u8>> {
    use nix::fcntl::{OFlag, OpenHow, ResolveFlag, openat2};

    let (parent, name) = secure_open_parent(path)?;
    let fd = openat2(
        &parent,
        name.as_os_str(),
        OpenHow::new()
            .flags(OFlag::O_RDONLY | OFlag::O_CLOEXEC)
            .resolve(ResolveFlag::RESOLVE_BENEATH | ResolveFlag::RESOLVE_NO_SYMLINKS),
    )
    .map_err(nix_io_error)?;
    let mut bytes = Vec::new();
    Read::by_ref(&mut fs::File::from(fd))
        .take((maximum + 1) as u64)
        .read_to_end(&mut bytes)?;
    if bytes.len() > maximum {
        return Err(std::io::Error::other("file exceeds size limit"));
    }
    Ok(bytes)
}

#[cfg(not(target_os = "linux"))]
pub fn secure_read_file(path: &Path, maximum: usize) -> std::io::Result<Vec<u8>> {
    secure_reject_symlink_components(path)?;
    let mut bytes = Vec::new();
    Read::by_ref(&mut fs::File::open(path)?)
        .take((maximum + 1) as u64)
        .read_to_end(&mut bytes)?;
    if bytes.len() > maximum {
        return Err(std::io::Error::other("file exceeds size limit"));
    }
    Ok(bytes)
}

#[cfg(target_os = "linux")]
pub fn secure_append_file(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use nix::fcntl::{OFlag, openat};
    use nix::sys::stat::Mode;

    let (parent, name) = secure_open_parent(path)?;
    let fd = openat(
        &parent,
        name.as_os_str(),
        OFlag::O_WRONLY | OFlag::O_APPEND | OFlag::O_CREAT | OFlag::O_CLOEXEC | OFlag::O_NOFOLLOW,
        Mode::S_IRUSR
            | Mode::S_IWUSR
            | Mode::S_IRGRP
            | Mode::S_IWGRP
            | Mode::S_IROTH
            | Mode::S_IWOTH,
    )
    .map_err(nix_io_error)?;
    let mut file = fs::File::from(fd);
    file.write_all(bytes)?;
    file.sync_data()?;
    parent.sync_all()
}

#[cfg(not(target_os = "linux"))]
pub fn secure_append_file(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    secure_reject_symlink_components(path)?;
    let mut file = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)?;
    file.write_all(bytes)?;
    file.sync_data()?;
    sync_parent_directory(path)
}

fn absolute_lexical_path(path: &Path) -> std::io::Result<PathBuf> {
    if path.is_absolute() {
        Ok(lexical_normalize(path))
    } else {
        Ok(lexical_normalize(&std::env::current_dir()?.join(path)))
    }
}

#[cfg(target_os = "linux")]
fn nix_io_error(error: nix::errno::Errno) -> std::io::Error {
    std::io::Error::from_raw_os_error(error as i32)
}

#[cfg(all(test, any(target_os = "linux", windows)))]
mod tests {
    use super::*;

    #[test]
    fn existing_resume_lease_observes_the_original_lock_without_creation() {
        let temp = tempfile::tempdir().unwrap();
        let run = temp.path().join("run");
        let lease_path = run.join(RESUME_LOCK_NAME);
        assert!(try_acquire_existing_resume_lease(&run).unwrap().is_none());
        assert!(!run.exists());
        fs::create_dir(&run).unwrap();
        assert!(try_acquire_existing_resume_lease(&run).unwrap().is_none());
        assert!(fs::read_dir(&run).unwrap().next().is_none());

        let original = try_acquire_resume_lease(&run).unwrap();
        let before = fs::metadata(&lease_path).unwrap();
        assert!(try_acquire_existing_resume_lease(&run).unwrap().is_none());
        drop(original);
        let observed = try_acquire_existing_resume_lease(&run).unwrap().unwrap();
        assert!(try_acquire_resume_lease(&run).is_err());
        assert!(try_acquire_existing_resume_lease(&run).unwrap().is_none());

        // A duplicated Unix descriptor represents a child between fork and exec.
        #[cfg(target_os = "linux")]
        let _inherited = observed._file.try_clone().unwrap();
        drop(observed);
        assert!(try_acquire_existing_resume_lease(&run).unwrap().is_some());
        let after = fs::metadata(&lease_path).unwrap();
        assert_eq!(after.len(), before.len());
        assert_eq!(after.modified().unwrap(), before.modified().unwrap());
        assert_eq!(fs::read_dir(&run).unwrap().count(), 1);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn existing_resume_lease_rejects_a_replaced_lock_name() {
        let temp = tempfile::tempdir().unwrap();
        let run = temp.path();
        let lease = try_acquire_resume_lease(run).unwrap();
        let parent = secure_open_dir(run).unwrap();
        let original = lease._file.metadata().unwrap();
        let path = run.join(RESUME_LOCK_NAME);
        assert!(resume_lock_name_is_current(&parent, &original).unwrap());

        fs::rename(&path, run.join("retired")).unwrap();
        assert!(!resume_lock_name_is_current(&parent, &original).unwrap());
        fs::write(&path, b"").unwrap();
        assert!(resume_lock_name_is_current(&parent, &original).is_err());
    }

    #[test]
    fn existing_resume_lease_rejects_nonordinary_and_linked_paths() {
        let temp = tempfile::tempdir().unwrap();
        let lease = temp.path().join(RESUME_LOCK_NAME);
        fs::create_dir(&lease).unwrap();
        assert!(try_acquire_existing_resume_lease(temp.path()).is_err());
        fs::remove_dir(&lease).unwrap();

        let target = temp.path().join("other");
        fs::write(&target, b"unchanged").unwrap();
        fs::hard_link(&target, &lease).unwrap();
        assert!(try_acquire_existing_resume_lease(temp.path()).is_err());
        fs::remove_file(&lease).unwrap();
        #[cfg(target_os = "linux")]
        {
            std::os::unix::fs::symlink(&target, &lease).unwrap();
            assert!(try_acquire_existing_resume_lease(temp.path()).is_err());
        }
        assert_eq!(fs::read(target).unwrap(), b"unchanged");
    }
}
