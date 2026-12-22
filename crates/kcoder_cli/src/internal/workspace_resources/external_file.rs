//! Read-only file previews scoped to the current profile's registered roots.

use crate::{managed_worktrees::ClientWorkspaceStore, workspace_io::validate_name};
use anyhow::{Context, Result, ensure};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use kcoder_app_protocol::{DeviceExecuteParams, DeviceExecuteResult};
use kcoder_config::{NativeEntryFacts, PrivateDirectory};
use serde_json::json;
use std::{
    fs::File,
    io::{Read, Seek, SeekFrom},
    path::{Component, Path, PathBuf},
};

const CHUNK_BYTES: u64 = 256 * 1024;
const MAX_TEXT_BYTES: u64 = 512 * 1024;
const MAX_DOCUMENT_BYTES: u64 = 32 * 1024 * 1024;

pub async fn execute(
    store: ClientWorkspaceStore,
    params: DeviceExecuteParams,
) -> Result<DeviceExecuteResult> {
    tokio::task::spawn_blocking(move || execute_blocking(&store, &params)).await?
}

fn execute_blocking(
    store: &ClientWorkspaceStore,
    params: &DeviceExecuteParams,
) -> Result<DeviceExecuteResult> {
    let stdout = match params.command_key.as_str() {
        "workspace_external_file_locate" => {
            let raw = params
                .path
                .as_deref()
                .context("external_file_invalid_path")?;
            let path = Path::new(raw);
            check_local_path(raw)?;
            let (root, generation) = registered_root(store, path)?;
            let relative = path.strip_prefix(&root)?;
            let directory =
                PrivateDirectory::open_existing(&root).context("external_file_unavailable")?;
            json!({
                "root": root,
                "rootIdentity": format!("{}|{generation}", directory.directory_identity()?),
                "relative": relative,
            })
        }
        "workspace_external_file_read" => {
            let [root_identity, relative, kind, offset] = params.args.as_slice() else {
                anyhow::bail!("external_file_invalid_path")
            };
            let raw = params
                .path
                .as_deref()
                .context("external_file_invalid_path")?;
            check_local_path(raw)?;
            let root = Path::new(raw);
            let relative = Path::new(relative);
            let names = relative_names(relative)?;
            let path = root.join(relative);
            let (authorized_root, generation) = registered_root(store, &path)?;
            let (directory_identity, expected_generation) = root_identity
                .rsplit_once('|')
                .context("external_file_root_changed")?;
            ensure!(
                authorized_root == root
                    && expected_generation.parse::<u64>().ok() == Some(generation),
                "external_file_root_changed"
            );
            let directory = PrivateDirectory::reopen_with_identity(root, directory_identity)
                .context("external_file_root_changed")?;
            let (mut file, parent_ids) = open_leaf(&directory, &names)?;
            let facts = NativeEntryFacts::of_file(&file)?;
            ensure!(
                facts.is_file
                    && !facts.is_link
                    && facts.link_count == 1
                    && facts.device == directory.native_facts()?.device,
                "external_file_unavailable"
            );
            let offset = offset
                .parse::<u64>()
                .context("external_file_invalid_offset")?;
            let limit = match kind.as_str() {
                "text" => MAX_TEXT_BYTES,
                "binary" => MAX_DOCUMENT_BYTES,
                _ => anyhow::bail!("external_file_invalid_type"),
            };
            ensure!(facts.len <= limit, "external_file_too_large");
            let revision = format!(
                "{}:{}:{}:{:?}:{:?}",
                facts.device, facts.file_id, facts.len, facts.modified, facts.changed
            );
            ensure!(
                offset <= facts.len && (kind != "text" || offset == 0),
                "external_file_invalid_offset"
            );
            ensure!(
                match params.expected_revision.as_deref() {
                    Some(expected) => expected == revision,
                    None => offset == 0,
                },
                "external_file_changed"
            );
            let count = if kind == "text" {
                facts.len
            } else {
                (facts.len - offset).min(CHUNK_BYTES)
            };
            let mut bytes = vec![0; count as usize];
            file.seek(SeekFrom::Start(offset))?;
            file.read_exact(&mut bytes)
                .context("external_file_changed")?;
            if kind == "text" {
                std::str::from_utf8(&bytes).context("external_file_invalid_utf8")?;
            }

            // Reopen by name to detect a replaced root, an ancestor rename or a
            // replaced leaf. Each read holds a bounded snapshot of one revision.
            let current = PrivateDirectory::reopen_with_identity(root, directory_identity)
                .context("external_file_root_changed")?;
            let (current_file, current_parent_ids) = open_leaf(&current, &names)?;
            ensure!(
                facts == NativeEntryFacts::of_file(&file)?
                    && facts == NativeEntryFacts::of_file(&current_file)?
                    && parent_ids == current_parent_ids,
                "external_file_changed"
            );
            ensure!(
                registered_root(store, &path)? == (authorized_root, generation),
                "external_file_root_changed"
            );
            json!({
                "root": root,
                "rootIdentity": root_identity,
                "revision": revision,
                "offset": offset,
                "size": facts.len,
                "contentBase64": STANDARD.encode(&bytes),
                "eof": offset + count == facts.len,
            })
        }
        _ => anyhow::bail!("external_file_invalid_type"),
    };
    Ok(DeviceExecuteResult {
        success: true,
        exit_code: 0,
        stdout,
        stderr: String::new(),
    })
}

