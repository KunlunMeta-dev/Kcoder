use super::layout::validate_managed_file;
use super::{SkillPackage, SkillStoreError};
#[cfg(unix)]
use std::fs::File;
#[cfg(not(windows))]
use std::fs::rename as rename_for_publication;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::Path;

pub(crate) fn create_store_dir(path: &Path) -> Result<(), SkillStoreError> {
    if let Ok(metadata) = fs::symlink_metadata(path)
        && (metadata.file_type().is_symlink() || !metadata.is_dir())
    {
        return Err(SkillStoreError::UnsupportedFileType(path.to_path_buf()));
    }
    fs::create_dir_all(path)
        .map_err(|error| SkillStoreError::io(format!("creating {}", path.display()), error))?;
    Ok(())
}

pub(crate) fn write_package(path: &Path, package: &SkillPackage) -> Result<(), SkillStoreError> {
    create_store_dir(path)?;
    for package_file in &package.files {
        let relative = validate_managed_file(&package_file.relative_path)?;
        let destination = path.join(relative);
        if let Some(parent) = destination.parent() {
            create_store_dir(parent)?;
        }
        let mut file = OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&destination)
            .map_err(|error| {
                SkillStoreError::io(format!("staging {}", destination.display()), error)
            })?;
        file.write_all(&package_file.content).map_err(|error| {
            SkillStoreError::io(format!("writing {}", destination.display()), error)
        })?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if package_file.executable {
                let mode = file
                    .metadata()
                    .map_err(|error| {
                        SkillStoreError::io(format!("reading {}", destination.display()), error)
                    })?
                    .permissions()
                    .mode()
                    | 0o111;
                file.set_permissions(fs::Permissions::from_mode(mode))
                    .map_err(|error| {
                        SkillStoreError::io(
                            format!(
                                "making executable skill resource runnable: {}",
                                destination.display()
                            ),
                            error,
                        )
                    })?;
            }
        }
        file.sync_all().map_err(|error| {
            SkillStoreError::io(format!("syncing {}", destination.display()), error)
        })?;
    }
    sync_tree_directories(path)
}

pub(crate) fn atomic_write(
    path: &Path,
    bytes: &[u8],
    _transaction_id: &str,
) -> Result<(), SkillStoreError> {
    let parent = path.parent().ok_or_else(|| {
        SkillStoreError::InvalidPackage(format!("path has no parent: {}", path.display()))
    })?;
    create_store_dir(parent)?;
    let directory = kcoder_config::PrivateDirectory::open_existing(parent).map_err(|error| {
        SkillStoreError::io(
            "opening skill metadata directory",
            std::io::Error::other(error),
        )
    })?;
    let name = path.file_name().ok_or_else(|| {
        SkillStoreError::InvalidPackage(format!("path has no file name: {}", path.display()))
    })?;
    directory.atomic_replace(name, bytes).map_err(|error| {
        SkillStoreError::io("publishing skill metadata", std::io::Error::other(error))
    })
}

/// Open one validated ordinary log handle for reading, repair, or append.
/// Store callers hold the existing transaction lock for all mutations.
pub(crate) fn open_log_file(
    path: &Path,
    create_new: bool,
) -> Result<std::fs::File, SkillStoreError> {
    let parent = path.parent().ok_or_else(|| {
        SkillStoreError::InvalidPackage(format!("path has no parent: {}", path.display()))
    })?;
    let directory = kcoder_config::PrivateDirectory::open_existing(parent).map_err(|error| {
        SkillStoreError::io("opening skill log directory", std::io::Error::other(error))
    })?;
    let name = path.file_name().ok_or_else(|| {
        SkillStoreError::InvalidPackage(format!("path has no file name: {}", path.display()))
    })?;
    directory
        .open_read_write_file(name, create_new)
        .map_err(|error| {
            let source = match error.downcast::<std::io::Error>() {
                Ok(source) => source,
                Err(error) => std::io::Error::other(error),
            };
            SkillStoreError::io("opening ordinary skill log", source)
        })
}

pub(crate) fn append_and_sync(path: &Path, bytes: &[u8]) -> Result<(), SkillStoreError> {
    use std::io::{Seek, SeekFrom};
    let mut file = match open_log_file(path, false) {
        Ok(file) => file,
        Err(SkillStoreError::Io { source, .. })
            if source.kind() == std::io::ErrorKind::NotFound =>
        {
            open_log_file(path, true)?
        }
        Err(error) => return Err(error),
    };
    file.seek(SeekFrom::End(0))
        .map_err(|error| SkillStoreError::io("seeking skill log", error))?;
    file.write_all(bytes)
        .map_err(|error| SkillStoreError::io("appending skill log", error))?;
    file.sync_all()
        .map_err(|error| SkillStoreError::io("syncing skill log", error))
}

