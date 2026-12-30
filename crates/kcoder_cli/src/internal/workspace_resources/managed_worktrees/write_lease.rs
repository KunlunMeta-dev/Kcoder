//! Advisory ownership for cooperating KCoder Git writers in one native profile.
//! A workspace runtime lease alone allows several hosts to share a checkout.
use super::{WorkspaceRuntimeLease, hex_sha256};
use crate::git::run_git_command;
use anyhow::{Context, Result, ensure};
use kcoder_config::{PrivateDirectory, PrivateFileLock, Settings};
use std::{
    ffi::OsStr,
    path::{Path, PathBuf},
    time::Duration,
};

struct Directory {
    path: PathBuf,
    handle: PrivateDirectory,
    identity: String,
}

#[cfg(target_os = "linux")]
pub(super) struct TerminalCheckout {
    git_dir: Directory,
    head: String,
    link: Option<String>,
}

#[cfg(target_os = "linux")]
fn short_reference(dir: &Directory, name: &str) -> Result<String> {
    use std::io::Read;
    let mut text = String::new();
    dir.handle
        .open_single_link_regular_file(OsStr::new(name))?
        .take(4097)
        .read_to_string(&mut text)?;
    ensure!(
        !text.trim().is_empty() && text.len() <= 4096,
        "git_workspace_changed"
    );
    Ok(text)
}
impl Directory {
    fn capture(path: &Path) -> Result<Self> {
        let path = dunce::canonicalize(path)?;
        let handle = PrivateDirectory::open_existing(&path)?;
        let identity = handle.directory_identity()?;
        Ok(Self {
            path,
            handle,
            identity,
        })
    }
    fn verify(&self) -> Result<()> {
        ensure!(
            self.handle.directory_identity()? == self.identity
                && PrivateDirectory::open_existing(&self.path)?.directory_identity()?
                    == self.identity,
            "git_workspace_changed"
        );
        Ok(())
    }
}

pub struct GitWriteLease {
    _locks: Vec<PrivateFileLock>,
    _active: WorkspaceRuntimeLease,
    root: Directory,
    common: Directory,
    cwd: Directory,
    branch: String,
}

async fn git_text(cwd: &Path, args: &[&str]) -> Result<String> {
    let result = run_git_command(cwd, args, 32768, Duration::from_secs(5)).await?;
    ensure!(result.success, "git_workspace_identity_unavailable");
    let text = result
        .stdout
        .as_str()
        .context("git_workspace_identity_unavailable")?;
    ensure!(
        !text.contains('\u{fffd}'),
        "git_workspace_identity_unavailable"
    );
    Ok(text.trim_end_matches(['\n', '\r']).to_owned())
}

async fn checkout_identity(cwd: &Path) -> Result<(Directory, Directory, String)> {
    let paths = git_text(
        cwd,
        &[
            "rev-parse",
            "--path-format=absolute",
            "--show-toplevel",
            "--git-common-dir",
        ],
    )
    .await?;
    let paths = paths.lines().map(Path::new).collect::<Vec<_>>();
    ensure!(
        paths.len() == 2 && paths.iter().all(|p| p.is_absolute()),
        "git_workspace_identity_unavailable"
    );
    let root = Directory::capture(paths[0])?;
    let common = Directory::capture(paths[1])?;
    let branch = git_text(cwd, &["branch", "--show-current"]).await?;
    Ok((root, common, branch))
}

impl GitWriteLease {
    /// Acquire checkout and branch locks in stable order, releasing partial acquisitions on conflict.
    pub async fn acquire(cwd: &Path, destination_branch: Option<&str>) -> Result<Self> {
        #[cfg(target_os = "linux")]
        super::pilot::verify_host(cwd)?;
        let cwd = Directory::capture(cwd)?;
        let (root, common, branch) = checkout_identity(&cwd.path).await?;
        let (held, active) = Self::reserve(
            &root.path,
            &root.identity,
            &common.identity,
            &[&branch, destination_branch.unwrap_or("")],
        )?;
        let lease = Self {
            _locks: held,
            _active: active,
            root,
            common,
            cwd,
            branch,
        };
        lease.verify().await?;
        Ok(lease)
    }

