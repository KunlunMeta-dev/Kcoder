//! Darwin filesystem sockets locate a holder. The connected kernel peer and
//! the original Native source are verified independently of the locator.

use super::{OriginalSourceUnavailable, SessionAddressV1};
use anyhow::{Context, Result, ensure};
use sha2::{Digest, Sha256};
use std::{
    ffi::CString,
    fs::{self, File, OpenOptions},
    io::{self, Seek, Write},
    mem::offset_of,
    os::{
        fd::{AsRawFd, FromRawFd, OwnedFd},
        unix::{
            ffi::OsStrExt,
            fs::{DirBuilderExt, FileExt, MetadataExt, OpenOptionsExt},
            net::{UnixListener, UnixStream},
        },
    },
    path::{Path, PathBuf},
    time::{Duration, Instant},
};

fn account() -> Result<libc::uid_t> {
    // SAFETY: these calls read the current process credentials.
    let (uid, euid) = unsafe { (libc::getuid(), libc::geteuid()) };
    ensure!(uid == euid, "peer_source_account_changed");
    Ok(uid)
}

#[cfg(target_os = "macos")]
#[derive(Default, Clone, Copy, PartialEq, Eq)]
#[repr(C)]
struct AuditToken([u32; 8]);

#[cfg(target_os = "macos")]
unsafe extern "C" {
    // Darwin libSystem. The audited calls bind the query to the socket
    // peer's PID version, including execution changes during observation.
    fn proc_pidpath_audittoken(
        token: *mut AuditToken,
        buf: *mut libc::c_void,
        len: u32,
    ) -> libc::c_int;
    fn csops(
        pid: libc::pid_t,
        op: libc::c_uint,
        data: *mut libc::c_void,
        len: usize,
    ) -> libc::c_int;
    fn csops_audittoken(
        pid: libc::pid_t,
        op: libc::c_uint,
        data: *mut libc::c_void,
        len: usize,
        token: *mut AuditToken,
    ) -> libc::c_int;
}

#[cfg(target_os = "macos")]
pub(super) struct Image {
    executable: File,
    uid: libc::uid_t,
    cdhash: [u8; 20],
}

#[cfg(target_os = "macos")]
impl Image {
    // XNU sys/codesign.h. Compare the kernel's running CodeDirectory
    // identities, without hashing the executable on the message path.
    fn code(pid: libc::pid_t, mut token: Option<AuditToken>) -> Result<[u8; 20]> {
        const CS_OPS_STATUS: libc::c_uint = 0;
        const CS_OPS_CDHASH: libc::c_uint = 5;
        const CS_VALID: u32 = 1;
        let mut query = |op, buf: &mut [u8]| {
            // SAFETY: both output slices and the optional token are alive
            // throughout the synchronous system call.
            unsafe {
                match token.as_mut() {
                    Some(t) => csops_audittoken(pid, op, buf.as_mut_ptr().cast(), buf.len(), t),
                    None => csops(pid, op, buf.as_mut_ptr().cast(), buf.len()),
                }
            }
        };
        let mut flags = [0u8; 4];
        let mut hash = [0u8; 20];
        ensure!(
            query(CS_OPS_STATUS, &mut flags) == 0
                && u32::from_ne_bytes(flags) & CS_VALID != 0
                && query(CS_OPS_CDHASH, &mut hash) == 0
                && hash != [0; 20],
            "peer_source_image_unavailable"
        );
        Ok(hash)
    }

    fn file(pid: libc::pid_t, mut token: Option<AuditToken>) -> Result<File> {
        let mut path = [0u8; libc::PROC_PIDPATHINFO_MAXSIZE as usize];
        // SAFETY: path has the advertised Darwin buffer length. For a peer
        // libproc also checks the kernel audit token before returning a path.
        let count = unsafe {
            match token.as_mut() {
                Some(t) => proc_pidpath_audittoken(t, path.as_mut_ptr().cast(), path.len() as u32),
                None => libc::proc_pidpath(pid, path.as_mut_ptr().cast(), path.len() as u32),
            }
        };
        ensure!(count > 0, "peer_source_image_unavailable");
        let bytes = std::ffi::CStr::from_bytes_until_nul(&path)?.to_bytes();
        let name = Path::new(std::ffi::OsStr::from_bytes(bytes));
        ensure!(name.is_absolute(), "peer_source_image_unavailable");
        let file = OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(name)?;
        ensure!(file.metadata()?.is_file(), "peer_source_image_unavailable");
        Ok(file)
    }