pub(crate) fn rename_and_sync(source: &Path, destination: &Path) -> Result<(), SkillStoreError> {
    let source_parent = source.parent().ok_or_else(|| {
        SkillStoreError::InvalidPackage(format!("path has no parent: {}", source.display()))
    })?;
    let destination_parent = destination.parent().ok_or_else(|| {
        SkillStoreError::InvalidPackage(format!("path has no parent: {}", destination.display()))
    })?;
    create_store_dir(destination_parent)?;
    rename_for_publication(source, destination).map_err(|error| {
        if error.raw_os_error() == Some(18) {
            SkillStoreError::CrossDeviceStaging
        } else {
            SkillStoreError::io(
                format!("renaming {} to {}", source.display(), destination.display()),
                error,
            )
        }
    })?;
    sync_directory(source_parent)?;
    if source_parent != destination_parent {
        sync_directory(destination_parent)?;
    }
    Ok(())
}

pub(crate) fn rename_new_and_sync(
    source: &Path,
    destination: &Path,
) -> Result<(), SkillStoreError> {
    move_new_and_sync(source, destination, false)
}

pub(crate) fn publish_new_and_sync(
    source: &Path,
    destination: &Path,
) -> Result<(), SkillStoreError> {
    move_new_and_sync(source, destination, true)
}

fn move_new_and_sync(
    source: &Path,
    destination: &Path,
    publication: bool,
) -> Result<(), SkillStoreError> {
    let parts = |path: &Path| -> Result<_, SkillStoreError> {
        let parent = path.parent().ok_or_else(|| {
            SkillStoreError::InvalidPackage(format!("path has no parent: {}", path.display()))
        })?;
        let name = path.file_name().ok_or_else(|| {
            SkillStoreError::InvalidPackage(format!("path has no file name: {}", path.display()))
        })?;
        let directory =
            kcoder_config::PrivateDirectory::open_existing(parent).map_err(|error| {
                SkillStoreError::io(
                    "opening skill recovery directory",
                    std::io::Error::other(error),
                )
            })?;
        Ok((directory, name.to_os_string()))
    };
    let (source_parent, source_name) = parts(source)?;
    let (target_parent, target_name) = parts(destination)?;
    let rename = || source_parent.rename_to_no_replace(&source_name, &target_parent, &target_name);
    #[cfg(windows)]
    let result = if publication {
        retry_windows_rename(rename, windows_capability_rename_error_code)
    } else {
        rename()
    };
    #[cfg(not(windows))]
    let result = rename();
    result.map_err(|error| {
        if publication {
            #[cfg(windows)]
            if let Some(code) = windows_capability_rename_error_code(&error) {
                return SkillStoreError::io(
                    "moving new skill publication",
                    std::io::Error::from_raw_os_error(code),
                );
            }
            SkillStoreError::io("moving new skill publication", std::io::Error::other(error))
        } else {
            SkillStoreError::io("moving skill recovery image", std::io::Error::other(error))
        }
    })
}

#[cfg(windows)]
fn rename_for_publication(source: &Path, destination: &Path) -> std::io::Result<()> {
    retry_windows_rename(
        || fs::rename(source, destination),
        std::io::Error::raw_os_error,
    )
}

#[cfg(windows)]
fn windows_capability_rename_error_code(error: &anyhow::Error) -> Option<i32> {
    error.chain().find_map(|cause| {
        cause
            .downcast_ref::<std::io::Error>()
            .and_then(std::io::Error::raw_os_error)
    })
}

#[cfg(windows)]
fn retry_windows_rename<E>(
    mut rename: impl FnMut() -> Result<(), E>,
    raw_os_error: impl Fn(&E) -> Option<i32>,
) -> Result<(), E> {
    use std::time::{Duration, Instant};

    let deadline = Instant::now() + Duration::from_secs(3);
    loop {
        match rename() {
            // An open child without delete sharing can surface as access denied
            // when its parent is moved, even if the caller has rename permission.
            Err(error)
                if matches!(raw_os_error(&error), Some(5 | 32 | 33))
                    && Instant::now() < deadline =>
            {
                std::thread::sleep(Duration::from_millis(50));
            }
            result => return result,
        }
    }
}

pub(crate) fn remove_tree(path: &Path) -> Result<(), SkillStoreError> {
    if !path.exists() {
        return Ok(());
    }
    fs::remove_dir_all(path)
        .map_err(|error| SkillStoreError::io(format!("removing {}", path.display()), error))?;
    if let Some(parent) = path.parent() {
        sync_directory(parent)?;
    }
    Ok(())
}

pub(crate) fn sync_directory(path: &Path) -> Result<(), SkillStoreError> {
    #[cfg(unix)]
    {
        File::open(path)
            .and_then(|directory| directory.sync_all())
            .map_err(|error| {
                SkillStoreError::io(format!("syncing directory {}", path.display()), error)
            })?;
    }
    #[cfg(not(unix))]
    let _ = path;
    Ok(())
}