fn registered_root(store: &ClientWorkspaceStore, path: &Path) -> Result<(PathBuf, u64)> {
    let state = store.load();
    let mut candidates = state.records.values().filter_map(|record| {
        let root = Path::new(&record.workspace_path);
        let relative = path.strip_prefix(root).ok()?;
        if relative.as_os_str().is_empty() || check_local_path(&record.workspace_path).is_err() {
            return None;
        }
        Some((root, record.created_at))
    });
    let Some(first) = candidates.next() else {
        anyhow::bail!("external_file_outside_workspace");
    };
    let (root, generation) = candidates.fold(first, |current, candidate| {
        if candidate.0.components().count() > current.0.components().count() {
            candidate
        } else {
            current
        }
    });
    Ok((root.to_owned(), generation))
}

fn check_local_path(raw: &str) -> Result<()> {
    let path = Path::new(raw);
    ensure!(
        raw.len() <= 32767
            && path.is_absolute()
            && !raw.chars().any(char::is_control)
            && !raw
                .split(['/', '\\'])
                .any(|part| matches!(part, "." | "..")),
        "external_file_invalid_path"
    );
    #[cfg(windows)]
    {
        use std::path::Prefix;
        let Some(Component::Prefix(prefix)) = path.components().next() else {
            anyhow::bail!("external_file_invalid_path");
        };
        let Prefix::Disk(letter) = prefix.kind() else {
            anyhow::bail!("external_file_invalid_path");
        };
        ensure!(!raw[2..].contains(':'), "external_file_invalid_path");
        let volume = [u16::from(letter), u16::from(b':'), u16::from(b'\\'), 0];
        // SAFETY: volume is a NUL-terminated local drive root.
        let drive_type =
            unsafe { windows_sys::Win32::Storage::FileSystem::GetDriveTypeW(volume.as_ptr()) };
        ensure!(drive_type == 3, "external_file_not_local");
    }
    #[cfg(not(windows))]
    ensure!(
        !raw.starts_with("//") && !raw.contains([':', '\\']),
        "external_file_invalid_path"
    );
    Ok(())
}

fn relative_names(path: &Path) -> Result<Vec<&str>> {
    let raw = path.to_str().context("external_file_invalid_path")?;
    ensure!(
        raw.len() <= 32767
            && !raw.contains(':')
            && !raw
                .split(['/', '\\'])
                .any(|part| matches!(part, "." | "..")),
        "external_file_invalid_path"
    );
    path.components()
        .map(|component| {
            let Component::Normal(name) = component else {
                anyhow::bail!("external_file_invalid_path");
            };
            let name = name.to_str().context("external_file_invalid_path")?;
            validate_name(name).context("external_file_invalid_path")?;
            Ok(name)
        })
        .collect()
}

