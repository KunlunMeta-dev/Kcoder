use anyhow::{Context, Result};
use base64::Engine as _;
use serde_json::{Value, json};
use sha2::Digest as _;

use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;
use tokio::io::AsyncReadExt;

pub const MAX_WORKSPACE_TEXT_BYTES: usize = 256 * 1024;
const MAX_WORKSPACE_BINARY_CHUNK_BYTES: usize = 1024 * 1024;
const MAX_WORKSPACE_TREE_SCAN_ENTRIES: usize = 10_000;

pub async fn read_text_file(
    workspace_root: &Path,
    parent: &Path,
    name: &str,
    max_bytes: usize,
) -> Result<Value> {
    let (file_path, directory, leaf, opened) =
        super::workspace_io::file(workspace_root, parent, name)?;
    let (metadata, before_revision) = super::workspace_revision::snapshot(&opened)?;
    let file = tokio::fs::File::from_std(opened);
    let mut bytes = Vec::with_capacity(max_bytes.min(metadata.len() as usize));
    let mut limited = file.take(max_bytes as u64 + 1);
    limited.read_to_end(&mut bytes).await?;
    let opened = limited.into_inner().into_std().await;
    let current = directory.open_regular_file(&leaf)?;
    if super::workspace_revision::revision(&opened)? != before_revision
        || super::workspace_revision::revision(&current)? != before_revision
    {
        anyhow::bail!("workspace file has changed during read; reload the file");
    }
    let truncated = bytes.len() > max_bytes;
    if truncated {
        bytes.truncate(max_bytes);
    }
    let valid_utf8 = std::str::from_utf8(&bytes).is_ok();
    let content = String::from_utf8_lossy(&bytes).into_owned();
    let modified_at = metadata
        .modified()
        .ok()
        .and_then(|value| value.duration_since(UNIX_EPOCH).ok())
        .map(|value| value.as_millis().to_string());
    let revision = format!("sha256:{:x}", sha2::Sha256::digest(&bytes));
    Ok(json!({
        "path": file_path,
        "name": name,
        "content": content,
        "editable": valid_utf8 && !truncated,
        "revision": revision,
        "truncated": truncated,
        "size": metadata.len(),
        "modified_at": modified_at,
    }))
}

pub async fn read_file_chunk(
    workspace_root: &Path,
    parent: &Path,
    name: &str,
    offset: u64,
    expected_revision: Option<&str>,
) -> Result<Value> {
    let (file_path, directory, leaf, opened) =
        super::workspace_io::file(workspace_root, parent, name)?;
    let (metadata, revision) = super::workspace_revision::snapshot(&opened)?;
    let changed = || {
        anyhow::anyhow!(
            "{}: file changed during read; reload the file",
            kcoder_app_protocol::WORKSPACE_FILE_CHANGED
        )
    };
    if expected_revision.is_some_and(|expected| expected != revision) {
        return Err(changed());
    }
    let mut file = tokio::fs::File::from_std(opened);
    tokio::io::AsyncSeekExt::seek(&mut file, std::io::SeekFrom::Start(offset)).await?;
    let mut bytes = vec![0_u8; MAX_WORKSPACE_BINARY_CHUNK_BYTES];
    let bytes_read = file.read(&mut bytes).await?;
    bytes.truncate(bytes_read);
    let file = file.into_std().await;
    if super::workspace_revision::revision(&file)? != revision {
        return Err(changed());
    }
    let current = directory.open_regular_file(&leaf).map_err(|_| changed())?;
    if super::workspace_revision::revision(&current)? != revision {
        return Err(changed());
    }
    let modified_at = metadata
        .modified()
        .ok()
        .and_then(|value| value.duration_since(UNIX_EPOCH).ok())
        .map(|value| value.as_millis().to_string());
    Ok(serde_json::to_value(
        kcoder_app_protocol::WorkspaceFileChunkResult {
            path: file_path.to_string_lossy().into_owned(),
            name: name.into(),
            content_base64: base64::engine::general_purpose::STANDARD.encode(bytes),
            offset,
            eof: offset.saturating_add(bytes_read as u64) >= metadata.len(),
            size: metadata.len(),
            modified_at,
            revision,
        },
    )?)
}

