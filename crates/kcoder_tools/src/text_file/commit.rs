//! Workspace file publication. A dropped async caller must also disarm its
//! blocking worker, including when a timeout drops the future without an abort.
use super::{
    LineEndings, TextEncoding, TextEncodingHint, TextFile, decode_text_bytes_with_encoding,
    encode_text,
};
use crate::{ToolContext, ToolError};
use anyhow::{Context, Result, ensure};
use kcoder_config::{NativeEntryFacts, PrivateDirectory};
use sha2::{Digest, Sha256};
use std::{
    ffi::OsStr,
    fs::File,
    io::Read,
    path::{Path, PathBuf},
};
use tokio_util::sync::CancellationToken;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct FileTarget {
    path: PathBuf,
    original: Option<NativeEntryFacts>,
    anchor: PathBuf,
    anchor_id: String,
}

struct StagingReader<'a, R> {
    input: &'a mut R,
    token: &'a CancellationToken,
    digest: Sha256,
}

impl<R: Read> Read for StagingReader<'_, R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        if self.token.is_cancelled() {
            // This token is monotonic. The mandatory publication check below
            // rejects the short stage before it can become visible.
            return Ok(0);
        }
        let n = self.input.read(buf)?;
        self.digest.update(&buf[..n]);
        Ok(n)
    }
}

impl FileTarget {
    /// Capture the expected revision before reading, computing edits or waiting
    /// for diagnostics. Resolve existing parent aliases, never the final name.
    pub(crate) fn capture(ctx: &ToolContext, path: &Path) -> Result<Self, String> {
        let name = path.file_name().ok_or("missing file name")?;
        let parent = path.parent().ok_or("missing parent directory")?;
        let resolved = crate::context::policy_path(parent)?.join(name);
        if resolved != path {
            ctx.check_allowed_write_path(&resolved)?;
            if let Some(sandbox) = &ctx.sandbox {
                sandbox.check_path(&resolved, true)?;
            }
        }
        Self::capture_resolved(resolved)
    }

