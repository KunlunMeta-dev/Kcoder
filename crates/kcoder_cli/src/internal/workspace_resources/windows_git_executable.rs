//! Resolve Windows Git without CreateProcess's current-directory executable search.

use anyhow::{Context, Result};
use kcoder_config::ReadOnlyDirectoryPin;
use std::{
    env,
    ffi::{OsStr, OsString},
    fs::{File, OpenOptions},
    io,
    os::windows::{
        ffi::OsStringExt,
        fs::{MetadataExt, OpenOptionsExt},
    },
    path::{Component, Path, PathBuf, Prefix},
    ptr::null_mut,
};
use windows_sys::Win32::{
    Foundation::ERROR_SUCCESS,
    Storage::FileSystem::{
        FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ, GetDriveTypeW,
    },
    System::Registry::{
        HKEY, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, RRF_RT_REG_EXPAND_SZ, RRF_RT_REG_SZ,
        RRF_SUBKEY_WOW6432KEY, RRF_SUBKEY_WOW6464KEY, RegGetValueW,
    },
};

pub(super) struct GitExecutable {
    pub(super) path: PathBuf,
    _file: File,
    _parent: ReadOnlyDirectoryPin,
}

pub(super) async fn resolve(workspace: &Path) -> Result<GitExecutable> {
    let workspace = workspace.to_owned();
    tokio::task::spawn_blocking(move || {
        let workspace =
            dunce::canonicalize(workspace).context("cannot resolve Git working directory")?;
        let inherited_path = env::var_os("PATH");
        let mut rejected = GitSearchFailures::default();
        let candidate = find(
            &workspace,
            inherited_path
                .as_ref()
                .into_iter()
                .flat_map(env::split_paths),
            &mut rejected,
        )
        .or_else(|| {
            find(
                &workspace,
                installed_roots().map(|root| root.join("cmd")),
                &mut rejected,
            )
        })
        .or_else(|| {
            find(
                &workspace,
                registered_executable_directories(),
                &mut rejected,
            )
        })
        .or_else(|| {
            // Explorer and already-running Studio hosts can retain an older PATH.
            // Registry entries go through the same local, no-reparse checks as PATH.
            let paths = persisted_paths().collect::<Vec<_>>();
            find(
                &workspace,
                paths.iter().flat_map(env::split_paths),
                &mut rejected,
            )
        })
        .or_else(|| {
            find(
                &workspace,
                installed_roots().map(|root| root.join("bin")),
                &mut rejected,
            )
        });
        candidate.ok_or_else(|| rejected.into())
    })
    .await
    .context("Git executable lookup failed")?
}

#[derive(Debug, Default)]
pub(super) struct GitSearchFailures {
    missing: usize,
    inaccessible: usize,
    unsupported: usize,
}

impl std::fmt::Display for GitSearchFailures {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            formatter,
            "Unable to start Git on this Windows target. Install Git for Windows or add its executable directory to PATH. Checked inherited and saved PATH and registered installations (missing: {}, inaccessible: {}, unsafe or unsupported: {}).",
            self.missing, self.inaccessible, self.unsupported
        )
    }
}

impl std::error::Error for GitSearchFailures {}

impl GitSearchFailures {
    fn record_io(&mut self, error: &io::Error) {
        match (error.kind(), error.raw_os_error()) {
            (io::ErrorKind::NotFound, _) => self.missing += 1,
            (io::ErrorKind::PermissionDenied, _) | (_, Some(32 | 33)) => self.inaccessible += 1,
            _ => self.unsupported += 1,
        }
    }
}

