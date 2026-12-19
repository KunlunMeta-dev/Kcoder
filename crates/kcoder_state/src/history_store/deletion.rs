//! Durable deletion bindings and verification of their original source identity.

use super::*;

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct DeletionBinding {
    pub(super) workspace: PathBuf,
    pub(super) workspace_identity: kcoder_types::PrivateFileIdentityV1,
    pub(super) history_parent: kcoder_types::PrivateFileIdentityV1,
    pub(super) source_identity: Option<kcoder_types::PrivateFileIdentityV1>,
    pub(super) source_bytes: Option<(u64, String)>,
    pub(super) source_incarnation: uuid::Uuid,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) group: Option<GroupDeletionBinding>,
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct GroupDeletionBinding {
    pub(crate) room: kcoder_types::group_chat::GroupRoomId,
    pub(crate) confirmed_sequence: u64,
    pub(crate) lease: kcoder_config::PortableLeaseIdentity,
    pub(crate) session_directory: String,
}

/// A read-only capability minted from the canonical, durable deleted source.
/// Private fields prevent RPC input from manufacturing deletion authority.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DeletedHistoryProof {
    history_path: PathBuf,
    thread_id: String,
    pub(super) binding: DeletionBinding,
    record_sha256: String,
}

impl DeletedHistoryProof {
    pub fn thread_id(&self) -> &str {
        &self.thread_id
    }

    pub fn is_group(&self) -> bool {
        self.binding.group.is_some()
    }

    pub(crate) fn group(&self) -> Option<&GroupDeletionBinding> {
        self.binding.group.as_ref()
    }

    pub fn sha256(&self) -> &str {
        &self.record_sha256
    }

    pub fn verify(&self, history_path: &Path, workspace: &Path) -> Result<()> {
        anyhow::ensure!(
            read_deletion_proof(history_path, workspace)?.as_ref() == Some(self),
            "deleted history proof changed"
        );
        Ok(())
    }
}

#[cfg(target_os = "linux")]
pub(super) fn workspace_deletion_identity(
    path: &Path,
) -> Result<kcoder_types::PrivateFileIdentityV1> {
    use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
    let file = fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC)
        .open(path)?;
    let metadata = file.metadata()?;
    Ok(kcoder_types::PrivateFileIdentityV1 {
        version: 1,
        kind: kcoder_types::PrivateFileKind::Directory,
        native: kcoder_types::PrivateNativeFileIdentity::Linux {
            device: metadata.dev(),
            inode: metadata.ino(),
        },
    })
}

/// The workspace directory itself, opened without following a reparse point.
#[cfg(windows)]
pub(super) fn workspace_deletion_identity(
    path: &Path,
) -> Result<kcoder_types::PrivateFileIdentityV1> {
    let facts = kcoder_config::NativeEntryFacts::of_path_no_follow(path)?;
    anyhow::ensure!(
        facts.is_directory && !facts.is_link,
        "workspace is not an ordinary directory"
    );
    Ok(windows_identity(
        kcoder_types::PrivateFileKind::Directory,
        &facts,
    ))
}

#[cfg(windows)]
pub(super) fn windows_identity(
    kind: kcoder_types::PrivateFileKind,
    facts: &kcoder_config::NativeEntryFacts,
) -> kcoder_types::PrivateFileIdentityV1 {
    kcoder_types::PrivateFileIdentityV1 {
        version: 1,
        kind,
        native: kcoder_types::PrivateNativeFileIdentity::Windows {
            volume: facts.device,
            index: facts.file_id,
        },
    }
}

#[cfg(not(any(target_os = "linux", windows)))]
pub(super) fn workspace_deletion_identity(_: &Path) -> Result<kcoder_types::PrivateFileIdentityV1> {
    anyhow::bail!("durable history deletion proof unavailable on this platform")
}

#[cfg(target_os = "linux")]
pub(super) fn history_parent_identity(
    directory: &PrivateDirectory,
) -> Result<kcoder_types::PrivateFileIdentityV1> {
    use std::os::unix::fs::MetadataExt;
    let metadata = directory.directory_metadata()?;
    anyhow::ensure!(metadata.is_dir(), "history parent is not a directory");
    // Ordinary State directories retain their existing mode. Retention's
    // private-directory policy does not apply to this source identity witness.
    Ok(kcoder_types::PrivateFileIdentityV1 {
        version: 1,
        kind: kcoder_types::PrivateFileKind::Directory,
        native: kcoder_types::PrivateNativeFileIdentity::Linux {
            device: metadata.dev(),
            inode: metadata.ino(),
        },
    })
}

#[cfg(windows)]
pub(super) fn history_parent_identity(
    directory: &PrivateDirectory,
) -> Result<kcoder_types::PrivateFileIdentityV1> {
    let facts = directory.native_facts()?;
    anyhow::ensure!(facts.is_directory, "history parent is not a directory");
    Ok(windows_identity(
        kcoder_types::PrivateFileKind::Directory,
        &facts,
    ))
}

#[cfg(not(any(target_os = "linux", windows)))]
pub(super) fn history_parent_identity(
    _: &PrivateDirectory,
) -> Result<kcoder_types::PrivateFileIdentityV1> {
    anyhow::bail!("history directory identity unavailable on this platform")
}

pub(crate) fn read_deletion_proof(
    path: &Path,
    workspace: &Path,
) -> Result<Option<DeletedHistoryProof>> {
    use sha2::{Digest, Sha256};
    let (directory, name) = open_parent_with_create(path, false)?;
    let Some(record) = read_source_record(&directory, &name)? else {
        return Ok(None);
    };
    if !record.deleted {
        return Ok(None);
    }
    let binding = record
        .deletion
        .clone()
        .context("legacy deleted source has no bound proof")?;
    let parent_path = path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let canonical_workspace =
        verify_deletion_binding(&directory, &record, &binding, workspace, parent_path)?;
    verify_deleted_source_presence(&directory, &name, &binding)?;
    let sources = directory.open_child(&source_directory_name(&name)?, false)?;
    let mut bytes = Vec::new();
    sources
        .open_regular_file(OsStr::new(SOURCE_RECORD_FILE))?
        .take(4097)
        .read_to_end(&mut bytes)?;
    anyhow::ensure!(bytes.len() <= 4096, "deleted source proof is oversized");
    // Compare the actual bytes, including their complete source binding.
    let reread: SourceRecord = serde_json::from_slice(&bytes)?;
    anyhow::ensure!(reread == record, "deleted source changed while reading");
    anyhow::ensure!(
        verify_deletion_binding(&directory, &record, &binding, workspace, parent_path)?
            == canonical_workspace,
        "workspace changed while reading deleted source proof"
    );
    Ok(Some(DeletedHistoryProof {
        history_path: dunce::canonicalize(path.parent().context("history parent missing")?)?
            .join(&name),
        thread_id: crate::session_persistence::session_id_from_history_path(path)?,
        binding,
        record_sha256: format!("{:x}", Sha256::digest(&bytes)),
    }))
}
