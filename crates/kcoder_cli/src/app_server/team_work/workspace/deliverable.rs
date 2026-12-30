//! Validate one explicitly selected file at completion and at handoff.
//! Neither the bytes nor an OS diagnostic leave this boundary.

use anyhow::{Result, anyhow, ensure};
use kcoder_cli_storage::private_files::error_is_not_found;
use kcoder_config::{PortableLeaseIdentity, PrivateDirectory};
use kcoder_workspace_resources::{workspace_io, workspace_revision};
use sha2::{Digest, Sha256};
use std::{ffi::OsStr, fs::File, io::Read, path::Path};
use tokio::sync::Semaphore;

const MAX_BYTES: u64 = 16 * 1024 * 1024;
static READERS: Semaphore = Semaphore::const_new(4);

fn unavailable() -> anyhow::Error {
    anyhow!("team_file_unverifiable")
}

pub(super) fn verify(workspace: &Path, relative: &str) -> Result<String> {
    verify_stamped(workspace, relative).map(|(digest, _)| digest)
}

/// Return the content digest and the revision of that exact observation.
/// A subsequent open cannot be used to supply the original revision.
pub(super) fn verify_stamped(workspace: &Path, relative: &str) -> Result<(String, String)> {
    observe(workspace, relative, digest)
}

fn digest(file: &File, length: u64) -> Result<String> {
    let mut sha = Sha256::new();
    let read = std::io::copy(&mut file.take(length + 1), &mut sha)?;
    ensure!(read == length, "team_file_unverifiable");
    Ok(format!("{:x}", sha.finalize()))
}

/// Git tracks the owner executable bit on Unix. Read it on the same
/// checked handle as the bytes; a mode-only patch changes the outcome.
pub(super) fn git_effect(workspace: &Path, relative: &str) -> Result<String> {
    observe(workspace, relative, |file, length| {
        let hash = digest(file, length)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if file.metadata()?.permissions().mode() & 0o100 != 0 {
                return Ok(format!("100755:{hash}"));
            }
        }
        Ok(hash)
    })
    .map(|(effect, _)| effect)
}

/// A metadata-only fence for the final admission check. No payload read.
pub(super) fn stamp(workspace: &Path, relative: &str) -> Result<String> {
    observe(workspace, relative, |_, _| Ok(())).map(|(_, stamp)| stamp)
}

/// Called only on a blocking worker. Wait for capacity before acquiring any
/// file handles, without treating temporary contention as failed validation.
fn observe<T>(
    workspace: &Path,
    relative: &str,
    inspect: impl FnOnce(&File, u64) -> Result<T>,
) -> Result<(T, String)> {
    ensure!(
        workspace.is_absolute()
            && relative.trim() == relative
            && (1..=1024).contains(&relative.len())
            && relative
                .split('/')
                .all(|part| !part.contains(':') && workspace_io::validate_name(part).is_ok()),
        "team_file_unverifiable"
    );
    let _permit = futures::executor::block_on(READERS.acquire()).map_err(|_| unavailable())?;
    let root = PrivateDirectory::open_existing(workspace).map_err(|_| unavailable())?;
    let expected = root
        .portable_directory_handle_identity()
        .map_err(|_| unavailable())?;
    let file = Source::open(root, relative).map_err(|err| {
        if error_is_not_found(&err) {
            anyhow!("team_file_missing")
        } else {
            unavailable()
        }
    })?;
    file.inspect(workspace, relative, &expected, inspect)
        .map_err(|_| unavailable())
}

struct Source {
    parent: PrivateDirectory,
    file: File,
}

