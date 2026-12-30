//! Darwin lacks the Linux anonymous publication primitive. Stage a private
//! regular file beside its final name and keep its descriptor through rename.
use anyhow::{Result, ensure};
use kcoder_config::PrivateDirectory;
use std::{ffi::OsStr, fs::File, io::Cursor, os::unix::fs::MetadataExt};

fn verify_leaf(directory: &PrivateDirectory, file: &File) -> Result<()> {
    let parent = directory.directory_metadata()?;
    let leaf = file.metadata()?;
    // SAFETY: geteuid reads the process identity without dereferencing pointers.
    let uid = unsafe { libc::geteuid() };
    ensure!(
        parent.is_dir()
            && parent.uid() == uid
            && parent.mode() & 0o022 == 0
            && leaf.is_file()
            && leaf.uid() == uid
            && leaf.mode() & 0o077 == 0
            && leaf.nlink() == 1,
        "peer_source_locator_claim_unavailable"
    );
    Ok(())
}

pub(super) fn verify_named(directory: &PrivateDirectory, name: &OsStr, file: &File) -> Result<()> {
    verify_leaf(directory, file)?;
    let held = directory.portable_regular_handle_identity(file)?;
    ensure!(
        directory.portable_regular_identity(name)? == held,
        "peer_source_locator_identity_changed"
    );
    Ok(())
}

pub(super) fn publish(
    directory: &PrivateDirectory,
    name: &OsStr,
    bytes: &[u8],
    verify_owner: impl Fn() -> Result<()>,
) -> Result<File> {
    ensure!(bytes.len() <= 2048, "peer_source_locator_limit");
    let mut claimed = None;
    // RenameNew maps to renameatx_np(RENAME_EXCL) on Darwin. A link/unlink
    // publish would briefly expose a two-link file to strict readers.
    let published = directory.atomic_publish_staged_from_reader(
        name,
        &mut Cursor::new(bytes),
        false,
        Some(0o600),
        |prepared| {
            let entry = prepared.try_clone()?;
            verify_leaf(directory, &entry)?;
            fs2::FileExt::try_lock_exclusive(&entry)?;
            verify_owner()?;
            claimed = Some(entry);
            Ok(())
        },
    );
    let Some(entry) = claimed else {
        published?;
        anyhow::bail!("peer_source_locator_claim_unavailable");
    };
    // Publication can succeed before the directory sync reports an error.
    // Keep the original lock until its exact name has been reconciled.
    let checked = published.and_then(|written| {
        ensure!(written == bytes.len() as u64, "peer_source_locator_limit");
        verify_named(directory, name, &entry)?;
        verify_owner()
    });
    if let Err(error) = checked {
        let _ = remove(directory, name, &entry);
        return Err(error);
    }
    Ok(entry)
}

pub(super) fn remove(directory: &PrivateDirectory, name: &OsStr, entry: &File) -> Result<()> {
    // Only this registration owns this non-reused UUID. A replacement,
    // link, or lost ownership is never permission to unlink by name.
    verify_named(directory, name, entry)?;
    directory.remove_regular_file(name)
}