fn find(
    workspace: &Path,
    directories: impl Iterator<Item = PathBuf>,
    rejected: &mut GitSearchFailures,
) -> Option<GitExecutable> {
    let leaf = OsStr::new("git.exe");
    for directory in directories {
        let Some(Component::Prefix(prefix)) = directory.components().next() else {
            rejected.unsupported += 1;
            continue;
        };
        let letter = match prefix.kind() {
            Prefix::Disk(letter) | Prefix::VerbatimDisk(letter) => letter,
            _ => {
                rejected.unsupported += 1;
                continue;
            }
        };
        if !directory.is_absolute()
            || directory
                .components()
                .any(|part| matches!(part, Component::ParentDir))
        {
            rejected.unsupported += 1;
            continue;
        }
        let root = [u16::from(letter), u16::from(b':'), u16::from(b'\\'), 0];
        // SAFETY: this is a NUL-terminated drive root. Avoid opening mapped network PATH entries.
        if !matches!(unsafe { GetDriveTypeW(root.as_ptr()) }, 2 | 3) {
            rejected.unsupported += 1;
            continue;
        }
        let parent = match ReadOnlyDirectoryPin::open_existing(&directory) {
            Ok(parent) => parent,
            Err(error) => {
                if let Some(error) = error.downcast_ref::<io::Error>() {
                    rejected.record_io(error);
                } else {
                    rejected.unsupported += 1;
                }
                continue;
            }
        };
        // Resolve the actual path before applying the workspace exclusion. An
        // absolute PATH entry is not authority to run a checked-out executable.
        if parent.path().ancestors().any(|dir| {
            dunce::simplified(dir)
                .to_string_lossy()
                .eq_ignore_ascii_case(&workspace.to_string_lossy())
        }) {
            rejected.unsupported += 1;
            continue;
        }
        let path = dunce::simplified(parent.path()).join(leaf);
        // Git for Windows installs hard-linked command launchers. Hold the
        // ordinary image without share-write/delete, but allow those links.
        let file = match OpenOptions::new()
            .read(true)
            .share_mode(FILE_SHARE_READ)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
            .open(&path)
        {
            Ok(file) => file,
            Err(error) => {
                rejected.record_io(&error);
                continue;
            }
        };
        let metadata = match file.metadata() {
            Ok(metadata) => metadata,
            Err(error) => {
                rejected.record_io(&error);
                continue;
            }
        };
        if metadata.is_file() && metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT == 0 {
            return Some(GitExecutable {
                path,
                _file: file,
                _parent: parent,
            });
        }
        rejected.unsupported += 1;
    }
    None
}

fn registry_views() -> impl Iterator<Item = (HKEY, u32)> {
    [
        (HKEY_CURRENT_USER, 0),
        (HKEY_LOCAL_MACHINE, RRF_SUBKEY_WOW6464KEY),
        (HKEY_LOCAL_MACHINE, RRF_SUBKEY_WOW6432KEY),
    ]
    .into_iter()
}

fn installed_roots() -> impl Iterator<Item = PathBuf> {
    registry_views()
        .filter_map(|(key, view)| {
            registry_string(key, view, r"SOFTWARE\GitForWindows", Some("InstallPath"))
        })
        .map(PathBuf::from)
        .chain(
            ["ProgramW6432", "ProgramFiles", "ProgramFiles(x86)"]
                .into_iter()
                .filter_map(env::var_os)
                .map(|root| PathBuf::from(root).join("Git")),
        )
        .chain(
            env::var_os("LOCALAPPDATA")
                .map(|root| PathBuf::from(root).join("Programs").join("Git")),
        )
}

fn registered_executable_directories() -> impl Iterator<Item = PathBuf> {
    const APP_PATH: &str = r"SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\git.exe";
    registry_views().filter_map(|(key, view)| {
        let executable = PathBuf::from(registry_string(key, view, APP_PATH, None)?);
        if !executable.file_name()?.eq_ignore_ascii_case("git.exe") {
            return None;
        }
        Some(executable.parent()?.to_owned())
    })
}

fn persisted_paths() -> impl Iterator<Item = OsString> {
    [
        (HKEY_CURRENT_USER, "Environment"),
        (
            HKEY_LOCAL_MACHINE,
            r"SYSTEM\CurrentControlSet\Control\Session Manager\Environment",
        ),
    ]
    .into_iter()
    .filter_map(|(key, subkey)| registry_string(key, 0, subkey, Some("Path")))
}

