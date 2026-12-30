//! Cooperative Linux checkout claims for the explicitly enabled team pilot.
//! A host owns its original workspace, even when its pathname is reused.
use super::hex_sha256;
use anyhow::{Context, Result, ensure};
use fs2::FileExt;
use kcoder_config::PrivateDirectory;
use std::{
    fs::File,
    io,
    os::{
        fd::{AsRawFd, FromRawFd, OwnedFd},
        linux::net::SocketAddrExt,
        unix::{
            fs::MetadataExt,
            net::{SocketAddr, UnixDatagram},
        },
    },
    path::{Path, PathBuf},
    sync::{Arc, Mutex, Weak},
};

pub(super) struct Pin {
    path: PathBuf,
    handle: PrivateDirectory,
}
static HOSTS: Mutex<Vec<Weak<Pin>>> = Mutex::new(Vec::new());

fn enabled() -> bool {
    std::env::var_os("KCODER_TEAM_PILOT").as_deref() == Some(std::ffi::OsStr::new("1"))
}

pub(super) fn pin(root: &Path) -> Result<Option<Arc<Pin>>> {
    if !enabled() {
        return Ok(None);
    }
    let pin = Arc::new(Pin {
        path: root.to_owned(),
        handle: PrivateDirectory::open_existing(root)?,
    });
    let mut hosts = HOSTS
        .lock()
        .map_err(|_| anyhow::anyhow!("git_workspace_changed"))?;
    hosts.retain(|weak| weak.strong_count() != 0);
    hosts.push(Arc::downgrade(&pin));
    Ok(Some(pin))
}

pub(crate) fn verify_host(root: &Path) -> Result<()> {
    if !enabled() {
        return Ok(());
    }
    let hosts = HOSTS
        .lock()
        .map_err(|_| anyhow::anyhow!("git_workspace_changed"))?;
    for host in hosts
        .iter()
        .filter_map(Weak::upgrade)
        .filter(|host| root.starts_with(&host.path))
    {
        ensure!(
            PrivateDirectory::open_existing(&host.path)
                .context("git_workspace_changed")?
                .directory_identity()?
                == host.handle.directory_identity()?,
            "git_workspace_changed"
        );
    }
    Ok(())
}

pub(crate) type Claims = Arc<Vec<File>>;

fn directory_claims(root: &Path) -> Result<Vec<File>> {
    verify_host(root)?;
    let mut claims = Vec::new();
    // Lock the actual directory, not a lockfile in a particular KCoder profile.
    // A nested repository holds a shared claim on enclosing repositories.
    for path in root.ancestors() {
        if path != root && !path.join(".git").try_exists()? {
            continue;
        }
        let directory = PrivateDirectory::open_existing(path)?;
        // PrivateDirectory uses O_PATH, which flock cannot lock. Reopen the
        // held directory itself, without resolving the original pathname again.
        // SAFETY: the borrowed directory fd and constant C string are live.
        let fd = unsafe {
            libc::openat(
                directory.directory_handle().as_raw_fd(),
                c".".as_ptr(),
                libc::O_DIRECTORY | libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
            )
        };
        if fd < 0 {
            return Err(io::Error::last_os_error().into());
        }
        // SAFETY: successful openat returned a fresh descriptor owned here.
        let file = unsafe { File::from_raw_fd(fd) };
        let result = if path == root {
            FileExt::try_lock_exclusive(&file)
        } else {
            FileExt::try_lock_shared(&file)
        };
        result.context("git_workspace_busy")?;
        claims.push(file);
    }
    verify_host(root)?;
    Ok(claims)
}

// No process inherits editor operations. Explicitly release these flock
// descriptions even if an unrelated concurrent fork is still before exec.
pub(crate) fn editor(root: &Path) -> Result<Vec<kcoder_config::PrivateFileLock>> {
    if !enabled() {
        return Ok(Vec::new());
    }
    Ok(directory_claims(root)?
        .into_iter()
        .map(kcoder_config::PrivateFileLock::from_locked)
        .collect())
}

pub(crate) fn reserve(root: &Path, names: &[String]) -> Result<Option<Claims>> {
    if !enabled() {
        return Ok(None);
    }
    let mut claims = directory_claims(root)?;
    // Abstract Unix names disappear on last close, even after SIGKILL. No
    // network peer, user file or shared writable lock directory is required.
    for name in names.iter().filter(|s| s.starts_with("branch:")) {
        let key = format!("kcoder-git-{}", hex_sha256(name.as_bytes()));
        let address = SocketAddr::from_abstract_name(key.as_bytes())?;
        let socket = UnixDatagram::bind_addr(&address).context("git_workspace_busy")?;
        claims.push(File::from(OwnedFd::from(socket)));
    }
    verify_host(root)?;
    Ok(Some(Arc::new(claims)))
}

tokio::task_local! { pub(super) static CLAIMS: (Claims, std::fs::Metadata); }

// A launched Git operation (including a still-running hook) must keep ownership
// if its app-server disappears. Never clear CLOEXEC in the app-server process.
pub(crate) fn retain_in_git(command: &mut tokio::process::Command) -> Result<()> {
    let Ok((held, original)) = CLAIMS.try_with(Clone::clone) else {
        return Ok(());
    };
    let cwd = command
        .as_std()
        .get_current_dir()
        .context("git_workspace_changed")?;
    let actual = std::fs::metadata(cwd).context("git_workspace_changed")?;
    let (device, inode) = (original.dev(), original.ino());
    ensure!(
        actual.dev() == device && actual.ino() == inode,
        "git_workspace_changed"
    );
    // SAFETY: only async-signal-safe stat/fcntl operations occur after fork. The
    // Arc owns all descriptors until the Command and its child are separated.
    unsafe {
        command.pre_exec(move || {
            // Rust has already entered the command's cwd. Verify that the
            // directory did not change between validation and chdir.
            let mut observed = std::mem::MaybeUninit::<libc::stat>::uninit();
            if libc::stat(c".".as_ptr(), observed.as_mut_ptr()) != 0 {
                return Err(io::Error::last_os_error());
            }
            let observed = observed.assume_init();
            if observed.st_dev != device || observed.st_ino != inode {
                return Err(io::Error::from_raw_os_error(libc::ESTALE));
            }
            for file in held.iter() {
                if libc::fcntl(file.as_raw_fd(), libc::F_SETFD, 0) < 0 {
                    return Err(io::Error::last_os_error());
                }
            }
            Ok(())
        });
    }
    Ok(())
}