pub async fn write_text_file(
    workspace_root: &Path,
    parent: &Path,
    name: &str,
    expected_revision: &str,
    content: &str,
) -> Result<Value> {
    if content.len() > MAX_WORKSPACE_TEXT_BYTES {
        anyhow::bail!("workspace file content exceeds 256 KiB")
    }
    let (file_path, directory, owned_name, initial) =
        super::workspace_io::file(workspace_root, parent, name)?;
    drop(initial);
    let parent_path = file_path
        .parent()
        .context("workspace file parent is missing")?
        .to_owned();
    let expected = expected_revision.to_owned();
    let saved_content = content.to_owned();
    let content_bytes = saved_content.as_bytes().to_vec();
    let previous_name = format!(
        "{}{}",
        super::workspace_io::PREVIOUS_PREFIX,
        uuid::Uuid::new_v4()
    );
    let previous_path = parent_path.join(&previous_name);
    let saved_metadata = tokio::task::spawn_blocking(move || -> Result<std::fs::Metadata> {
        let _lease = super::workspace_io::writer_lock(&directory)?;
        let mut initial = directory.open_regular_file(&owned_name)?;
        let original_identity = super::workspace_revision::file_identity(&initial)?;
        let (initial_revision, size) = super::workspace_text_revision::read_sync(&mut initial)?;
        if initial_revision != expected {
            if size > MAX_WORKSPACE_TEXT_BYTES as u64 {
                anyhow::bail!("workspace file is larger than the {} KiB preview limit, so this revision came from a truncated preview; refusing to overwrite", MAX_WORKSPACE_TEXT_BYTES / 1024);
            }
            anyhow::bail!("workspace file has changed on disk");
        }
        drop(initial);
        let saved = directory.publish_retaining_previous_with_stage_check(
            &owned_name, &mut content_bytes.as_slice(), previous_name.as_ref(),
            |_original, _stage| {
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    let mut verified = _original.try_clone()?;
                    anyhow::ensure!(super::workspace_revision::file_identity(&verified)? == original_identity
                        && super::workspace_text_revision::read_sync(&mut verified)?.0 == expected,
                        "workspace file changed before staging");
                    let mode = _original.metadata()?.permissions().mode() & 0o777;
                    _stage.set_permissions(std::fs::Permissions::from_mode(mode))?;
                }
                Ok(())
            },
            |current| {
                let mut current = current.try_clone()?;
                let current_identity = super::workspace_revision::file_identity(&current)?;
                let before = super::workspace_revision::revision(&current)?;
                let (revision, _) = super::workspace_text_revision::read_sync(&mut current)?;
                let after = super::workspace_revision::revision(&current)?;
                if current_identity != original_identity || revision != expected || before != after {
                    anyhow::bail!("workspace file has changed on disk; reload before saving");
                }
                Ok(())
            },
        )?;
        Ok(saved.metadata()?)
    }).await.context("workspace writer task failed")??;
    let saved_revision = format!(
        "sha256:{:x}",
        sha2::Sha256::digest(saved_content.as_bytes())
    );
    let modified_at = saved_metadata
        .modified()
        .ok()
        .and_then(|value| value.duration_since(UNIX_EPOCH).ok())
        .map(|value| value.as_millis().to_string());
    Ok(json!({
        "path": file_path,
        "name": name,
        "content": saved_content,
        "editable": true,
        "revision": saved_revision,
        "truncated": false,
        "size": saved_metadata.len(),
        "modified_at": modified_at,
        "previous_version_path": previous_path,
    }))
}

pub async fn create_text_file(
    workspace_root: &Path,
    parent: &Path,
    name: &str,
    content: &str,
) -> Result<Value> {
    if content.len() > MAX_WORKSPACE_TEXT_BYTES {
        anyhow::bail!("workspace file content exceeds 256 KiB")
    }
    super::workspace_io::validate_name(name)?;
    let (_, directory) = super::workspace_io::parent(workspace_root, parent)?;
    let owned_name = name.to_owned();
    let bytes = content.as_bytes().to_vec();
    tokio::task::spawn_blocking(move || -> Result<()> {
        let _lease = super::workspace_io::writer_lock(&directory)?;
        directory.atomic_publish_from_reader(
            owned_name.as_ref(),
            &mut bytes.as_slice(),
            false,
            || Ok(()),
        )?;
        Ok(())
    })
    .await
    .context("workspace creator task failed")??;
    read_text_file(workspace_root, parent, name, MAX_WORKSPACE_TEXT_BYTES).await
}

pub async fn create_workspace_directory(
    workspace_root: &Path,
    parent: &Path,
    name: &str,
) -> Result<Value> {
    let directory = new_entry_path(workspace_root, parent, name).await?;
    tokio::fs::create_dir(&directory)
        .await
        .with_context(|| format!("failed to create {}", directory.display()))?;
    entry_value(&directory, name).await
}