    fn capture_resolved(resolved: PathBuf) -> Result<Self, String> {
        let path = resolved.as_path();
        let original = match NativeEntryFacts::of_path_no_follow(&resolved) {
            Ok(facts) if facts.is_directory => {
                return Err(format!("{} is a directory, not a file.", path.display()));
            }
            Ok(facts) if facts.is_file && !facts.is_link && facts.link_count == 1 => Some(facts),
            Ok(_) => {
                return Err(format!(
                    "{} must be a regular file without links",
                    path.display()
                ));
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
            Err(error) => return Err(format!("failed to stat {}: {error}", path.display())),
        };
        let anchor = resolved
            .ancestors()
            .skip(1)
            .find(|dir| dir.exists())
            .ok_or("no existing parent directory")?
            .to_path_buf();
        let anchor_id = PrivateDirectory::open_existing(&anchor)
            .and_then(|dir| dir.directory_identity())
            .map_err(|error| format!("failed to inspect {}: {error:#}", anchor.display()))?;
        Ok(Self {
            path: resolved,
            original,
            anchor,
            anchor_id,
        })
    }

    pub(crate) fn len(&self) -> Option<u64> {
        self.original.map(|facts| facts.len)
    }

    fn parent(&self) -> &Path {
        self.path.parent().expect("captured parent")
    }

    fn name(&self) -> &OsStr {
        self.path.file_name().expect("captured leaf")
    }

    fn open_parent(&self, create: Option<&CancellationToken>) -> Result<PrivateDirectory> {
        let mut directory = PrivateDirectory::reopen_with_identity(&self.anchor, &self.anchor_id)?;
        for child in self.parent().strip_prefix(&self.anchor)?.iter() {
            if let Some(token) = create {
                check_cancelled(token)?;
            }
            directory = directory.open_child(child, create.is_some())?;
        }
        Ok(directory)
    }

    fn verify(&self, file: &File) -> Result<()> {
        ensure!(
            Some(NativeEntryFacts::of_file(file)?) == self.original,
            "{} changed during this operation. Read it again before editing.",
            self.path.display()
        );
        Ok(())
    }

    fn open_original(&self, dir: &PrivateDirectory) -> Result<File> {
        let file = dir.open_single_link_regular_file(self.name())?;
        self.verify(&file)?;
        Ok(file)
    }

    pub(crate) async fn read(&self, encoding: TextEncodingHint) -> std::io::Result<TextFile> {
        let target = self.clone();
        let bytes = tokio::task::spawn_blocking(move || -> Result<_> {
            let dir = target.open_parent(None)?;
            let mut file = target.open_original(&dir)?;
            let mut bytes = Vec::new();
            file.read_to_end(&mut bytes)?;
            target.verify(&file)?;
            Ok(bytes)
        })
        .await?
        .map_err(std::io::Error::other)?;
        decode_text_bytes_with_encoding(bytes, encoding)
    }

    pub(crate) async fn write_existing(
        &self,
        ctx: &ToolContext,
        content: &str,
        original: &TextFile,
        moved_from: Option<&Self>,
    ) -> Result<String, ToolError> {
        if let Some(physical) = original.mixed_output(content) {
            return self
                .write(
                    ctx,
                    &physical,
                    original.encoding,
                    LineEndings::Lf,
                    moved_from,
                )
                .await;
        }
        self.write(
            ctx,
            content,
            original.encoding,
            original.line_endings,
            moved_from,
        )
        .await
    }

    pub(crate) async fn write(
        &self,
        ctx: &ToolContext,
        content: &str,
        encoding: TextEncoding,
        line_endings: LineEndings,
        moved_from: Option<&Self>,
    ) -> Result<String, ToolError> {
        if ctx.is_aborted() {
            return Err(ToolError::Aborted);
        }
        let bytes = encode_text(content, encoding, line_endings).map_err(|e| {
            ToolError::Execution(format!("failed to write {}: {e}", self.path.display()))
        })?;
        let target = self.clone();
        let source = moved_from.cloned();
        blocking_commit(ctx, move |token| {
            target
                .publish(token, &mut bytes.as_slice(), source.as_ref())
                .with_context(|| format!("failed to write {}", target.path.display()))
        })
        .await
    }

    pub(super) fn publish(
        &self,
        token: &CancellationToken,
        reader: &mut impl Read,
        source: Option<&Self>,
    ) -> Result<String> {
        check_cancelled(token)?;
        let dir = self.open_parent(Some(token))?;
        let identity = dir.directory_identity()?;
        let existing = if self.original.is_some() {
            // Renaming over an unwritable leaf would bypass the old direct
            // write's access check. Open for update without creating/truncating.
            let file = dir.open_read_write_file(self.name(), false)?;
            self.verify(&file)?;
            ensure!(
                !file.metadata()?.permissions().readonly(),
                "file is read-only"
            );
            file.try_lock().context("another writer holds the file")?;
            Some(file)
        } else {
            None
        };
        let source_file = source
            .map(|source| source.open_original(&source.open_parent(None)?))
            .transpose()?;
        let original = existing.as_ref().or(source_file.as_ref());
        check_cancelled(token)?;
        let mut published = None;
        let mut staging = StagingReader {
            input: reader,
            token,
            digest: Sha256::new(),
        };
        dir.atomic_publish_staged_from_reader(
            self.name(),
            &mut staging,
            existing.is_some(),
            original.map(|_| 0o600),
            |stage| {
                check_cancelled(token)?;
                #[cfg(unix)]
                if let Some(file) = original {
                    use std::os::unix::fs::PermissionsExt;
                    let mode = file.metadata()?.permissions().mode() & 0o777;
                    stage.set_permissions(std::fs::Permissions::from_mode(mode))?;
                    stage.sync_all()?;
                }
                PrivateDirectory::reopen_with_identity(self.parent(), &identity)?;
                if existing.is_some() {
                    self.open_original(&dir)?;
                }
                if let Some(source) = source {
                    source.open_original(&source.open_parent(None)?)?;
                    published = Some(NativeEntryFacts::of_file(stage)?);
                }
                check_cancelled(token)
            },
        )?;
        if let (Some(source), Some(stage)) = (source, published) {
            // Finish a committed move in this same worker. Never delete a
            // changed source, or remove the original if the copy was replaced.
            let current = PrivateDirectory::reopen_with_identity(self.parent(), &identity)?;
            let copy =
                NativeEntryFacts::of_file(&current.open_single_link_regular_file(self.name())?)?;
            ensure!(
                (stage.device, stage.file_id, stage.len, stage.modified)
                    == (copy.device, copy.file_id, copy.len, copy.modified),
                "move destination changed; source retained"
            );
            source.remove(None).with_context(|| {
                format!(
                    "destination published but failed to delete {}",
                    source.path.display()
                )
            })?;
        }
        Ok(format!("{:x}", staging.digest.finalize()))
    }

    pub(crate) async fn delete(&self, ctx: &ToolContext) -> Result<(), ToolError> {
        let target = self.clone();
        blocking_commit(ctx, move |token| {
            target
                .remove(Some(token))
                .with_context(|| format!("failed to delete {}", target.path.display()))
        })
        .await
    }

    fn remove(&self, token: Option<&CancellationToken>) -> Result<()> {
        let dir = self.open_parent(None)?;
        let original = self.open_original(&dir)?;
        original
            .try_lock()
            .context("another writer holds the file")?;
        self.open_original(&dir)?;
        if let Some(token) = token {
            check_cancelled(token)?;
        }
        #[cfg(windows)]
        return dir.remove_regular_file_if_handle(self.name(), &original);
        #[cfg(unix)]
        dir.remove_regular_file(self.name())
    }
}

/// A single workspace target, captured without following a final link. Rewind
/// must retain the revision checked in the preview through final publication.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CheckpointTarget(FileTarget);

impl CheckpointTarget {
    pub fn capture(workspace: &Path, path: &Path) -> Result<Self> {
        let root = dunce::canonicalize(workspace)?;
        let relative = dunce::simplified(path)
            .strip_prefix(&root)
            .context("checkpoint outside workspace")?;
        ensure!(
            path.is_absolute()
                && relative.file_name().is_some()
                && relative
                    .components()
                    .all(|part| matches!(part, std::path::Component::Normal(_))),
            "invalid checkpoint target"
        );
        ensure!(
            !relative.components().any(|part| {
                [".git", ".hg", ".svn"]
                    .iter()
                    .any(|s| part.as_os_str().eq_ignore_ascii_case(s))
            }) && !relative.starts_with(".kcoder/sessions"),
            "protected checkpoint target"
        );
        let mut dir = PrivateDirectory::open_existing(&root)?;
        if let Some(parent) = relative.parent() {
            for component in parent.iter() {
                match dir.open_child(component, false) {
                    Ok(child) => dir = child,
                    Err(error)
                        if error.chain().any(|cause| {
                            cause
                                .downcast_ref::<std::io::Error>()
                                .is_some_and(|e| e.kind() == std::io::ErrorKind::NotFound)
                        }) =>
                    {
                        break;
                    }
                    Err(error) => return Err(error),
                }
            }
        }
        let resolved = root.join(relative);
        let observed =
            crate::context::policy_path(resolved.parent().unwrap()).map_err(anyhow::Error::msg)?;
        ensure!(
            dunce::simplified(&observed) == resolved.parent().unwrap(),
            "checkpoint directory changed"
        );
        FileTarget::capture_resolved(resolved)
            .map(Self)
            .map_err(anyhow::Error::msg)
    }