impl Source {
    fn open(mut parent: PrivateDirectory, relative: &str) -> Result<Self> {
        // workspace_io::file intentionally resolves in-workspace aliases.
        // A declared deliverable must instead name the ordinary entry itself.
        let name = if let Some((path, name)) = relative.rsplit_once('/') {
            for part in path.split('/') {
                parent = parent
                    .open_entry_handle(OsStr::new(part))?
                    .open_child_directory()?;
            }
            name
        } else {
            relative
        };
        let leaf = OsStr::new(name);
        let file = {
            let entry = parent.open_entry_handle(leaf)?;
            let (identity, links) = entry.observe_regular_metadata()?;
            ensure!(links == 1, "team_file_unverifiable");
            let file = parent.open_single_link_regular_file(leaf)?;
            ensure!(
                PortableLeaseIdentity::from_regular_handle(&file)? == identity,
                "team_file_unverifiable"
            );
            file
        };
        Ok(Self { parent, file })
    }

    fn inspect<T>(
        &self,
        workspace: &Path,
        relative: &str,
        expected: &PortableLeaseIdentity,
        inspect: impl FnOnce(&File, u64) -> Result<T>,
    ) -> Result<(T, String)> {
        let (metadata, revision) = workspace_revision::snapshot(&self.file)?;
        ensure!(metadata.len() <= MAX_BYTES, "team_file_unverifiable");
        let parent = self.parent.portable_directory_handle_identity()?;
        let file = PortableLeaseIdentity::from_regular_handle(&self.file)?;
        let observed = inspect(&self.file, metadata.len())?;

        // Reopen through the authorized root, since a retained parent alone
        // cannot tell whether it has been renamed out of the workspace.
        let root = PrivateDirectory::open_existing(workspace)?;
        ensure!(
            root.portable_directory_handle_identity()? == *expected,
            "team_file_unverifiable"
        );
        let current = Self::open(root, relative)?;
        ensure!(
            parent == current.parent.portable_directory_handle_identity()?
                && file == PortableLeaseIdentity::from_regular_handle(&current.file)?
                && workspace_revision::revision(&current.file)? == revision
                && workspace_revision::revision(&self.file)? == revision,
            "team_file_unverifiable"
        );
        let encoded = serde_json::to_vec(&(expected, parent, file, revision))?;
        Ok((observed, format!("{:x}", Sha256::digest(encoded))))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn verifies_exact_bytes_and_rechecks_the_declared_name_on_handoff() -> Result<()> {
        let scratch = tempfile::tempdir()?;
        let root = scratch.path().canonicalize()?;
        let relative = "中文目录/交付 成果.bin";
        assert_eq!(
            verify(&root, relative).unwrap_err().to_string(),
            "team_file_missing"
        );
        fs::create_dir(root.join("中文目录"))?;
        assert_eq!(
            verify(&root, relative).unwrap_err().to_string(),
            "team_file_missing"
        );
        let path = root.join(relative);
        fs::write(&path, b"abc")?;
        assert_eq!(
            verify(&root, relative)?,
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        let data = [0xff, 0, b'\n'];
        fs::write(&path, data)?;
        assert_eq!(
            verify(&root, relative)?,
            format!("{:x}", Sha256::digest(data))
        );
        fs::remove_file(path)?;
        assert_eq!(
            verify(&root, relative).unwrap_err().to_string(),
            "team_file_missing"
        );
        Ok(())
    }

    #[test]
    fn rejects_aliases_traversal_and_non_files_without_leaking_paths() -> Result<()> {
        let scratch = tempfile::tempdir()?;
        let root = scratch.path().canonicalize()?;
        fs::create_dir(root.join("sub"))?;
        fs::write(root.join("private.txt"), b"private content")?;
        let absolute = root.join("private.txt");
        for relative in [
            "",
            ".",
            "..",
            "sub",
            "./private.txt",
            "sub/../private.txt",
            "sub/./file",
            "private.txt/",
            "sub//file",
            " private.txt",
            "private.txt ",
            "/private.txt",
            "../private.txt",
            "x\0.txt",
            "D:/private.txt",
            "D:private.txt",
            "private.txt:stream",
            r"sub\private.txt",
            r"\\host\share\private.txt",
            ".kcoder-workspace-write.lock",
            ".kcoder-previous-data",
            absolute.to_str().unwrap(),
            &"文".repeat(342),
        ] {
            assert_eq!(
                format!("{:#}", verify(&root, relative).unwrap_err()),
                "team_file_unverifiable"
            );
        }
        fs::hard_link(&absolute, root.join("other"))?;
        assert!(verify(&root, "private.txt").is_err());
        assert!(verify(&root, "other").is_err());
        Ok(())
    }

    #[test]
    fn file_size_limit_is_inclusive_and_growth_is_rejected() -> Result<()> {
        let scratch = tempfile::tempdir()?;
        let root = scratch.path().canonicalize()?;
        let path = root.join("large.bin");
        let file = fs::File::create(&path)?;
        assert_eq!(
            verify(&root, "large.bin")?,
            format!("{:x}", Sha256::digest([]))
        );
        file.set_len(MAX_BYTES)?;
        assert_eq!(verify(&root, "large.bin")?.len(), 64);
        file.set_len(MAX_BYTES + 1)?;
        assert_eq!(
            verify(&root, "large.bin").unwrap_err().to_string(),
            "team_file_unverifiable"
        );
        Ok(())
    }

    #[test]
    fn a_replaced_parent_cannot_substitute_identical_bytes() -> Result<()> {
        let scratch = tempfile::tempdir()?;
        let root = scratch.path().canonicalize()?;
        fs::create_dir(root.join("sub"))?;
        fs::write(root.join("sub/file"), b"abc")?;
        let directory = PrivateDirectory::open_existing(&root)?;
        let expected = directory.portable_directory_handle_identity()?;
        let source = Source::open(directory, "sub/file")?;
        fs::rename(root.join("sub"), root.join("retired"))?;
        fs::create_dir(root.join("sub"))?;
        fs::write(root.join("sub/file"), b"abc")?;
        assert!(
            source
                .inspect(&root, "sub/file", &expected, |_, _| Ok(()))
                .is_err()
        );
        Ok(())
    }

    #[test]
    fn admission_stamp_tracks_the_file_hashed_at_prepare_time() -> Result<()> {
        let scratch = tempfile::tempdir()?;
        let root = scratch.path().canonicalize()?;
        let path = root.join("output");
        fs::write(&path, b"abc")?;
        let (digest, before) = verify_stamped(&root, "output")?;
        assert_eq!(stamp(&root, "output")?, before);
        fs::rename(&path, root.join("earlier"))?;
        fs::write(&path, b"abc")?;
        assert_ne!(stamp(&root, "output")?, before);
        assert_eq!(verify(&root, "output")?, digest);
        assert!(
            observe(&root, "output", |_, _| {
                fs::write(&path, b"changed")?;
                Ok(())
            })
            .is_err()
        );
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn refuses_links_even_inside_the_workspace_and_special_files() -> Result<()> {
        use std::os::unix::{ffi::OsStrExt, fs::symlink, net::UnixListener};
        let scratch = tempfile::tempdir()?;
        let base = scratch.path().canonicalize()?;
        let root = base.join("root");
        fs::create_dir_all(root.join("sub"))?;
        fs::write(root.join("sub/plain"), b"abc")?;
        fs::write(base.join("outside"), b"private")?;
        symlink("sub/plain", root.join("internal"))?;
        symlink("../outside", root.join("external"))?;
        symlink("sub", root.join("alias"))?;
        symlink(&root, base.join("root-alias"))?;
        let _socket = UnixListener::bind(root.join("socket"))?;
        let fifo = std::ffi::CString::new(root.join("fifo").as_os_str().as_bytes())?;
        // SAFETY: the path is a live NUL-terminated string in our private fixture.
        assert_eq!(unsafe { libc::mkfifo(fifo.as_ptr(), 0o600) }, 0);
        for path in ["internal", "external", "alias/plain", "socket", "fifo"] {
            assert_eq!(
                verify(&root, path).unwrap_err().to_string(),
                "team_file_unverifiable"
            );
        }
        assert!(verify(&base.join("root-alias"), "sub/plain").is_err());
        Ok(())
    }
}