pub async fn rename_entry(
    workspace_root: &Path,
    parent: &Path,
    name: &str,
    new_name: &str,
) -> Result<Value> {
    super::workspace_io::validate_name(name)?;
    super::workspace_io::validate_name(new_name)?;
    let (parent_path, directory) = super::workspace_io::parent(workspace_root, parent)?;
    let destination = parent_path.join(new_name);
    let source_name = name.to_owned();
    let target_name = new_name.to_owned();
    let metadata = tokio::task::spawn_blocking(move || -> Result<std::fs::Metadata> {
        let _lease = super::workspace_io::writer_lock(&directory)?;
        directory.entry_metadata(source_name.as_ref())?;
        directory.rename_no_replace(source_name.as_ref(), target_name.as_ref())?;
        directory.entry_metadata(target_name.as_ref())
    })
    .await
    .context("workspace rename task failed")??;
    Ok(
        json!({"name": new_name, "path": destination, "is_directory": metadata.is_dir(),
        "size": metadata.len(), "modified_at": metadata.modified().ok()
            .and_then(|value| value.duration_since(UNIX_EPOCH).ok()).map(|value| value.as_millis().to_string())}),
    )
}

pub async fn delete_entry(
    workspace_root: &Path,
    parent: &Path,
    name: &str,
    recursive: bool,
) -> Result<Value> {
    super::workspace_io::validate_name(name)?;
    let (_, directory) = super::workspace_io::parent(workspace_root, parent)?;
    let name = name.to_owned();
    tokio::task::spawn_blocking(move || -> Result<()> {
        let _lease = super::workspace_io::writer_lock(&directory)?;
        #[cfg(windows)]
        if !recursive {
            use std::os::windows::fs::MetadataExt;
            let entry = directory.entry_metadata(name.as_ref())?;
            if entry.is_dir() && entry.file_attributes() & 0x400 == 0 {
                return super::workspace_io::remove_empty_workspace_child(
                    &directory,
                    name.as_ref(),
                );
            }
        }
        directory.remove_child_entry(name.as_ref(), recursive)
    })
    .await
    .context("workspace delete task failed")??;
    Ok(json!({"deleted": true}))
}

fn validate_entry_name(name: &str) -> Result<()> {
    super::workspace_io::validate_name(name)
}

pub async fn workspace_parent(workspace_root: &Path, parent: &Path) -> Result<PathBuf> {
    let root = canonicalize_for_client(workspace_root)?;
    let parent = path(&root, parent).await?;
    if !tokio::fs::metadata(&parent).await?.is_dir() {
        anyhow::bail!("workspace entry parent is not a directory")
    }
    Ok(parent)
}

async fn new_entry_path(workspace_root: &Path, parent: &Path, name: &str) -> Result<PathBuf> {
    validate_entry_name(name)?;
    let candidate = workspace_parent(workspace_root, parent).await?.join(name);
    if tokio::fs::try_exists(&candidate).await? {
        anyhow::bail!("workspace entry already exists")
    }
    Ok(candidate)
}

async fn entry_value(path: &Path, name: &str) -> Result<Value> {
    let metadata = tokio::fs::symlink_metadata(path).await?;
    let modified_at = metadata
        .modified()
        .ok()
        .and_then(|value| value.duration_since(UNIX_EPOCH).ok())
        .map(|value| value.as_millis().to_string());
    Ok(json!({
        "name": name,
        "path": path,
        "is_directory": metadata.is_dir(),
        "size": metadata.len(),
        "modified_at": modified_at,
    }))
}

