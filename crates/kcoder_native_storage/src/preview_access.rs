//! Admit a replacement only when its access and file stream semantics match.
use std::{
    fs::File,
    os::windows::{fs::MetadataExt, io::AsRawHandle},
};
use windows_sys::Win32::{
    Foundation::LocalFree,
    Security::{
        Authorization::{GetSecurityInfo, SE_FILE_OBJECT},
        DACL_SECURITY_INFORMATION, GROUP_SECURITY_INFORMATION, GetSecurityDescriptorLength,
        LABEL_SECURITY_INFORMATION, OWNER_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR,
    },
    Storage::FileSystem::{
        FILE_ATTRIBUTE_ARCHIVE, FILE_ATTRIBUTE_NORMAL, FILE_STREAM_INFO, FileStreamInfo,
        GetFileInformationByHandleEx,
    },
};

#[derive(PartialEq, Eq)]
pub(super) struct PreviewAccess {
    descriptor: Vec<u8>,
    attributes: u32,
}

impl PreviewAccess {
    pub(super) fn read(file: &File) -> Option<Self> {
        if !has_only_unnamed_data_stream(file) {
            return None;
        }
        let descriptor = descriptor(file)?;
        // NTFS enables Archive on ordinary saves and may use Normal when all flags are clear.
        let attributes = file.metadata().ok()?.file_attributes()
            & !(FILE_ATTRIBUTE_ARCHIVE | FILE_ATTRIBUTE_NORMAL);
        Some(Self {
            descriptor,
            attributes,
        })
    }
}

fn has_only_unnamed_data_stream(file: &File) -> bool {
    // A single unnamed stream fits in this aligned buffer. More-data and
    // unsupported-filesystem errors are both reasons to keep preview read-only.
    let mut storage = [0u64; 16];
    // SAFETY: this is a live file handle and an aligned writable buffer.
    if unsafe {
        GetFileInformationByHandleEx(
            file.as_raw_handle().cast(),
            FileStreamInfo,
            storage.as_mut_ptr().cast(),
            size_of_val(&storage) as u32,
        )
    } == 0
    {
        return false;
    }
    // SAFETY: FileStreamInfo initialized the fixed header in the aligned buffer.
    let info = unsafe { &*storage.as_ptr().cast::<FILE_STREAM_INFO>() };
    const STREAM: &[u16] = &[58, 58, 36, 68, 65, 84, 65]; // ::$DATA
    if info.NextEntryOffset != 0 || info.StreamNameLength as usize != size_of_val(STREAM) {
        return false;
    }
    let offset = std::mem::offset_of!(FILE_STREAM_INFO, StreamName);
    // SAFETY: the exact small name fits in the initialized buffer at its UTF-16-aligned offset.
    let name = unsafe {
        std::slice::from_raw_parts(
            storage.as_ptr().cast::<u8>().add(offset).cast::<u16>(),
            STREAM.len(),
        )
    };
    name == STREAM
}

struct OwnedDescriptor(PSECURITY_DESCRIPTOR);

impl Drop for OwnedDescriptor {
    fn drop(&mut self) {
        // SAFETY: GetSecurityInfo allocated this descriptor with LocalAlloc.
        unsafe { LocalFree(self.0.cast()) };
    }
}

fn descriptor(file: &File) -> Option<Vec<u8>> {
    let mut data = std::ptr::null_mut();
    let read = OWNER_SECURITY_INFORMATION
        | GROUP_SECURITY_INFORMATION
        | DACL_SECURITY_INFORMATION
        | LABEL_SECURITY_INFORMATION;
    // SAFETY: the handle and descriptor output remain live throughout the call.
    if unsafe {
        GetSecurityInfo(
            file.as_raw_handle().cast(),
            SE_FILE_OBJECT,
            read,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            &mut data,
        )
    } != 0
        || data.is_null()
    {
        return None;
    }
    let data = OwnedDescriptor(data);
    // SAFETY: the successful query returned a self-relative descriptor owned by data.
    let len = unsafe { GetSecurityDescriptorLength(data.0) } as usize;
    if len == 0 || len > 128 * 1024 {
        return None;
    }
    // SAFETY: GetSecurityDescriptorLength describes this live descriptor allocation.
    Some(unsafe { std::slice::from_raw_parts(data.0.cast::<u8>(), len) }.to_vec())
}