fn open_leaf(root: &PrivateDirectory, names: &[&str]) -> Result<(File, Vec<String>)> {
    let (leaf, ancestors) = names.split_last().context("external_file_invalid_path")?;
    let volume = root.native_facts()?.device;
    let mut parents = Vec::new();
    let mut parent = None;
    for name in ancestors {
        let directory = parent
            .as_ref()
            .unwrap_or(root)
            .open_child(name.as_ref(), false)
            .context("external_file_unavailable")?;
        ensure!(
            directory.native_facts()?.device == volume,
            "external_file_unavailable"
        );
        parents.push(directory.directory_identity()?);
        parent = Some(directory);
    }
    let file = parent
        .as_ref()
        .unwrap_or(root)
        .open_single_link_regular_file(leaf.as_ref())
        .context("external_file_unavailable")?;
    Ok((file, parents))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::managed_worktrees::ClientWorkspaceRecord;
    use std::fs;

    struct Fixture {
        _temp: tempfile::TempDir,
        store: ClientWorkspaceStore,
        root: PathBuf,
    }

    impl Fixture {
        fn new() -> Self {
            let temp = tempfile::tempdir().unwrap();
            let base = dunce::canonicalize(temp.path()).unwrap();
            let root = base.join("workspace");
            fs::create_dir(&root).unwrap();
            let store = ClientWorkspaceStore::from_client_storage_root(base.join("client"));
            let fixture = Self {
                _temp: temp,
                store,
                root,
            };
            fixture.register(&fixture.root);
            fixture
        }

        fn register(&self, root: &Path) {
            let mut state = self.store.load();
            let workspace_path = root.to_string_lossy().into_owned();
            state.records.insert(
                workspace_path.clone(),
                ClientWorkspaceRecord {
                    workspace_path,
                    created_at: 1,
                    ..ClientWorkspaceRecord::default()
                },
            );
            self.store.save(&state).unwrap();
        }

        fn locate(&self, path: &Path) -> Result<serde_json::Value> {
            execute_blocking(
                &self.store,
                &DeviceExecuteParams {
                    command_key: "workspace_external_file_locate".into(),
                    path: Some(path.to_string_lossy().into_owned()),
                    ..Default::default()
                },
            )
            .map(|result| result.stdout)
        }

        fn read(
            &self,
            found: &serde_json::Value,
            kind: &str,
            offset: u64,
            revision: Option<&str>,
        ) -> Result<serde_json::Value> {
            execute_blocking(
                &self.store,
                &DeviceExecuteParams {
                    command_key: "workspace_external_file_read".into(),
                    path: Some(found["root"].as_str().unwrap().into()),
                    args: vec![
                        found["rootIdentity"].as_str().unwrap().into(),
                        found["relative"].as_str().unwrap().into(),
                        kind.into(),
                        offset.to_string(),
                    ],
                    expected_revision: revision.map(str::to_owned),
                    ..Default::default()
                },
            )
            .map(|result| result.stdout)
        }
    }

    #[test]
    fn selects_deepest_registered_root_without_registering_a_new_one() {
        let fixture = Fixture::new();
        let deep = fixture.root.join("nested");
        fs::create_dir(&deep).unwrap();
        fixture.register(&deep);
        let bytes = fs::read(fixture.store.storage_path()).unwrap();
        let path = deep.join("中文 file.md");
        fs::write(&path, "hello").unwrap();
        let found = fixture.locate(&path).unwrap();
        assert_eq!(found["root"], deep.to_string_lossy().as_ref());
        assert_eq!(found["relative"], "中文 file.md");
        let data = fixture.read(&found, "text", 0, None).unwrap();
        assert_eq!(data["contentBase64"], STANDARD.encode(b"hello"));
        assert_eq!(data["eof"], true);
        assert!(
            fixture
                .locate(
                    &fixture
                        .root
                        .with_file_name("workspace-other")
                        .join("file.md")
                )
                .is_err()
        );
        assert_eq!(fs::read(fixture.store.storage_path()).unwrap(), bytes);
    }

    #[test]
    fn rejects_new_root_identity_and_revoked_registration() {
        let fixture = Fixture::new();
        let path = fixture.root.join("test.md");
        let found = fixture.locate(&path).unwrap();
        fs::rename(&fixture.root, fixture.root.with_file_name("previous")).unwrap();
        fs::create_dir(&fixture.root).unwrap();
        fs::write(&path, "changed").unwrap();
        let error = fixture.read(&found, "text", 0, None).unwrap_err();
        assert_eq!(error.to_string(), "external_file_root_changed");
        let found = fixture.locate(&path).unwrap();
        fixture.store.save(&Default::default()).unwrap();
        assert!(fixture.read(&found, "text", 0, None).is_err());
    }

    #[test]
    fn rejects_invalid_encoding_oversize_and_changed_binary_snapshot() {
        let fixture = Fixture::new();
        let path = fixture.root.join("test.pdf");
        let found = fixture.locate(&path).unwrap();
        fs::write(&path, [0xff]).unwrap();
        assert_eq!(
            fixture
                .read(&found, "text", 0, None)
                .unwrap_err()
                .to_string(),
            "external_file_invalid_utf8"
        );
        let text = "a".repeat(MAX_TEXT_BYTES as usize - "字".len()) + "字";
        fs::write(&path, &text).unwrap();
        let complete = fixture.read(&found, "text", 0, None).unwrap();
        assert_eq!(complete["eof"], true);
        assert_eq!(
            STANDARD
                .decode(complete["contentBase64"].as_str().unwrap())
                .unwrap(),
            text.as_bytes()
        );
        fs::write(&path, vec![0_u8; MAX_TEXT_BYTES as usize + 1]).unwrap();
        assert_eq!(
            fixture
                .read(&found, "text", 0, None)
                .unwrap_err()
                .to_string(),
            "external_file_too_large"
        );
        let first = fixture.read(&found, "binary", 0, None).unwrap();
        assert_eq!(first["eof"], false);
        fs::write(&path, vec![1_u8; CHUNK_BYTES as usize + 3]).unwrap();
        let error = fixture
            .read(&found, "binary", CHUNK_BYTES, first["revision"].as_str())
            .unwrap_err();
        assert_eq!(error.to_string(), "external_file_changed");
    }

    #[cfg(unix)]
    #[test]
    fn refuses_leaf_and_ancestor_symlinks_and_hard_links() {
        use std::os::unix::fs::symlink;

        let fixture = Fixture::new();
        let outside = fixture.root.with_file_name("outside");
        fs::create_dir(&outside).unwrap();
        let target = outside.join("file.md");
        fs::write(&target, "outside").unwrap();
        let leaf = fixture.root.join("link.md");
        symlink(&target, &leaf).unwrap();
        let ancestor = fixture.root.join("nested");
        symlink(&outside, &ancestor).unwrap();
        let hard = fixture.root.join("hard.md");
        fs::hard_link(&target, &hard).unwrap();
        for path in [leaf, ancestor.join("file.md"), hard] {
            let found = fixture.locate(&path).unwrap();
            assert!(fixture.read(&found, "text", 0, None).is_err());
        }
    }
}
