//! Linux holds the abstract socket through the listener itself.
use super::*;
use std::{
    fs::File,
    os::{
        fd::{AsRawFd, FromRawFd, OwnedFd, RawFd},
        linux::net::SocketAddrExt,
        unix::{
            fs::MetadataExt,
            net::{SocketAddr, UnixListener, UnixStream},
        },
    },
};

pub(super) fn listen(source: &SessionAddressV1) -> Result<UnixListener> {
    Ok(UnixListener::bind_addr(&address(source)?)?)
}

/// An open executable identity captured once at the host load boundary. Warm
/// checks compare kernel file identities; they never hash the full executable.
pub(super) struct Image {
    file: File,
    device: u64,
    inode: u64,
    uid: u32,
}
impl Image {
    pub(super) fn capture() -> Result<Self> {
        let file = File::open("/proc/self/exe")?;
        let metadata = file.metadata()?;
        Ok(Self {
            file,
            device: metadata.dev(),
            inode: metadata.ino(),
            uid: unsafe { libc::geteuid() },
        })
    }
    pub(super) fn verify_peer(&self, fd: RawFd) -> Result<()> {
        let mut credentials: libc::ucred = unsafe { std::mem::zeroed() };
        let mut length = std::mem::size_of::<libc::ucred>() as libc::socklen_t;
        ensure!(
            unsafe {
                libc::getsockopt(
                    fd,
                    libc::SOL_SOCKET,
                    libc::SO_PEERCRED,
                    (&mut credentials as *mut libc::ucred).cast(),
                    &mut length,
                )
            } == 0
                && length as usize == std::mem::size_of::<libc::ucred>()
                && credentials.uid == self.uid
                && credentials.pid > 0,
            "peer_source_native_peer_unavailable"
        );
        let current = self.file.metadata()?;
        let peer = File::open(format!("/proc/{}/exe", credentials.pid))?.metadata()?;
        ensure!(
            current.dev() == self.device
                && current.ino() == self.inode
                && peer.dev() == self.device
                && peer.ino() == self.inode,
            "peer_source_native_image_changed"
        );
        Ok(())
    }
}
fn address(source: &SessionAddressV1) -> Result<SocketAddr> {
    source.validate().map_err(anyhow::Error::msg)?;
    let digest = format!(
        "{:x}",
        Sha256::digest(serde_json::to_vec(&(
            "kcoder.peer-source.endpoint.v1",
            source
        ))?)
    );
    Ok(SocketAddr::from_abstract_name(
        format!("kcoder-peer-v1-{digest}").as_bytes(),
    )?)
}
pub(super) fn connect(source: &SessionAddressV1, budget: Duration) -> Result<UnixStream> {
    let address = address(source)?;
    let name = address
        .as_abstract_name()
        .context("peer_source_address_invalid")?;
    // Nonblocking connect keeps a saturated local accept queue inside the
    // caller's deadline, rather than waiting indefinitely for a dead peer.
    let descriptor = unsafe {
        libc::socket(
            libc::AF_UNIX,
            libc::SOCK_STREAM | libc::SOCK_CLOEXEC | libc::SOCK_NONBLOCK,
            0,
        )
    };
    ensure!(descriptor >= 0, "peer_source_connect_unavailable");
    let descriptor = unsafe { OwnedFd::from_raw_fd(descriptor) };
    let mut raw: libc::sockaddr_un = unsafe { std::mem::zeroed() };
    raw.sun_family = libc::AF_UNIX as libc::sa_family_t;
    ensure!(name.len() < raw.sun_path.len(), "peer_source_address_limit");
    for (slot, byte) in raw.sun_path.iter_mut().skip(1).zip(name) {
        *slot = *byte as libc::c_char;
    }
    let length =
        (std::mem::offset_of!(libc::sockaddr_un, sun_path) + 1 + name.len()) as libc::socklen_t;
    let connected = unsafe {
        libc::connect(
            descriptor.as_raw_fd(),
            (&raw as *const libc::sockaddr_un).cast(),
            length,
        )
    };
    if connected != 0 {
        let error = std::io::Error::last_os_error();
        if matches!(
            error.raw_os_error(),
            Some(libc::ENOENT | libc::ECONNREFUSED)
        ) {
            return Err(OriginalSourceUnavailable.into());
        }
        ensure!(
            matches!(error.raw_os_error(), Some(libc::EINPROGRESS | libc::EAGAIN)),
            "peer_source_connect_unavailable"
        );
        let mut poll = libc::pollfd {
            fd: descriptor.as_raw_fd(),
            events: libc::POLLOUT,
            revents: 0,
        };
        ensure!(
            unsafe {
                libc::poll(
                    &mut poll,
                    1,
                    budget.as_millis().min(i32::MAX as u128) as i32,
                )
            } > 0,
            "peer_source_connect_timeout"
        );
        let mut status: libc::c_int = 0;
        let mut bytes = std::mem::size_of::<libc::c_int>() as libc::socklen_t;
        let observed = unsafe {
            libc::getsockopt(
                descriptor.as_raw_fd(),
                libc::SOL_SOCKET,
                libc::SO_ERROR,
                (&mut status as *mut libc::c_int).cast(),
                &mut bytes,
            )
        };
        ensure!(observed == 0, "peer_source_connect_unavailable");
        if matches!(status, libc::ENOENT | libc::ECONNREFUSED) {
            return Err(OriginalSourceUnavailable.into());
        }
        ensure!(status == 0, "peer_source_connect_unavailable");
    }
    let stream = UnixStream::from(descriptor);
    stream.set_nonblocking(false)?;
    Ok(stream)
}
