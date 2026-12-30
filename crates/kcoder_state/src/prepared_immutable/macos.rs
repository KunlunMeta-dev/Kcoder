//! Darwin has no O_TMPFILE. Keep the original descriptor inside the private
//! directory until the owner commits its intent, then use RENAME_EXCL.
use super::*;
use std::os::unix::fs::PermissionsExt;

pub(super) struct Staged {
    directory: PrivateDirectory,
    temporary: Option<OsString>,
    held: File,
    pub(super) identity: PortableLeaseIdentity,
    pub(super) byte_len: u64,
}

impl Staged {
    pub(super) fn prepare(
        directory: &PrivateDirectory,
        reader: &mut impl Read,
        limit: u64,
    ) -> Result<Self> {
        let directory = directory.duplicate_handle()?;
        let temporary = OsString::from(format!(".kcoder-stage-{}", uuid::Uuid::new_v4()));
        let held = directory.open_read_write_file(&temporary, true)?;
        held.set_permissions(std::fs::Permissions::from_mode(0o600))?;
        let identity = directory.portable_regular_handle_identity(&held)?;
        let mut staged = Self {
            directory,
            temporary: Some(temporary),
            held,
            identity,
            byte_len: 0,
        };
        let copied = std::io::copy(&mut reader.take(limit + 1), &mut staged.held);
        staged.byte_len = staged.held.metadata()?.len();
        ensure!(copied? == staged.byte_len, "staged length changed");
        ensure!(
            staged.byte_len <= limit,
            "immutable stream exceeds size limit"
        );
        staged.held.sync_all()?;
        staged.verify()?;
        Ok(staged)
    }

    fn verify(&self) -> Result<&OsStr> {
        let name = self.temporary.as_deref().context("staged name lost")?;
        self.directory.verify_private_directory()?;
        ensure!(
            self.directory
                .portable_regular_handle_identity(&self.held)?
                == self.identity
                && self.directory.portable_regular_identity(name)? == self.identity
                && self.held.metadata()?.len() == self.byte_len,
            "staged file changed"
        );
        Ok(name)
    }

    pub(super) fn publish(mut self, target: &OsStr) -> Result<File> {
        let file = self.held.try_clone()?;
        let source = self.verify()?;
        self.directory.rename_no_replace(source, target)?;
        self.temporary = None;
        ensure!(
            self.directory.portable_regular_identity(target)? == self.identity,
            "published file changed"
        );
        Ok(file)
    }
}

impl Drop for Staged {
    fn drop(&mut self) {
        // A missing, renamed or substituted leaf does not belong to this call.
        if let Ok(name) = self.verify() {
            let _ = self.directory.remove_regular_file(name);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exclusive_publish_keeps_the_original_destination_and_cleans_our_stage() -> Result<()> {
        let tmp = kcoder_config::create_private_temp_dir("project-mac-exclusive")?;
        let directory = PrivateDirectory::open_existing(tmp.path())?;
        let target = OsStr::new("existing");
        directory.atomic_replace(target, b"original")?;
        let staged = Staged::prepare(&directory, &mut &b"conflict"[..], 8)?;
        let temp_path = tmp.path().join(staged.verify()?);
        assert!(staged.publish(target).is_err());
        assert!(!temp_path.exists());
        assert_eq!(std::fs::read(tmp.path().join(target))?, b"original");
        Ok(())
    }

    #[test]
    fn replaced_stage_never_becomes_a_payload_and_is_not_removed() -> Result<()> {
        let tmp = kcoder_config::create_private_temp_dir("project-mac-stage")?;
        let directory = PrivateDirectory::open_existing(tmp.path())?;
        let staged = Staged::prepare(&directory, &mut &b"ours"[..], 4)?;
        let temp_path = tmp.path().join(staged.verify()?);
        std::fs::rename(&temp_path, tmp.path().join("held"))?;
        std::fs::write(&temp_path, b"peer")?;
        assert!(staged.publish(OsStr::new("payload")).is_err());
        assert!(!tmp.path().join("payload").exists());
        assert_eq!(std::fs::read(temp_path)?, b"peer");
        Ok(())
    }
}
