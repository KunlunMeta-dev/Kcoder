//! Observe namespace changes in a held Linux directory.
use super::PrivateDirectory;
use std::ffi::CString;
use std::fs::File;
use std::io::{self, Read};
use std::os::fd::{AsRawFd, FromRawFd};

const NAME_EVENTS: u32 =
    libc::IN_CREATE | libc::IN_DELETE | libc::IN_MOVED_FROM | libc::IN_MOVED_TO;
const INVALIDATED: u32 =
    libc::IN_MOVE_SELF | libc::IN_DELETE_SELF | libc::IN_UNMOUNT | libc::IN_IGNORED;
/// A per-operation watch. Once a relevant event or observation failure occurs,
/// this watch never reports the namespace unchanged again.
pub struct DirectoryNamespaceWatch<'a> {
    parent: &'a PrivateDirectory,
    queue: File,
    valid: bool,
}

impl PrivateDirectory {
    /// Watch the namespace of the held directory. Currently
    /// supported on local ext filesystems and tmpfs. The watch records only
    /// local VFS namespace changes and does not freeze file contents.
    pub fn watch_namespace(&self) -> io::Result<DirectoryNamespaceWatch<'_>> {
        if !matches!(filesystem_type(&self.directory)?, 0xef53 | 0x0102_1994) {
            return Err(io::Error::from(io::ErrorKind::Unsupported));
        }
        let proc_fds = File::open("/proc/self/fd")?;
        if filesystem_type(&proc_fds)? != 0x9fa0 {
            return Err(io::Error::from(io::ErrorKind::Unsupported));
        }
        let path = CString::new(format!(
            "/proc/self/fd/{}/{}",
            proc_fds.as_raw_fd(),
            self.directory.as_raw_fd()
        ))
        .map_err(io::Error::other)?;
        // SAFETY: the syscall takes flags only and returns an owned descriptor.
        let queue = owned_fd(unsafe { libc::inotify_init1(libc::IN_NONBLOCK | libc::IN_CLOEXEC) })?;
        // SAFETY: path is NUL-terminated. Both referenced handles stay live.
        let watch_id = unsafe {
            libc::inotify_add_watch(
                queue.as_raw_fd(),
                path.as_ptr(),
                NAME_EVENTS | INVALIDATED | libc::IN_ONLYDIR,
            )
        };
        if watch_id < 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(DirectoryNamespaceWatch {
            parent: self,
            queue,
            valid: true,
        })
    }
}

impl DirectoryNamespaceWatch<'_> {
    /// Check for an intervening namespace change, invalidation or overflow.
    /// Any event invalidates the observation, including differently cased
    /// names on a case-folding filesystem.
    pub fn unchanged(&mut self) -> io::Result<bool> {
        if !self.valid {
            return Ok(false);
        }
        self.valid = false;
        directory_barrier(&self.parent.directory)?;
        let mut buffer = [0_u8; 4096];
        match self.queue.read(&mut buffer) {
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                self.valid = true;
                Ok(true)
            }
            Err(error) => Err(error),
            Ok(0) => Err(io::Error::from(io::ErrorKind::UnexpectedEof)),
            Ok(_) => Ok(false),
        }
    }
}

fn directory_barrier(parent: &File) -> io::Result<()> {
    // Open a separate description for "." so getdents64 does not move any
    // caller's directory cursor. VFS link/unlink/rename queue their events
    // under the parent inode lock. getdents64 takes that same lock shared,
    // so a prior mutation cannot still be waiting to queue its event.
    // SAFETY: parent is live and the static name is NUL-terminated.
    let dir = owned_fd(unsafe {
        libc::openat(
            parent.as_raw_fd(),
            c".".as_ptr(),
            libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
        )
    })?;
    let mut buffer = [0_u8; 512];
    // SAFETY: the descriptor and fixed writable buffer are live for the syscall.
    if unsafe {
        libc::syscall(
            libc::SYS_getdents64,
            dir.as_raw_fd(),
            buffer.as_mut_ptr(),
            buffer.len(),
        )
    } < 0
    {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

fn filesystem_type(file: &File) -> io::Result<u64> {
    let mut info = std::mem::MaybeUninit::<libc::statfs>::uninit();
    // SAFETY: the descriptor is live and the output is correctly sized.
    if unsafe { libc::fstatfs(file.as_raw_fd(), info.as_mut_ptr()) } != 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: successful fstatfs initialized the output.
    Ok(unsafe { info.assume_init() }.f_type as u64)
}

fn owned_fd(fd: i32) -> io::Result<File> {
    if fd < 0 {
        Err(io::Error::last_os_error())
    } else {
        // SAFETY: the successful syscall transferred ownership of this descriptor.
        Ok(unsafe { File::from_raw_fd(fd) })
    }
}