    pub(super) fn capture() -> Result<Self> {
        // SAFETY: getpid returns the current process ID.
        let pid = unsafe { libc::getpid() };
        Ok(Self {
            executable: Self::file(pid, None)?,
            uid: account()?,
            cdhash: Self::code(pid, None)?,
        })
    }

    fn peer(fd: std::os::fd::RawFd) -> Result<(libc::pid_t, AuditToken)> {
        let mut pid: libc::pid_t = 0;
        let mut token = AuditToken::default();
        let mut pid_size = size_of::<libc::pid_t>() as libc::socklen_t;
        let mut token_size = size_of::<AuditToken>() as libc::socklen_t;
        // SAFETY: the caller borrows a connected stream and each buffer
        // matches the corresponding socket option's Darwin ABI.
        let valid = unsafe {
            libc::getsockopt(
                fd,
                libc::SOL_LOCAL,
                libc::LOCAL_PEERPID,
                (&raw mut pid).cast(),
                &mut pid_size,
            ) == 0
                && libc::getsockopt(
                    fd,
                    libc::SOL_LOCAL,
                    libc::LOCAL_PEERTOKEN,
                    (&raw mut token).cast(),
                    &mut token_size,
                ) == 0
        };
        ensure!(
            valid
                && pid_size as usize == size_of::<libc::pid_t>()
                && pid > 0
                && token_size as usize == size_of::<AuditToken>(),
            "peer_source_peer_unavailable"
        );
        Ok((pid, token))
    }

    pub(super) fn verify_peer(&self, fd: std::os::fd::RawFd) -> Result<()> {
        let (mut uid, mut gid) = (0, 0);
        // SAFETY: getpeereid initializes two caller-owned scalar outputs.
        ensure!(
            account()? == self.uid
                && unsafe { libc::getpeereid(fd, &mut uid, &mut gid) } == 0
                && uid == self.uid,
            "peer_source_peer_uid_changed"
        );
        let (pid, token) = Self::peer(fd)?;
        // SAFETY: proc_bsdinfo is a plain kernel output record. Check its
        // complete size before inspecting any fields.
        let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
        let len = unsafe {
            libc::proc_pidinfo(
                pid,
                libc::PROC_PIDTBSDINFO,
                0,
                (&raw mut info).cast(),
                size_of::<libc::proc_bsdinfo>() as i32,
            )
        };
        ensure!(
            len as usize == size_of::<libc::proc_bsdinfo>()
                && info.pbi_pid == pid as u32
                && info.pbi_ruid == uid
                && info.pbi_uid == uid
                && info.pbi_svuid == uid
                && info.pbi_gid == gid,
            "peer_source_peer_uid_changed"
        );
        let peer = Self::file(pid, Some(token))?;
        let own = self.executable.metadata()?;
        let other = peer.metadata()?;
        ensure!(
            own.dev() == other.dev()
                && own.ino() == other.ino()
                && own.nlink() > 0
                && Self::code(pid, Some(token))? == self.cdhash
                && Self::peer(fd)? == (pid, token),
            "peer_source_peer_image_changed"
        );
        Ok(())
    }
}

#[cfg(target_os = "macos")]
fn root() -> Result<&'static Path> {
    // /tmp is a symlink on Darwin. Never select a directory from the caller's
    // environment. Both fixed components must belong to the OS.
    let parent = fs::symlink_metadata("/private")?;
    let path = Path::new("/private/tmp");
    let tmp = fs::symlink_metadata(path)?;
    ensure!(
        parent.is_dir()
            && parent.uid() == 0
            && parent.mode() & 0o022 == 0
            && tmp.is_dir()
            && tmp.uid() == 0
            && tmp.mode() & 0o1000 != 0,
        "peer_source_socket_root_unavailable"
    );
    Ok(path)
}

struct Location {
    path: PathBuf,
    directory: File,
    leaf: CString,
    uid: libc::uid_t,
}

// A fixed claim file survives crashes. Its lock, not its contents, excludes
// competing listeners. A stamp can only narrow stale cleanup; it cannot
// authenticate a peer or authorize delivery.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct Identity {
    device: libc::dev_t,
    inode: libc::ino_t,
    changed: (libc::time_t, libc::c_long),
    #[cfg(target_os = "macos")]
    birth: (libc::time_t, libc::c_long),
}
impl Identity {
    fn of(st: &libc::stat) -> Self {
        Self {
            device: st.st_dev,
            inode: st.st_ino,
            changed: (st.st_ctime, st.st_ctime_nsec),
            #[cfg(target_os = "macos")]
            birth: (st.st_birthtime, st.st_birthtime_nsec),
        }
    }
    fn same_object(&self, other: &Self) -> bool {
        self.device == other.device && self.inode == other.inode
    }
}

