//! Identity, link count, stamps and type of one held handle, read from the handle itself.
//!
//! `std::fs::Metadata` exposes these on Unix only (the Windows accessors are unstable), so
//! callers that compare identities across platforms read them here instead. Nothing here
//! reopens a path, follows a link or grants any authority.
use super::{PrivateDirectory, PrivateEntryHandle};
use std::fs::File;
use std::io;
use std::path::Path;

/// Facts of one filesystem object as its open handle reports them.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct NativeEntryFacts {
    /// Unix `st_dev`; the Windows volume serial number.
    pub device: u64,
    /// Unix `st_ino`; the Windows 64-bit file index.
    pub file_id: u64,
    pub len: u64,
    pub link_count: u64,
    /// Last data modification as (seconds, nanoseconds) of the platform clock.
    pub modified: (i64, i64),
    /// Last status change as (seconds, nanoseconds) of the platform clock.
    pub changed: (i64, i64),
    /// A symbolic link, or on Windows any reparse point. Never followed.
    pub is_link: bool,
    pub is_directory: bool,
    pub is_file: bool,
}

impl NativeEntryFacts {
    /// Facts of an already open file or directory handle.
    pub fn of_file(file: &File) -> io::Result<Self> {
        platform::of_file(file)
    }

    /// Facts of the object `path` names without following a final link. This opens the
    /// object only to read its attributes and is meant for paths outside a held boundary,
    /// where no handle-relative walk exists.
    pub fn of_path_no_follow(path: &Path) -> io::Result<Self> {
        platform::of_path(path, false)
    }

    /// Facts of the object `path` names after following links.
    pub fn of_path_followed(path: &Path) -> io::Result<Self> {
        platform::of_path(path, true)
    }
}

impl PrivateEntryHandle<'_> {
    /// Facts of the probed entry itself; a link is described, never its target.
    pub fn native_facts(&self) -> io::Result<NativeEntryFacts> {
        #[cfg(unix)]
        {
            Ok(platform::of_metadata(&self.metadata))
        }
        #[cfg(windows)]
        {
            platform::of_file(&self.file)
        }
    }
}

impl PrivateDirectory {
    /// Facts of the held directory handle.
    pub fn native_facts(&self) -> io::Result<NativeEntryFacts> {
        platform::of_file(&self.directory)
    }
}

#[cfg(unix)]
mod platform {
    use super::NativeEntryFacts;
    use std::fs::{File, Metadata};
    use std::io;
    use std::os::unix::fs::MetadataExt;
    use std::path::Path;

    pub(super) fn of_metadata(metadata: &Metadata) -> NativeEntryFacts {
        let file_type = metadata.file_type();
        NativeEntryFacts {
            device: metadata.dev(),
            file_id: metadata.ino(),
            len: metadata.len(),
            link_count: metadata.nlink(),
            modified: (metadata.mtime(), metadata.mtime_nsec()),
            changed: (metadata.ctime(), metadata.ctime_nsec()),
            is_link: file_type.is_symlink(),
            is_directory: file_type.is_dir(),
            is_file: file_type.is_file(),
        }
    }

    pub(super) fn of_file(file: &File) -> io::Result<NativeEntryFacts> {
        Ok(of_metadata(&file.metadata()?))
    }

    pub(super) fn of_path(path: &Path, follow: bool) -> io::Result<NativeEntryFacts> {
        let metadata = if follow {
            std::fs::metadata(path)?
        } else {
            std::fs::symlink_metadata(path)?
        };
        Ok(of_metadata(&metadata))
    }
}

#[cfg(windows)]
mod platform {
    use super::NativeEntryFacts;
    use std::fs::{File, OpenOptions};
    use std::io;
    use std::os::windows::fs::OpenOptionsExt;
    use std::os::windows::io::AsRawHandle;
    use std::path::Path;
    use windows_sys::Win32::Foundation::{FILETIME, HANDLE};
    use windows_sys::Win32::Storage::FileSystem::{
        BY_HANDLE_FILE_INFORMATION, FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT,
        FILE_BASIC_INFO, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT,
        FILE_READ_ATTRIBUTES, FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE, FileBasicInfo,
        GetFileInformationByHandle, GetFileInformationByHandleEx,
    };

    const TICKS_PER_SECOND: i64 = 10_000_000;

    /// 100-nanosecond ticks since 1601 as (seconds, nanoseconds) of the same epoch. The
    /// pair is only compared for equality, so the epoch is irrelevant.
    fn split_ticks(ticks: i64) -> (i64, i64) {
        (
            ticks.div_euclid(TICKS_PER_SECOND),
            ticks.rem_euclid(TICKS_PER_SECOND) * 100,
        )
    }

    fn filetime_ticks(time: FILETIME) -> i64 {
        ((u64::from(time.dwHighDateTime) << 32) | u64::from(time.dwLowDateTime)) as i64
    }

    pub(super) fn of_file(file: &File) -> io::Result<NativeEntryFacts> {
        let handle = file.as_raw_handle() as HANDLE;
        let mut information: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
        // SAFETY: `information` is a writable POD result and `file` owns a live handle.
        if unsafe { GetFileInformationByHandle(handle, &mut information) } == 0 {
            return Err(io::Error::last_os_error());
        }
        let mut basic: FILE_BASIC_INFO = unsafe { std::mem::zeroed() };
        // SAFETY: the buffer is a correctly sized FILE_BASIC_INFO for this class.
        if unsafe {
            GetFileInformationByHandleEx(
                handle,
                FileBasicInfo,
                (&mut basic as *mut FILE_BASIC_INFO).cast(),
                std::mem::size_of::<FILE_BASIC_INFO>() as u32,
            )
        } == 0
        {
            return Err(io::Error::last_os_error());
        }
        let attributes = information.dwFileAttributes;
        // Every reparse point counts as a link: junctions, symlinks, mount points and
        // provider placeholders are all names that can resolve somewhere else.
        let is_link = attributes & FILE_ATTRIBUTE_REPARSE_POINT != 0;
        let is_directory = !is_link && attributes & FILE_ATTRIBUTE_DIRECTORY != 0;
        Ok(NativeEntryFacts {
            device: u64::from(information.dwVolumeSerialNumber),
            file_id: (u64::from(information.nFileIndexHigh) << 32)
                | u64::from(information.nFileIndexLow),
            len: (u64::from(information.nFileSizeHigh) << 32) | u64::from(information.nFileSizeLow),
            link_count: u64::from(information.nNumberOfLinks),
            modified: split_ticks(filetime_ticks(information.ftLastWriteTime)),
            changed: split_ticks(basic.ChangeTime),
            is_link,
            is_directory,
            is_file: !is_link && !is_directory,
        })
    }

    pub(super) fn of_path(path: &Path, follow: bool) -> io::Result<NativeEntryFacts> {
        let flags = FILE_FLAG_BACKUP_SEMANTICS
            | if follow {
                0
            } else {
                FILE_FLAG_OPEN_REPARSE_POINT
            };
        let file = OpenOptions::new()
            .access_mode(FILE_READ_ATTRIBUTES)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)
            .custom_flags(flags)
            .open(path)?;
        of_file(&file)
    }
}