fn registry_string(key: HKEY, view: u32, subkey: &str, name: Option<&str>) -> Option<OsString> {
    let location: Vec<u16> = subkey.encode_utf16().chain(std::iter::once(0)).collect();
    let name = name.map(|name| {
        name.encode_utf16()
            .chain(std::iter::once(0))
            .collect::<Vec<_>>()
    });
    let mut value = vec![0u16; 32_768];
    let mut bytes = size_of_val(&value) as u32;
    // SAFETY: the registry names are terminated and the output allocation has the stated capacity.
    let result = unsafe {
        RegGetValueW(
            key,
            location.as_ptr(),
            name.as_ref().map_or(std::ptr::null(), |name| name.as_ptr()),
            RRF_RT_REG_SZ | RRF_RT_REG_EXPAND_SZ | view,
            null_mut(),
            value.as_mut_ptr().cast(),
            &mut bytes,
        )
    };
    if result != ERROR_SUCCESS || bytes < 4 || !bytes.is_multiple_of(2) {
        return None;
    }
    let (&0, path) = value.get(..(bytes / 2) as usize)?.split_last()? else {
        return None;
    };
    if path.contains(&0) {
        return None;
    }
    Some(OsString::from_wide(path))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ignores_workspace_and_relative_executables_before_selecting_absolute_installation() {
        let sandbox = tempfile::tempdir().unwrap();
        let workspace = sandbox.path().join("repository");
        let installation = sandbox.path().join("Git").join("cmd");
        std::fs::create_dir_all(&workspace).unwrap();
        std::fs::create_dir_all(&installation).unwrap();
        let executable = installation.join("git.exe");
        let source = env::current_exe().unwrap();
        std::fs::copy(&source, workspace.join("git.exe")).unwrap();
        std::fs::copy(&source, &executable).unwrap();
        std::fs::hard_link(&executable, sandbox.path().join("installed-git-link.exe")).unwrap();
        let workspace = dunce::canonicalize(workspace).unwrap();
        let mut rejected = GitSearchFailures::default();
        assert!(
            find(
                &workspace,
                [PathBuf::from("."), workspace.clone()].into_iter(),
                &mut rejected,
            )
            .is_none()
        );
        assert_eq!(rejected.unsupported, 2);
        let selected = find(
            &workspace,
            [workspace.clone(), installation].into_iter(),
            &mut rejected,
        )
        .unwrap();
        assert_eq!(
            dunce::canonicalize(&selected.path).unwrap(),
            dunce::canonicalize(&executable).unwrap()
        );
    }

    #[test]
    fn a_saved_path_can_resolve_git_after_an_inherited_path_miss() {
        let fixture = tempfile::tempdir().unwrap();
        let workspace = fixture.path().join("repository");
        let tool_directory = fixture.path().join("Portable Git").join("bin");
        std::fs::create_dir(&workspace).unwrap();
        std::fs::create_dir_all(&tool_directory).unwrap();
        let executable = tool_directory.join("git.exe");
        std::fs::copy(env::current_exe().unwrap(), &executable).unwrap();

        let workspace = dunce::canonicalize(workspace).unwrap();
        let mut rejected = GitSearchFailures::default();
        let inherited_path = [fixture.path().join("old-install")];
        assert!(find(&workspace, inherited_path.into_iter(), &mut rejected).is_none());
        let saved = env::join_paths([workspace.clone(), tool_directory]).unwrap();
        let selected = find(&workspace, env::split_paths(&saved), &mut rejected).unwrap();
        assert_eq!(
            dunce::canonicalize(selected.path).unwrap(),
            dunce::canonicalize(executable).unwrap()
        );
        assert_eq!(rejected.unsupported, 1);
    }

    #[tokio::test]
    #[ignore = "requires real Git for Windows installed and a process-local PATH without Git"]
    async fn installed_git_integration_reports_real_review_and_preserves_repository_head() {
        let fixture = tempfile::tempdir().unwrap();
        let cwd = fixture.path();
        let candidate = resolve(cwd)
            .await
            .expect("registered Git for Windows installation");
        let inherited = env::var_os("PATH");
        let inherited = inherited.as_ref().into_iter().flat_map(env::split_paths);
        assert!(
            find(
                &dunce::canonicalize(cwd).unwrap(),
                inherited,
                &mut GitSearchFailures::default()
            )
            .is_none(),
            "actor PATH must not supply Git"
        );
        let fixture_git = |args: &[&str]| {
            let mut command = std::process::Command::new(&candidate.path);
            command
                .env_clear()
                .env("GIT_CONFIG_GLOBAL", "NUL")
                .env("GIT_CONFIG_NOSYSTEM", "1");
            for key in ["SystemRoot", "WINDIR", "TEMP", "TMP"] {
                if let Some(value) = env::var_os(key) {
                    command.env(key, value);
                }
            }
            let result = command
                .current_dir(cwd)
                .args(["-c", "core.hooksPath=NUL", "-c", "init.templateDir="])
                .args(args)
                .output()
                .unwrap();
            assert!(
                result.status.success(),
                "Git fixture command failed: {:?}",
                result.status
            );
            String::from_utf8(result.stdout).unwrap()
        };
        fixture_git(&["init", "-b", "main"]);
        let file = cwd.join("review.txt");
        std::fs::write(&file, "original\n").unwrap();
        fixture_git(&["add", "review.txt"]);
        fixture_git(&[
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=fixture@example.invalid",
            "commit",
            "-m",
            "baseline",
        ]);
        let head = fixture_git(&["rev-parse", "HEAD"]);
        std::fs::write(&file, "edited\n").unwrap();
        let limit = std::time::Duration::from_secs(10);
        let diff = super::super::git::git_working_diff(cwd, 8192, limit)
            .await
            .unwrap();
        assert!(diff.success);
        let text = diff.stdout.as_str().unwrap();
        assert!(text.contains("-original") && text.contains("+edited"));
        let observed = super::super::git::run_git_observation_command(
            cwd,
            &["rev-parse", "HEAD"],
            1024,
            limit,
        )
        .await
        .unwrap();
        assert!(observed.success);
        assert_eq!(observed.stdout.as_str(), Some(head.as_str()));
        assert_eq!(std::fs::read_to_string(file).unwrap(), "edited\n");
    }
}