#[derive(serde::Serialize, serde::Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
struct Claim {
    version: u32,
    name: String,
    uid: libc::uid_t,
    parent: (u64, u64),
    lock: (u64, u64),
    socket: Identity,
}

pub(super) struct SocketGuard {
    location: Location,
    lock: File,
    identity: Identity,
}

impl Location {
    fn open(root: &Path, source: &SessionAddressV1, create: bool) -> Result<Self> {
        source.validate().map_err(anyhow::Error::msg)?;
        let uid = account()?;
        let parent = root.join(format!("kcps-{uid}"));
        if create {
            match fs::DirBuilder::new().mode(0o700).create(&parent) {
                Ok(()) => {}
                Err(err) if err.kind() == io::ErrorKind::AlreadyExists => {}
                Err(err) => return Err(err.into()),
            }
        }
        let directory = match OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW)
            .open(&parent)
        {
            Ok(d) => d,
            Err(e) if !create && e.raw_os_error() == Some(libc::ENOENT) => {
                return Err(OriginalSourceUnavailable.into());
            }
            Err(e) => return Err(e.into()),
        };
        let name = format!(
            "{:x}",
            Sha256::digest(serde_json::to_vec(&(
                "kcoder.peer-source.darwin.v1",
                uid,
                source
            ))?)
        );
        let path = parent.join(&name);
        ensure!(
            path.as_os_str().as_bytes().len() < 104,
            "peer_source_address_limit"
        );
        let location = Self {
            path,
            directory,
            leaf: CString::new(name)?,
            uid,
        };
        location.verify()?;
        Ok(location)
    }

    fn verify(&self) -> Result<()> {
        let held = self.directory.metadata()?;
        let named = fs::symlink_metadata(
            self.path
                .parent()
                .context("peer_source_directory_missing")?,
        )?;
        ensure!(
            account()? == self.uid
                && named.is_dir()
                && named.uid() == self.uid
                && named.mode() & 0o777 == 0o700
                && held.dev() == named.dev()
                && held.ino() == named.ino(),
            "peer_source_directory_changed"
        );
        Ok(())
    }

    fn socket(&self, private: bool) -> Result<Option<Identity>> {
        // SAFETY: fstatat writes to a full stat buffer. The held descriptor
        // and fixed single-component C string survive the call.
        let mut st: libc::stat = unsafe { std::mem::zeroed() };
        if unsafe {
            libc::fstatat(
                self.directory.as_raw_fd(),
                self.leaf.as_ptr(),
                &mut st,
                libc::AT_SYMLINK_NOFOLLOW,
            )
        } != 0
        {
            let err = io::Error::last_os_error();
            if err.raw_os_error() == Some(libc::ENOENT) {
                return Ok(None);
            }
            return Err(err.into());
        }
        ensure!(
            st.st_mode & libc::S_IFMT == libc::S_IFSOCK
                && st.st_uid == self.uid
                && st.st_nlink == 1
                && (!private || st.st_mode & 0o777 == 0o600),
            "peer_source_socket_changed"
        );
        Ok(Some(Identity::of(&st)))
    }

    fn lock(&self, create: bool) -> Result<Option<(File, bool)>> {
        self.verify()?;
        let lock = match OpenOptions::new()
            .read(true)
            .write(create)
            .create(create)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(self.path.with_extension("lock"))
        {
            Ok(lock) => lock,
            Err(e) if !create && e.raw_os_error() == Some(libc::ENOENT) => return Ok(None),
            Err(e) => return Err(e.into()),
        };
        let free = match fs2::FileExt::try_lock_exclusive(&lock) {
            Ok(()) => true,
            Err(e) if e.kind() == io::ErrorKind::WouldBlock => false,
            Err(e) => return Err(e.into()),
        };
        self.verify_lock(&lock)?;
        Ok(Some((lock, free)))
    }

    fn verify_lock(&self, lock: &File) -> Result<()> {
        self.verify()?;
        let held = lock.metadata()?;
        let named = fs::symlink_metadata(self.path.with_extension("lock"))?;
        ensure!(
            held.is_file()
                && named.is_file()
                && held.uid() == self.uid
                && held.mode() & 0o777 == 0o600
                && held.nlink() == 1
                && held.ino() == named.ino()
                && held.dev() == named.dev(),
            "peer_source_lock_changed"
        );
        Ok(())
    }

    fn claim(&self, lock: &File, socket: Identity) -> Result<Claim> {
        self.verify_lock(lock)?;
        let d = self.directory.metadata()?;
        let f = lock.metadata()?;
        Ok(Claim {
            version: 1,
            name: self.leaf.to_str()?.to_owned(),
            uid: self.uid,
            parent: (d.dev(), d.ino()),
            lock: (f.dev(), f.ino()),
            socket,
        })
    }

    fn read_claim(&self, lock: &File) -> Result<Option<Identity>> {
        self.verify_lock(lock)?;
        let size = lock.metadata()?.len();
        if size == 0 {
            return Ok(None);
        }
        ensure!(size <= 1024, "peer_source_claim_unavailable");
        let mut bytes = vec![0; size as usize];
        lock.read_exact_at(&mut bytes, 0)?;
        let saved: Claim = serde_json::from_slice(&bytes)?;
        ensure!(
            saved == self.claim(lock, saved.socket)? && lock.metadata()?.len() == size,
            "peer_source_claim_changed"
        );
        Ok(Some(saved.socket))
    }

    fn check_claim(&self, lock: &File, identity: Identity) -> Result<()> {
        ensure!(
            self.read_claim(lock)? == Some(identity) && self.socket(true)? == Some(identity),
            "peer_source_claim_changed"
        );
        self.verify_lock(lock)
    }

    fn unlink_owned(&self, lock: &File, identity: Identity) -> Result<()> {
        self.check_claim(lock, identity)?;
        self.unlink_socket()?;
        lock.set_len(0)?;
        Ok(())
    }

    fn unlink_socket(&self) -> Result<()> {
        // SAFETY: the exclusive claim is still held and the original
        // single-link socket is resolved relative to the pinned directory.
        ensure!(
            unsafe { libc::unlinkat(self.directory.as_raw_fd(), self.leaf.as_ptr(), 0) } == 0,
            "peer_source_socket_cleanup_failed"
        );
        Ok(())
    }

    fn rollback_bind(&self, lock: &mut File, socket: Identity, record: &[u8]) -> Result<()> {
        self.verify_lock(lock)?;
        if self.socket(false)? == Some(socket) {
            self.unlink_socket()?;
        }
        // Only write_all advances this descriptor's offset. A short write
        // permits clearing exactly that prefix, never an unrelated claim.
        let written = lock.stream_position()?;
        if written > 0 && written <= record.len() as u64 && lock.metadata()?.len() == written {
            let mut bytes = vec![0; written as usize];
            lock.read_exact_at(&mut bytes, 0)?;
            self.verify_lock(lock)?;
            if bytes == record[..bytes.len()] && lock.metadata()?.len() == written {
                lock.set_len(0)?;
            }
        }
        Ok(())
    }

    fn bind(self) -> Result<(UnixListener, SocketGuard)> {
        self.bind_with(Write::write_all)
    }

    fn bind_with(
        self,
        write: impl FnOnce(&mut File, &[u8]) -> io::Result<()>,
    ) -> Result<(UnixListener, SocketGuard)> {
        let (mut lock, free) = self.lock(true)?.context("peer_source_lock_missing")?;
        ensure!(free, "peer_source_socket_occupied");
        if let Some(old) = self.socket(true)? {
            self.check_claim(&lock, old)?;
            // Recover a crashed holder only after kernel refusal. A live
            // socket, contention or any ambiguous failure keeps the name.
            ensure!(
                self.dial(Instant::now() + Duration::from_millis(100))?
                    .is_none(),
                "peer_source_socket_occupied"
            );
            self.unlink_owned(&lock, old)?;
        } else {
            // An empty stable slot is reusable. Never truncate an unknown
            // record just because a socket name is currently absent.
            self.read_claim(&lock)?;
        }
        self.verify_lock(&lock)?;
        let listener = UnixListener::bind(&self.path)?;
        let mut identity = self.socket(false)?.context("peer_source_socket_missing")?;
        let mut record = Vec::new();
        let setup = (|| -> Result<()> {
            self.verify_lock(&lock)?;
            identity = self.restrict_socket(identity)?;
            record = serde_json::to_vec(&self.claim(&lock, identity)?)?;
            self.read_claim(&lock)?;
            lock.set_len(0)?;
            write(&mut lock, &record)?;
            self.check_claim(&lock, identity)
        })();
        if let Err(error) = setup {
            let _ = self.rollback_bind(&mut lock, identity, &record);
            return Err(error);
        }
        Ok((
            listener,
            SocketGuard {
                location: self,
                lock,
                identity,
            },
        ))
    }

    fn restrict_socket(&self, created: Identity) -> Result<Identity> {
        // SAFETY: restrict only the freshly bound socket relative to the
        // pinned directory. Never follow a replacement link.
        ensure!(
            unsafe {
                libc::fchmodat(
                    self.directory.as_raw_fd(),
                    self.leaf.as_ptr(),
                    0o600,
                    libc::AT_SYMLINK_NOFOLLOW,
                )
            } == 0,
            "peer_source_socket_changed"
        );
        let identity = self.socket(true)?.context("peer_source_socket_missing")?;
        ensure!(identity.same_object(&created), "peer_source_socket_changed");
        Ok(identity)
    }

    fn connect(self, budget: Duration) -> Result<UnixStream> {
        let deadline = Instant::now()
            .checked_add(budget)
            .context("peer_source_connect_timeout")?;
        ensure!(!budget.is_zero(), "peer_source_connect_timeout");
        let claim = self.lock(false)?;
        let Some(identity) = self.socket(true)? else {
            self.verify()?;
            if let Some((lock, free)) = claim {
                ensure!(free, "peer_source_socket_busy");
                self.read_claim(&lock)?;
            }
            return Err(OriginalSourceUnavailable.into());
        };
        let (lock, free) = claim.context("peer_source_claim_missing")?;
        self.check_claim(&lock, identity)?;
        let stream = self.dial(deadline)?;
        self.check_claim(&lock, identity)?;
        match (free, stream) {
            (true, None) => Err(OriginalSourceUnavailable.into()),
            (false, Some(stream)) => {
                // A closing owner must not become an authenticated connection.
                ensure!(
                    fs2::FileExt::try_lock_exclusive(&lock)
                        .is_err_and(|e| e.kind() == io::ErrorKind::WouldBlock),
                    "peer_source_lock_changed"
                );
                ensure!(Instant::now() < deadline, "peer_source_connect_timeout");
                Ok(stream)
            }
            _ => anyhow::bail!("peer_source_connect_unavailable"),
        }
    }

    // None means exactly ECONNREFUSED. Callers must independently prove
    // ownership of the abandoned name; refusal alone is not an absence.
    fn dial(&self, deadline: Instant) -> Result<Option<UnixStream>> {
        // SAFETY: this call produces a new owned descriptor on success.
        let fd = unsafe { libc::socket(libc::AF_UNIX, libc::SOCK_STREAM, 0) };
        ensure!(fd >= 0, "peer_source_connect_unavailable");
        // SAFETY: ownership of the freshly created socket is transferred once.
        let stream = UnixStream::from(unsafe { OwnedFd::from_raw_fd(fd) });
        // SAFETY: the stream retains fd while setting its close-on-exec bit.
        ensure!(
            unsafe { libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC) } == 0,
            "peer_source_connect_unavailable"
        );
        stream.set_nonblocking(true)?;
        // SAFETY: sockaddr_un is a plain ABI value, including a NUL-padded path.
        let mut addr: libc::sockaddr_un = unsafe { std::mem::zeroed() };
        let name = self.path.as_os_str().as_bytes();
        ensure!(
            name.len() < addr.sun_path.len(),
            "peer_source_address_limit"
        );
        addr.sun_family = libc::AF_UNIX as libc::sa_family_t;
        for (slot, byte) in addr.sun_path.iter_mut().zip(name) {
            *slot = *byte as libc::c_char
        }
        let length = (offset_of!(libc::sockaddr_un, sun_path) + name.len() + 1) as libc::socklen_t;
        #[cfg(target_os = "macos")]
        {
            addr.sun_len = length as u8;
        }
        // SAFETY: length is bounded by the checked sockaddr_un path capacity.
        if unsafe { libc::connect(fd, (&raw const addr).cast(), length) } != 0 {
            let error = io::Error::last_os_error();
            if error.raw_os_error() == Some(libc::ECONNREFUSED) {
                return Ok(None);
            }
            ensure!(
                matches!(
                    error.raw_os_error(),
                    Some(libc::EINPROGRESS | libc::EINTR | libc::EAGAIN)
                ),
                "peer_source_connect_unavailable"
            );
            let mut poll = libc::pollfd {
                fd,
                events: libc::POLLOUT,
                revents: 0,
            };
            loop {
                let remaining = deadline
                    .checked_duration_since(Instant::now())
                    .context("peer_source_connect_timeout")?;
                let ms = remaining.as_millis().clamp(1, i32::MAX as u128) as i32;
                // SAFETY: poll borrows one initialized entry for the bounded wait.
                let ready = unsafe { libc::poll(&mut poll, 1, ms) };
                if ready < 0 && io::Error::last_os_error().kind() == io::ErrorKind::Interrupted {
                    continue;
                }
                ensure!(ready > 0, "peer_source_connect_timeout");
                if let Some(error) = stream.take_error()? {
                    if error.raw_os_error() == Some(libc::ECONNREFUSED) {
                        return Ok(None);
                    }
                    return Err(error.into());
                }
                ensure!(
                    poll.revents & libc::POLLOUT != 0,
                    "peer_source_connect_unavailable"
                );
                break;
            }
        }
        ensure!(
            stream.peer_addr()?.as_pathname() == Some(self.path.as_path()),
            "peer_source_socket_changed"
        );
        self.verify()?;
        ensure!(Instant::now() < deadline, "peer_source_connect_timeout");
        stream.set_nonblocking(false)?;
        Ok(Some(stream))
    }
}