fn sync_tree_directories(root: &Path) -> Result<(), SkillStoreError> {
    let mut directories = walkdir::WalkDir::new(root)
        .contents_first(true)
        .into_iter()
        .filter_map(Result::ok)
        .filter(|entry| entry.file_type().is_dir())
        .map(|entry| entry.into_path())
        .collect::<Vec<_>>();
    if !directories.iter().any(|directory| directory == root) {
        directories.push(root.to_path_buf());
    }
    for directory in directories {
        sync_directory(&directory)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(any(target_os = "linux", target_vendor = "apple", windows))]
    #[test]
    fn recovery_move_preserves_an_existing_destination_directory() {
        let root = tempfile::tempdir().unwrap();
        let source_parent = root.path().join("live");
        let destination_parent = root.path().join("staged");
        let source = source_parent.join("entry");
        let destination = destination_parent.join("entry");
        fs::create_dir_all(&source).unwrap();
        fs::create_dir_all(&destination).unwrap();
        fs::write(source.join("SKILL.md"), "known after-image").unwrap();

        assert!(rename_new_and_sync(&source, &destination).is_err());
        assert!(source.join("SKILL.md").is_file());
        assert_eq!(fs::read_dir(&destination).unwrap().count(), 0);

        fs::remove_dir(&destination).unwrap();
        rename_new_and_sync(&source, &destination).unwrap();
        assert!(!source.exists());
        assert_eq!(
            fs::read_to_string(destination.join("SKILL.md")).unwrap(),
            "known after-image"
        );
    }

    #[test]
    #[cfg(windows)]
    fn publication_waits_for_a_transient_open_child() {
        use std::os::windows::fs::OpenOptionsExt;
        use std::time::Duration;

        for publish in [
            rename_and_sync as fn(&Path, &Path) -> Result<(), SkillStoreError>,
            publish_new_and_sync,
        ] {
            let root = tempfile::tempdir().unwrap();
            let staged = root.path().join("staged");
            let live = root.path().join("live");
            fs::create_dir(&staged).unwrap();
            let child = staged.join("SKILL.md");
            fs::write(&child, "prepared package").unwrap();
            let held = OpenOptions::new()
                .read(true)
                .share_mode(3) // FILE_SHARE_READ | FILE_SHARE_WRITE, without FILE_SHARE_DELETE.
                .open(&child)
                .unwrap();
            let error =
                fs::rename(&staged, &live).expect_err("an open child blocks the fixture move");
            assert!(matches!(error.raw_os_error(), Some(5 | 32 | 33)));

            let release = std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(120));
                drop(held);
            });
            let published = publish(&staged, &live);
            release.join().unwrap();
            published.unwrap();
            assert_eq!(
                fs::read_to_string(live.join("SKILL.md")).unwrap(),
                "prepared package"
            );
            assert!(!staged.exists());
        }
    }

    #[cfg(unix)]
    #[test]
    fn append_log_rejects_symlink_and_hardlink_without_modifying_external_file() {
        let root = tempfile::tempdir().unwrap();
        let external = root.path().join("external");
        fs::write(&external, b"external").unwrap();
        let log = root.path().join(".commits.jsonl");
        for hardlink in [false, true] {
            if hardlink {
                fs::hard_link(&external, &log).unwrap();
            } else {
                std::os::unix::fs::symlink(&external, &log).unwrap();
            }
            assert!(append_and_sync(&log, b"unexpected").is_err());
            assert_eq!(fs::read(&external).unwrap(), b"external");
            fs::remove_file(&log).unwrap();
        }
    }

    #[test]
    #[cfg(windows)]
    fn atomic_write_publishes_and_replaces_beyond_legacy_windows_path_limit() {
        let root = tempfile::tempdir().unwrap();
        let mut parent = root.path().to_path_buf();
        while parent.as_os_str().len() < 280 {
            parent.push("workspace-with-a-long-directory-name");
        }
        create_store_dir(&parent).unwrap();
        let path = parent.join("manifest.json");
        atomic_write(&path, b"first", "transaction-one").unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"first");
        atomic_write(&path, b"second", "transaction-two").unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"second");
    }

    #[test]
    fn failed_publication_cleans_owned_temporary_file_and_allows_retry() {
        let root = tempfile::tempdir().unwrap();
        let destination = root.path().join("target");
        fs::create_dir(&destination).unwrap();
        assert!(atomic_write(&destination, b"value", "same-transaction").is_err());
        assert!(!root.path().join(".target.same-transaction.tmp").exists());
        assert!(destination.is_dir());
        fs::remove_dir(&destination).unwrap();
        atomic_write(&destination, b"value", "same-transaction").unwrap();
        assert_eq!(fs::read(destination).unwrap(), b"value");
    }
}