    /// Borrow verified identities for an observation. Avoid re-resolving Git via the caller's PATH.
    pub(crate) fn reserve(
        root: &Path,
        identity: &str,
        common: &str,
        branches: &[&str],
    ) -> Result<(Vec<PrivateFileLock>, WorkspaceRuntimeLease)> {
        let active = super::registry::acquire_workspace_runtime_protection(root)?;
        let locks = PrivateDirectory::open_or_create(
            &Settings::config_dir()?.join("workspace-write-leases"),
        )?;
        let mut names = vec![format!("directory:{identity}")];
        for name in branches.iter().copied().filter(|s| !s.is_empty()) {
            names.push(format!("branch:{common}:refs/heads/{name}"));
        }
        names.sort_unstable();
        names.dedup();
        #[cfg(target_os = "linux")]
        let active = WorkspaceRuntimeLease {
            claims: super::pilot::reserve(root, &names)?,
            ..active
        };
        let mut held = Vec::new();
        for name in names {
            let file = format!("{}.lock", hex_sha256(name.as_bytes()));
            held.push(
                locks
                    .try_exclusive_lock_guard(OsStr::new(&file))?
                    .context("git_workspace_busy")?,
            );
        }
        Ok((held, active))
    }

    pub(crate) async fn during<T>(
        lease: Option<&Self>,
        action: impl Future<Output = Result<T>>,
    ) -> Result<T> {
        #[cfg(target_os = "linux")]
        if let Some(writer) = lease
            && let Some(held) = writer._active.claims.clone()
        {
            let cwd = writer.cwd.handle.directory_handle().metadata()?;
            return super::pilot::CLAIMS.scope((held, cwd), action).await;
        }
        let _ = lease;
        action.await
    }

    pub async fn verify(&self) -> Result<()> {
        let (root, common, branch) = checkout_identity(&self.cwd.path).await?;
        ensure!(
            root.identity == self.root.identity
                && common.identity == self.common.identity
                && branch == self.branch,
            "git_workspace_changed"
        );
        self.verify_directories()
    }

    #[cfg(target_os = "linux")]
    pub(super) async fn baseline(&self) -> Result<String> {
        let head = git_text(&self.cwd.path, &["rev-parse", "--verify", "HEAD"]).await?;
        ensure!(
            super::valid_git_object_id(&head),
            "git_workspace_identity_unavailable"
        );
        self.verify().await?;
        Ok(head)
    }

    #[cfg(target_os = "linux")]
    pub(super) async fn terminal_checkout(&self, oid: &str) -> Result<TerminalCheckout> {
        let git_dir = Directory::capture(Path::new(
            &git_text(&self.cwd.path, &["rev-parse", "--absolute-git-dir"]).await?,
        ))?;
        let head = short_reference(&git_dir, "HEAD")?;
        let expected = if self.branch.is_empty() {
            oid.to_owned()
        } else {
            format!("ref: refs/heads/{}", self.branch)
        };
        ensure!(head.trim_end() == expected, "git_workspace_changed");
        let link = if git_dir.path == self.root.path.join(".git") {
            None
        } else {
            Some(short_reference(&self.root, ".git")?)
        };
        let checkout = TerminalCheckout {
            git_dir,
            head,
            link,
        };
        self.check_terminal(&checkout)?;
        Ok(checkout)
    }

    #[cfg(target_os = "linux")]
    pub(super) fn check_terminal(&self, checkpoint: &TerminalCheckout) -> Result<()> {
        self.verify_directories()?;
        checkpoint.git_dir.verify()?;
        ensure!(
            short_reference(&checkpoint.git_dir, "HEAD")? == checkpoint.head,
            "git_workspace_changed"
        );
        if let Some(link) = &checkpoint.link {
            ensure!(
                &short_reference(&self.root, ".git")? == link,
                "git_workspace_changed"
            );
        }
        Ok(())
    }

    pub(super) fn verify_directories(&self) -> Result<()> {
        self.root.verify()?;
        self.common.verify()?;
        self.cwd.verify()
    }
}