    /// Inspect the captured presence without opening or reading file content.
    pub fn existed(&self) -> bool {
        self.0.original.is_some()
    }

    pub fn current_file(&self) -> Result<Option<File>> {
        if self.0.original.is_none() {
            return Ok(None);
        }
        self.0.open_original(&self.0.open_parent(None)?).map(Some)
    }

    pub fn restore(&self, input: &mut impl Read) -> Result<()> {
        self.0
            .publish(&CancellationToken::new(), input, None)
            .map(|_| ())
    }

    pub fn remove_created(&self) -> Result<()> {
        if self.0.original.is_some() {
            self.0.remove(None)?;
        }
        Ok(())
    }
}

fn check_cancelled(token: &CancellationToken) -> Result<()> {
    if token.is_cancelled() {
        return Err(ToolError::Aborted.into());
    }
    Ok(())
}

pub(super) async fn blocking_commit<T: Send + 'static>(
    ctx: &ToolContext,
    operation: impl FnOnce(&CancellationToken) -> Result<T> + Send + 'static,
) -> Result<T, ToolError> {
    let token = ctx
        .abort_token
        .as_ref()
        .map(CancellationToken::child_token)
        .unwrap_or_default();
    let _guard = token.clone().drop_guard();
    tokio::task::spawn_blocking(move || {
        check_cancelled(&token)?;
        operation(&token)
    })
    .await
    .map_err(|error| ToolError::Execution(error.to_string()))?
    .map_err(|error| {
        error
            .downcast::<ToolError>()
            .unwrap_or_else(|error| ToolError::Execution(format!("{error:#}")))
    })
}

#[cfg(test)]
mod checkpoint_tests {
    use super::*;

    #[test]
    fn checkpoint_publication_uses_only_the_captured_workspace_revision() {
        let root = tempfile::tempdir().unwrap();
        let cwd = dunce::canonicalize(root.path()).unwrap();
        let path = cwd.join("inner/file.txt");
        let empty = CheckpointTarget::capture(&cwd, &path).unwrap();
        empty.restore(&mut b"first".as_slice()).unwrap();
        assert!(empty.restore(&mut b"stale".as_slice()).is_err());
        let original = CheckpointTarget::capture(&cwd, &path).unwrap();
        std::fs::write(&path, "manual edit").unwrap();
        assert!(original.restore(&mut b"older".as_slice()).is_err());
        assert!(original.remove_created().is_err());
        assert_eq!(std::fs::read(&path).unwrap(), b"manual edit");
        assert!(CheckpointTarget::capture(&cwd, &cwd.join("../outside")).is_err());
        assert!(CheckpointTarget::capture(&cwd, &cwd.join(".git/config")).is_err());
        let link = cwd.join("hard-link");
        std::fs::hard_link(&path, &link).unwrap();
        assert!(CheckpointTarget::capture(&cwd, &link).is_err());
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(cwd.join("inner"), cwd.join("alias")).unwrap();
            assert!(CheckpointTarget::capture(&cwd, &cwd.join("alias/another")).is_err());
        }
    }
}