pub async fn tree(workspace_root: &Path, requested: &Path) -> Result<Value> {
    let root = canonicalize_for_client(workspace_root).with_context(|| {
        format!(
            "failed to resolve workspace root {}",
            workspace_root.display()
        )
    })?;
    let directory = path(&root, requested).await?;
    let metadata = tokio::fs::metadata(&directory)
        .await
        .with_context(|| format!("failed to inspect {}", directory.display()))?;
    if !metadata.is_dir() {
        anyhow::bail!("workspace_tree path is not a directory")
    }
    let mut reader = tokio::fs::read_dir(&directory)
        .await
        .with_context(|| format!("failed to list {}", directory.display()))?;
    let mut entries = Vec::new();
    while let Some(entry) = reader.next_entry().await? {
        if super::workspace_io::internal_name(&entry.file_name().to_string_lossy()) {
            continue;
        }
        if entries.len() >= MAX_WORKSPACE_TREE_SCAN_ENTRIES {
            anyhow::bail!("workspace_tree contains more than 10,000 entries")
        }
        let metadata = entry.metadata().await?;
        let modified_at = metadata
            .modified()
            .ok()
            .and_then(|value| value.duration_since(UNIX_EPOCH).ok())
            .map(|value| value.as_millis().to_string());
        entries.push(json!({
            "name": entry.file_name().to_string_lossy(),
            "path": entry.path().to_string_lossy(),
            "is_directory": metadata.is_dir(),
            "size": metadata.len(),
            "modified_at": modified_at,
        }));
    }
    entries.sort_by(|left, right| {
        let left_dir = left["is_directory"].as_bool().unwrap_or(false);
        let right_dir = right["is_directory"].as_bool().unwrap_or(false);
        right_dir.cmp(&left_dir).then_with(|| {
            left["name"]
                .as_str()
                .unwrap_or_default()
                .cmp(right["name"].as_str().unwrap_or_default())
        })
    });
    let result = json!({"path": directory, "entries": entries});
    if serde_json::to_vec(&result)?.len()
        > kcoder_host_transport::protocol_io::MAX_DEVICE_RESULT_BYTES
    {
        anyhow::bail!("workspace_tree response exceeds the gateway transport limit")
    }
    Ok(result)
}

pub async fn list_directories(_workspace_root: &Path, requested: &Path) -> Result<Value> {
    if !requested.is_absolute() {
        anyhow::bail!("directory path must be absolute")
    }
    let directory = canonicalize_for_client(requested)
        .with_context(|| format!("failed to resolve {}", requested.display()))?;
    if !tokio::fs::metadata(&directory).await?.is_dir() {
        anyhow::bail!("workspace path is not a directory")
    }
    let mut reader = tokio::fs::read_dir(&directory).await?;
    let mut directories = Vec::new();
    while let Some(entry) = reader.next_entry().await? {
        if entry.file_type().await?.is_dir() {
            directories.push(entry.file_name().to_string_lossy().into_owned());
        }
    }
    directories.sort();
    Ok(json!(directories))
}

pub async fn create_directory(_workspace_root: &Path, requested: &Path) -> Result<Value> {
    if !requested.is_absolute() {
        anyhow::bail!("directory path must be absolute")
    }
    if tokio::fs::try_exists(requested).await? {
        let existing = canonicalize_for_client(requested)?;
        if !tokio::fs::metadata(&existing).await?.is_dir() {
            anyhow::bail!("workspace path is not a directory")
        }
        return Ok(Value::String(existing.to_string_lossy().into_owned()));
    }
    tokio::fs::create_dir_all(requested).await?;
    let resolved = canonicalize_for_client(requested)?;
    Ok(Value::String(resolved.to_string_lossy().into_owned()))
}

/// Canonicalizes a workspace path for client-facing responses.
///
/// `dunce` keeps ordinary Win32 semantics while dropping the Windows verbatim
/// namespace prefix, so protocol output never carries `\\?\` spellings.
pub fn canonicalize_for_client(path: &Path) -> std::io::Result<PathBuf> {
    dunce::canonicalize(path)
}