impl Drop for SocketGuard {
    fn drop(&mut self) {
        let _ = self.location.unlink_owned(&self.lock, self.identity);
    }
}

#[cfg(target_os = "macos")]
pub(super) fn listen(source: &SessionAddressV1) -> Result<(UnixListener, SocketGuard)> {
    Location::open(root()?, source, true)?.bind()
}
#[cfg(target_os = "macos")]
pub(super) fn connect(source: &SessionAddressV1, budget: Duration) -> Result<UnixStream> {
    Location::open(root()?, source, false)?.connect(budget)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::{PermissionsExt, symlink};

    fn source() -> SessionAddressV1 {
        SessionAddressV1 {
            target_id: "target".into(),
            workspace_id: "workspace".into(),
            thread_id: "thread".into(),
        }
    }

    #[test]
    fn partial_claim_write_rolls_back_and_allows_same_source_to_retry() -> Result<()> {
        let temp = tempfile::Builder::new().prefix("kc").tempdir_in("/tmp")?;
        let root = temp.path().canonicalize()?;
        let source = source();
        let address = Location::open(&root, &source, true)?;
        let path = address.path.clone();
        let result = address.bind_with(|lock, record| {
            lock.write_all(&record[..7])?;
            Err(io::Error::other("injected claim write failure"))
        });
        let error = result.err().context("unexpected bind success")?;
        assert_eq!(error.to_string(), "injected claim write failure");
        assert!(!path.try_exists()?);
        assert!(fs::read(path.with_extension("lock"))?.is_empty());
        let (_listener, _guard) = Location::open(&root, &source, true)?.bind()?;
        Location::open(&root, &source, false)?.connect(Duration::from_secs(1))?;
        Ok(())
    }

    #[test]
    fn failed_bind_preserves_replaced_socket_and_unknown_claim() -> Result<()> {
        let temp = tempfile::Builder::new().prefix("kc").tempdir_in("/tmp")?;
        let root = temp.path().canonicalize()?;
        let address = Location::open(&root, &source(), true)?;
        let path = address.path.clone();
        let slot = path.with_extension("lock");
        let mut replacement_inode = None;
        let result = address.bind_with(|lock, record| {
            lock.write_all(&record[..7])?;
            fs::rename(&path, root.join("previous"))?;
            let _replacement = UnixListener::bind(&path)?;
            replacement_inode = Some(fs::symlink_metadata(&path)?.ino());
            fs::write(&slot, b"foreign")?;
            Err(io::Error::other("injected claim write failure"))
        });
        assert!(result.is_err());
        assert_eq!(fs::read(&slot)?, b"foreign");
        assert_eq!(Some(fs::symlink_metadata(&path)?.ino()), replacement_inode);
        Ok(())
    }

    #[test]
    fn held_socket_survives_collision_and_does_not_remove_a_replacement() -> Result<()> {
        let temp = tempfile::Builder::new().prefix("kc").tempdir_in("/tmp")?;
        let root = temp.path().canonicalize()?;
        let source = source();
        let address = Location::open(&root, &source, true)?;
        let path = address.path.clone();
        let (listener, guard) = address.bind()?;
        assert!(Location::open(&root, &source, true)?.bind().is_err());
        let stream = Location::open(&root, &source, false)?.connect(Duration::from_secs(1))?;
        let (peer, _) = listener.accept()?;
        assert_eq!(stream.peer_addr()?.as_pathname(), Some(path.as_path()));
        // SAFETY: both queries borrow this connected stream and return flags.
        let (flags, fd_flags) = unsafe {
            (
                libc::fcntl(stream.as_raw_fd(), libc::F_GETFL),
                libc::fcntl(stream.as_raw_fd(), libc::F_GETFD),
            )
        };
        assert!(flags >= 0 && flags & libc::O_NONBLOCK == 0);
        assert!(fd_flags >= 0 && fd_flags & libc::FD_CLOEXEC != 0);
        assert_eq!(fs::symlink_metadata(&path)?.mode() & 0o777, 0o600);
        #[cfg(target_os = "macos")]
        {
            let image = Image::capture()?;
            image.verify_peer(stream.as_raw_fd())?;
            image.verify_peer(peer.as_raw_fd())?;
        }
        drop((stream, peer));
        fs::rename(&path, root.join("previous"))?;
        let other = UnixListener::bind(&path)?;
        let original = fs::symlink_metadata(&path)?.ino();
        drop((listener, guard));
        assert_eq!(fs::symlink_metadata(&path)?.ino(), original);
        drop(other);
        Ok(())
    }

    #[test]
    #[cfg(target_os = "macos")]
    fn separate_processes_verify_each_other_before_sending() -> Result<()> {
        use std::io::Read;
        const CHILD: &str = "KCODER_TEST_DARWIN_PEER_PARENT";
        const BUDGET: Duration = Duration::from_secs(5);
        let image = Image::capture()?;
        let source = source();
        let check = |socket: &UnixStream, expected: u32| -> Result<()> {
            let fd = socket.as_raw_fd();
            ensure!(expected != std::process::id());
            ensure!(Image::peer(fd)?.0 as u32 == expected);
            image.verify_peer(fd)?;
            socket.set_read_timeout(Some(BUDGET))?;
            socket.set_write_timeout(Some(BUDGET))?;
            Ok(())
        };
        if let Ok(parent) = std::env::var(CHILD) {
            let root = std::env::current_dir()?.canonicalize()?;
            ensure!(root.parent() == Some(Path::new("/tmp").canonicalize()?.as_path()));
            let mut stream = Location::open(&root, &source, false)?.connect(BUDGET)?;
            check(&stream, parent.parse()?)?;
            stream.write_all(b"ping")?;
            let mut reply = [0; 4];
            stream.read_exact(&mut reply)?;
            ensure!(&reply == b"pong");
            return Ok(());
        }
        let temp = tempfile::Builder::new().prefix("kc").tempdir_in("/tmp")?;
        let root = temp.path().canonicalize()?;
        let (listener, _guard) = Location::open(&root, &source, true)?.bind()?;
        listener.set_nonblocking(true)?;
        let (_, module) = module_path!().split_once("::").context("test module")?;
        let mut child = std::process::Command::new(std::env::current_exe()?)
            .arg("--exact")
            .arg(format!(
                "{module}::separate_processes_verify_each_other_before_sending"
            ))
            .current_dir(&root)
            .env_clear()
            .env(CHILD, std::process::id().to_string())
            .spawn()?;
        let deadline = Instant::now() + BUDGET;
        let result = (|| -> Result<()> {
            let mut stream = loop {
                match listener.accept() {
                    Ok((stream, _)) => break stream,
                    Err(e) if e.kind() == io::ErrorKind::WouldBlock => {
                        ensure!(child.try_wait()?.is_none() && Instant::now() < deadline);
                        std::thread::sleep(Duration::from_millis(10));
                    }
                    Err(e) => return Err(e.into()),
                }
            };
            stream.set_nonblocking(false)?;
            check(&stream, child.id())?;
            let mut request = [0; 4];
            stream.read_exact(&mut request)?;
            ensure!(&request == b"ping");
            stream.write_all(b"pong")?;
            while child.try_wait()?.is_none() {
                ensure!(Instant::now() < deadline);
                std::thread::sleep(Duration::from_millis(10));
            }
            Ok(())
        })();
        if result.is_err() {
            let _ = child.kill();
        }
        let status = child.wait()?;
        result?;
        ensure!(status.success());
        Ok(())
    }

    #[test]
    fn private_parent_must_stay_the_original_directory_and_scope() -> Result<()> {
        let temp = tempfile::Builder::new().prefix("kc").tempdir_in("/tmp")?;
        let root = temp.path().canonicalize()?;
        let mut source = source();
        let first = Location::open(&root, &source, true)?;
        source.workspace_id.push('2');
        let second = Location::open(&root, &source, false)?;
        assert_ne!(first.path, second.path);
        let parent = first.path.parent().unwrap().to_owned();
        let original = root.join("previous");
        fs::rename(&parent, &original)?;
        symlink(&original, &parent)?;
        assert!(Location::open(&root, &source, true).is_err());
        assert!(Location::open(&root, &source, false).is_err());
        fs::remove_file(&parent)?;
        fs::DirBuilder::new().mode(0o700).create(&parent)?;
        assert!(first.bind().is_err());
        assert!(second.verify().is_err());
        Ok(())
    }

    #[test]
    fn absence_is_distinct_from_invalid_or_unreachable_socket() -> Result<()> {
        let temp = tempfile::Builder::new().prefix("kc").tempdir_in("/tmp")?;
        let root = temp.path().canonicalize()?;
        let source = source();
        let address = Location::open(&root, &source, true)?;
        let path = address.path.clone();
        let connect = || Location::open(&root, &source, false)?.connect(Duration::from_millis(100));
        assert!(connect().unwrap_err().is::<OriginalSourceUnavailable>());
        let (listener, guard) = address.bind()?;
        assert!(
            Location::open(&root, &source, false)?
                .connect(Duration::ZERO)
                .is_err()
        );
        drop(listener);
        assert!(!connect().unwrap_err().is::<OriginalSourceUnavailable>());
        drop(guard);
        assert!(!path.exists());
        symlink(root.join("missing"), &path)?;
        assert!(!connect().unwrap_err().is::<OriginalSourceUnavailable>());
        fs::remove_file(&path)?;
        fs::write(&path, b"other")?;
        assert!(!connect().unwrap_err().is::<OriginalSourceUnavailable>());
        assert!(Location::open(&root, &source, true)?.bind().is_err());
        assert_eq!(fs::read(&path)?, b"other");
        let parent = path.parent().unwrap();
        fs::set_permissions(parent, fs::Permissions::from_mode(0o755))?;
        assert!(Location::open(&root, &source, false).is_err());
        Ok(())
    }

    #[test]
    fn unrecognized_claim_is_not_absence_or_permission_to_replace() -> Result<()> {
        let temp = tempfile::Builder::new().prefix("kc").tempdir_in("/tmp")?;
        let root = temp.path().canonicalize()?;
        let source = source();
        let loc = Location::open(&root, &source, true)?;
        let slot = loc.path.with_extension("lock");
        fs::write(&slot, b"foreign")?;
        fs::set_permissions(&slot, fs::Permissions::from_mode(0o600))?;
        let error = loc.connect(Duration::from_millis(100)).unwrap_err();
        assert!(!error.is::<OriginalSourceUnavailable>());
        assert!(Location::open(&root, &source, true)?.bind().is_err());
        assert_eq!(fs::read(&slot)?, b"foreign");
        Ok(())
    }

    #[test]
    fn crashed_listener_is_observed_without_writes_then_reclaimed() -> Result<()> {
        const CHILD: &str = "KCODER_TEST_DARWIN_ENDPOINT_CRASH";
        let source = source();
        if let Some(marker) = std::env::var_os(CHILD) {
            let root = std::env::current_dir()?.canonicalize()?;
            ensure!(
                root.parent() == Some(Path::new("/tmp").canonicalize()?.as_path())
                    && root.file_name() == Some(marker.as_os_str())
                    && marker.as_bytes().starts_with(b"k-"),
                "invalid isolated endpoint test root"
            );
            let _owner = Location::open(&root, &source, true)?.bind()?;
            // Do not run any destructor. The kernel alone releases this claim.
            std::process::exit(37);
        }
        let temp = tempfile::Builder::new().prefix("k-").tempdir_in("/tmp")?;
        let root = temp.path().canonicalize()?;
        let (_, module) = module_path!().split_once("::").context("test module")?;
        let exit = std::process::Command::new(std::env::current_exe()?)
            .arg("--exact")
            .arg(format!(
                "{module}::crashed_listener_is_observed_without_writes_then_reclaimed"
            ))
            .current_dir(&root)
            .env_clear()
            .env(CHILD, root.file_name().unwrap())
            .status()?;
        assert_eq!(exit.code(), Some(37));
        let loc = Location::open(&root, &source, false)?;
        let path = loc.path.clone();
        let slot = path.with_extension("lock");
        let prior = fs::read(&slot)?;
        let stamp = loc.socket(true)?.unwrap();
        let connect = || Location::open(&root, &source, false)?.connect(Duration::from_millis(500));
        let blocker = File::open(&slot)?;
        fs2::FileExt::try_lock_exclusive(&blocker)?;
        assert!(!connect().unwrap_err().is::<OriginalSourceUnavailable>());
        assert!(Location::open(&root, &source, true)?.bind().is_err());
        drop(blocker);
        assert!(connect().unwrap_err().is::<OriginalSourceUnavailable>());
        assert_eq!(loc.socket(true)?, Some(stamp));
        assert_eq!(fs::read(&slot)?, prior);
        let (listener, guard) = Location::open(&root, &source, true)?.bind()?;
        let stream = connect()?;
        drop((stream, listener, guard));
        assert!(!path.exists());
        Ok(())
    }
}