pub async fn path(root: &Path, requested: &Path) -> Result<PathBuf> {
    if !requested.is_absolute() {
        anyhow::bail!("workspace path must be absolute")
    }
    let resolved = canonicalize_for_client(requested)
        .with_context(|| format!("failed to resolve {}", requested.display()))?;
    if resolved != root && !resolved.starts_with(root) {
        anyhow::bail!("workspace path is outside the configured workspace")
    }
    Ok(resolved)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn canonicalize_for_client_never_keeps_a_verbatim_prefix() {
        let directory = tempfile::tempdir().unwrap();
        let resolved = canonicalize_for_client(directory.path()).unwrap();
        assert!(
            !resolved.to_string_lossy().starts_with(r"\\?\"),
            "{}",
            resolved.display()
        );
    }

    #[cfg(windows)]
    #[test]
    fn dunce_simplified_strips_windows_namespaces() {
        assert_eq!(
            dunce::simplified(Path::new(r"\\?\C:\Users\dev\project")),
            Path::new(r"C:\Users\dev\project")
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn editing_preserves_ordinary_script_and_private_file_permissions() -> Result<()> {
        use std::os::unix::fs::PermissionsExt;
        let workspace = tempfile::tempdir()?;
        let root = workspace.path();
        for mode in [0o755, 0o700, 0o600, 0o644] {
            let name = format!("启动-{mode}.sh");
            let path = root.join(&name);
            std::fs::write(&path, "echo prior")?;
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(mode))?;
            let snapshot = read_text_file(root, root, &name, 1024).await?;
            write_text_file(
                root,
                root,
                &name,
                snapshot["revision"].as_str().unwrap(),
                "echo updated",
            )
            .await?;
            assert_eq!(
                std::fs::metadata(&path)?.permissions().mode() & 0o7777,
                mode
            );
            assert_eq!(std::fs::read_to_string(path)?, "echo updated");
        }
        Ok(())
    }

    #[tokio::test]
    async fn a_truncated_preview_revision_can_never_overwrite_the_file() {
        let workspace = tempfile::tempdir().unwrap();
        let oversized = "0123456789\n".repeat(MAX_WORKSPACE_TEXT_BYTES / 8);
        assert!(oversized.len() > MAX_WORKSPACE_TEXT_BYTES);
        std::fs::write(workspace.path().join("big.txt"), &oversized).unwrap();

        let preview = read_text_file(
            workspace.path(),
            workspace.path(),
            "big.txt",
            MAX_WORKSPACE_TEXT_BYTES,
        )
        .await
        .unwrap();
        assert_eq!(preview["truncated"], true);
        assert_eq!(preview["editable"], false);
        assert_eq!(
            preview["content"].as_str().unwrap().len(),
            MAX_WORKSPACE_TEXT_BYTES
        );

        // The revision a truncated read can produce never matches the whole
        // file, so the refusal must say why instead of blaming a concurrent
        // edit the user never made.
        let error = write_text_file(
            workspace.path(),
            workspace.path(),
            "big.txt",
            preview["revision"].as_str().unwrap(),
            "short",
        )
        .await
        .unwrap_err()
        .to_string();
        assert!(
            error.contains("truncated preview"),
            "a truncated preview must be named as the reason: {error}"
        );
        assert!(
            !error.contains("changed on disk"),
            "the refusal must not blame a concurrent edit: {error}"
        );
        assert_eq!(
            std::fs::read_to_string(workspace.path().join("big.txt")).unwrap(),
            oversized
        );
    }

    #[tokio::test]
    async fn recursive_deletion_removes_a_previously_edited_directory() -> Result<()> {
        let workspace = tempfile::tempdir()?;
        let root = workspace.path();
        create_workspace_directory(root, root, "dev-notes").await?;
        let folder = root.join("dev-notes");
        let note = "note.txt";
        let created = create_text_file(root, &folder, note, "original").await?;
        let revision = created["revision"].as_str().unwrap();
        write_text_file(root, &folder, note, revision, "updated").await?;
        std::fs::write(folder.join(note), "external")?;
        assert!(
            write_text_file(root, &folder, note, revision, "stale")
                .await
                .is_err()
        );
        rename_entry(root, &folder, note, "final-note.txt").await?;
        delete_entry(root, &folder, "final-note.txt", false).await?;
        delete_entry(root, root, "dev-notes", true).await?;
        assert!(!folder.try_exists()?);
        Ok(())
    }

    #[tokio::test]
    async fn workspace_crud_stays_inside_the_configured_root() {
        let workspace = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();

        create_workspace_directory(workspace.path(), workspace.path(), "created")
            .await
            .unwrap();
        create_text_file(
            workspace.path(),
            &workspace.path().join("created"),
            "note.txt",
            "hello",
        )
        .await
        .unwrap();
        let renamed = rename_entry(
            workspace.path(),
            &workspace.path().join("created"),
            "note.txt",
            "renamed.txt",
        )
        .await
        .unwrap();
        assert_eq!(renamed["name"], "renamed.txt");
        assert_eq!(
            std::fs::read_to_string(workspace.path().join("created/renamed.txt")).unwrap(),
            "hello"
        );

        assert!(
            create_text_file(workspace.path(), outside.path(), "escaped.txt", "bad")
                .await
                .unwrap_err()
                .to_string()
                .contains("outside")
        );
        assert!(
            rename_entry(
                workspace.path(),
                &workspace.path().join("created"),
                "renamed.txt",
                "../escaped.txt",
            )
            .await
            .is_err()
        );

        delete_entry(
            workspace.path(),
            &workspace.path().join("created"),
            "renamed.txt",
            false,
        )
        .await
        .unwrap();
        delete_entry(workspace.path(), workspace.path(), "created", true)
            .await
            .unwrap();
        assert!(!workspace.path().join("created").exists());
    }
}
