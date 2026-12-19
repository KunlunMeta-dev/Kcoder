//! Windows preview and guarded text saves for one desktop-opened file.
use crate::abi::{AsyncHandle, Env, Fault, Info, Value};
use crate::preview_access::PreviewAccess;
use anyhow::Result;
use kcoder_fs::{NativeEntryFacts, PrivateDirectory};
use sha2::{Digest, Sha256};
use std::{
    ffi::c_void,
    fs::File,
    io::Read,
    path::{Component, Path, PathBuf, Prefix},
    ptr::null_mut,
};
use windows_sys::Win32::Storage::FileSystem::GetDriveTypeW;

enum Kind {
    Text,
    Binary,
}

impl Kind {
    fn limit(&self) -> u64 {
        match self {
            Self::Text => 512 * 1024,
            Self::Binary => 32 * 1024 * 1024,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum PreviewError {
    InvalidPath,
    NotLocal,
    Unavailable,
    Changed,
    TooLarge,
    InvalidUtf8,
    ReadOnly,
    SaveUnknown,
}

impl PreviewError {
    fn code(&self) -> &'static str {
        match self {
            Self::InvalidPath => "external_file_invalid_path",
            Self::NotLocal => "external_file_not_local",
            Self::Unavailable => "external_file_unavailable",
            Self::Changed => "external_file_changed",
            Self::TooLarge => "external_file_too_large",
            Self::InvalidUtf8 => "external_file_invalid_utf8",
            Self::ReadOnly => "external_file_read_only",
            Self::SaveUnknown => "external_file_save_unknown",
        }
    }
}

impl std::fmt::Display for PreviewError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(self.code())
    }
}

impl std::error::Error for PreviewError {}

type StorageResult<T> = std::result::Result<T, PreviewError>;

enum Operation {
    Preview(Kind),
    Save {
        revision: String,
        content: String,
        backup_suffix: String,
    },
}

enum Reply {
    Preview {
        bytes: Vec<u8>,
        revision: Option<String>,
    },
    Saved(String),
}

struct Request {
    path: PathBuf,
    operation: Operation,
    work: AsyncHandle,
    deferred: AsyncHandle,
    result: StorageResult<Reply>,
}

pub(super) unsafe extern "C" fn read(env: Env, info: Info) -> Value {
    crate::finish(
        env,
        std::panic::catch_unwind(|| {
            let api = crate::api()?;
            let args = api.arguments(env, info, 2)?;
            let path = PathBuf::from(api.string(env, args[0], 32767)?);
            let kind = match api.string(env, args[1], 6)?.as_str() {
                "text" => Kind::Text,
                "binary" => Kind::Binary,
                _ => return Err(Fault::Argument.into()),
            };
            schedule(env, path, Operation::Preview(kind))
        }),
    )
}

pub(super) unsafe extern "C" fn save(env: Env, info: Info) -> Value {
    crate::finish(
        env,
        std::panic::catch_unwind(|| {
            let api = crate::api()?;
            let args = api.arguments(env, info, 4)?;
            let path = PathBuf::from(api.string(env, args[0], 32767)?);
            let revision = api.string(env, args[1], 512)?;
            let content = api.string_allow_empty(env, args[2], Kind::Text.limit() as usize)?;
            let backup_suffix = api.string(env, args[3], 32)?;
            anyhow::ensure!(
                backup_suffix.len() == 32
                    && backup_suffix.bytes().all(|byte| byte.is_ascii_hexdigit()),
                Fault::Argument
            );
            schedule(
                env,
                path,
                Operation::Save {
                    revision,
                    content,
                    backup_suffix,
                },
            )
        }),
    )
}

fn schedule(env: Env, path: PathBuf, operation: Operation) -> Result<Value> {
    let api = crate::api()?;
    let resource = api.output_string(env, "kcoder:windowsFilePreviewIO")?;
    let mut promise = null_mut();
    let mut deferred = null_mut();
    // SAFETY: both outputs belong to the live Node callback environment.
    api.check(unsafe { (api.create_promise)(env, &mut deferred, &mut promise) })?;
    let request = Box::new(Request {
        path,
        operation,
        work: null_mut(),
        deferred,
        result: Err(PreviewError::Unavailable),
    });
    let data = Box::into_raw(request);
    let mut work = null_mut();
    // SAFETY: Node does not call either callback until work is queued. The Box
    // address is stable and is passed to both callbacks by Node.
    let status = unsafe {
        (api.create_async_work)(
            env,
            null_mut(),
            resource,
            Some(execute),
            Some(complete),
            data.cast(),
            &mut work,
        )
    };
    if status != 0 {
        // SAFETY: work creation failed and Node never acquired the Box.
        drop(unsafe { Box::from_raw(data) });
        api.check(status)?;
    }
    // SAFETY: the original thread still owns this request until it is queued.
    unsafe { (*data).work = work };
    // SAFETY: work belongs to env. After a successful queue, only complete may
    // drop the allocation. On failure Node will not call either callback.
    let status = unsafe { (api.queue_async_work)(env, work) };
    if status != 0 {
        // SAFETY: queue failed, so nothing else owns the work or allocation.
        unsafe { (api.delete_async_work)(env, work) };
        drop(unsafe { Box::from_raw(data) });
        api.check(status)?;
    }
    Ok(promise)
}

unsafe extern "C" fn execute(_: Env, data: *mut c_void) {
    // SAFETY: the async work queue gives this Rust worker exclusive access to
    // its Box until the completion callback. This thread makes no Node calls.
    let request = unsafe { &mut *data.cast::<Request>() };
    request.result = std::panic::catch_unwind(|| match &request.operation {
        Operation::Preview(kind) => {
            let snapshot = read_snapshot(&request.path, kind)?;
            let revision = snapshot.access.as_ref().map(|_| snapshot.revision());
            Ok(Reply::Preview {
                bytes: snapshot.bytes,
                revision,
            })
        }
        Operation::Save {
            revision,
            content,
            backup_suffix,
        } => save_snapshot(&request.path, revision, content, backup_suffix).map(Reply::Saved),
    })
    .unwrap_or(Err(PreviewError::SaveUnknown));
}

unsafe extern "C" fn complete(env: Env, status: i32, data: *mut c_void) {
    // SAFETY: Node calls complete once per queued item, even when cancelled.
    let request = unsafe { Box::from_raw(data.cast::<Request>()) };
    if env.is_null() {
        return;
    }
    let _ = std::panic::catch_unwind(|| {
        let Ok(api) = crate::api() else { return };
        // SAFETY: this callback owns work and the original environment/deferred.
        unsafe { (api.delete_async_work)(env, request.work) };
        let result = if status == 0 {
            request.result
        } else {
            Err(PreviewError::Unavailable)
        };
        let error = match result {
            Ok(reply) => {
                if let Ok(value) = response_value(env, reply) {
                    // SAFETY: completion runs on the original deferred owner.
                    unsafe { (api.resolve_deferred)(env, request.deferred, value) };
                    return;
                }
                PreviewError::SaveUnknown
            }
            Err(error) => error,
        };
        let Ok(code) = api.output_string(env, error.code()) else {
            return;
        };
        let mut value = null_mut();
        // SAFETY: both fixed strings and value are in this live environment.
        if unsafe { (api.create_error)(env, code, code, &mut value) } == 0 {
            unsafe { (api.reject_deferred)(env, request.deferred, value) };
        }
    });
}

fn response_value(env: Env, reply: Reply) -> Result<Value> {
    let api = crate::api()?;
    let (bytes, revision) = match reply {
        Reply::Preview { bytes, revision } => (bytes, revision),
        Reply::Saved(revision) => return api.output_string(env, &revision),
    };
    let mut value = null_mut();
    let mut buffer = null_mut();
    // SAFETY: all outputs belong to this callback and Node copies bytes synchronously.
    api.check(unsafe { (api.create_object)(env, &mut value) })?;
    api.check(unsafe {
        (api.create_buffer_copy)(
            env,
            bytes.len(),
            bytes.as_ptr().cast(),
            null_mut(),
            &mut buffer,
        )
    })?;
    let mut token = null_mut();
    if let Some(revision) = revision {
        token = api.output_string(env, &revision)?;
    } else {
        // SAFETY: the output belongs to this live environment.
        api.check(unsafe { (api.get_null)(env, &mut token) })?;
    }
    // SAFETY: all values belong to this callback's environment.
    api.check(unsafe { (api.set_named_property)(env, value, c"bytes".as_ptr(), buffer) })?;
    api.check(unsafe { (api.set_named_property)(env, value, c"revision".as_ptr(), token) })?;
    Ok(value)
}

struct Snapshot {
    parent: PrivateDirectory,
    identity: String,
    facts: NativeEntryFacts,
    bytes: Vec<u8>,
    access: Option<PreviewAccess>,
}

impl Snapshot {
    fn revision(&self) -> String {
        revision(&self.identity, &self.facts, &self.bytes)
    }
}

fn revision(identity: &str, facts: &NativeEntryFacts, bytes: &[u8]) -> String {
    format!(
        "{identity}|{}:{}:{}:{:?}:{:?}|{:x}",
        facts.device,
        facts.file_id,
        facts.len,
        facts.modified,
        facts.changed,
        Sha256::digest(bytes)
    )
}

fn read_snapshot(path: &Path, kind: &Kind) -> StorageResult<Snapshot> {
    let letter = drive(path)?;
    let drive = [u16::from(letter), u16::from(b':'), u16::from(b'\\'), 0];
    // SAFETY: drive is a NUL-terminated DOS drive root. This check occurs
    // before we touch the requested path or read its parent.
    if unsafe { GetDriveTypeW(drive.as_ptr()) } != 3 {
        return Err(PreviewError::NotLocal);
    }
    let parent_path = path.parent().ok_or(PreviewError::InvalidPath)?;
    let leaf = path.file_name().ok_or(PreviewError::InvalidPath)?;
    let parent =
        PrivateDirectory::open_existing(parent_path).map_err(|_| PreviewError::Unavailable)?;
    let identity = parent
        .directory_identity()
        .map_err(|_| PreviewError::Unavailable)?;
    let volume = parent
        .native_facts()
        .map_err(|_| PreviewError::Unavailable)?
        .device;
    let (mut file, facts) = parent
        .open_single_link_regular_file_with_facts(leaf)
        .map_err(|_| PreviewError::Unavailable)?;
    if facts.device != volume {
        return Err(PreviewError::NotLocal);
    }
    if facts.len > kind.limit() {
        return Err(PreviewError::TooLarge);
    }
    let mut bytes = vec![0; facts.len as usize];
    file.read_exact(&mut bytes)
        .map_err(|_| PreviewError::Changed)?;
    let current = PrivateDirectory::reopen_with_identity(parent_path, &identity)
        .map_err(|_| PreviewError::Changed)?;
    let (_, now) = current
        .open_single_link_regular_file_with_facts(leaf)
        .map_err(|_| PreviewError::Changed)?;
    let held = NativeEntryFacts::of_file(&file).map_err(|_| PreviewError::Changed)?;
    if facts != now || facts != held {
        return Err(PreviewError::Changed);
    }
    if matches!(kind, Kind::Text) && std::str::from_utf8(&bytes).is_err() {
        return Err(PreviewError::InvalidUtf8);
    }
    let access = if matches!(kind, Kind::Text) && !bytes.contains(&0) {
        parent
            .open_read_write_file(leaf, false)
            .ok()
            .and_then(|writable| {
                if NativeEntryFacts::of_file(&writable).ok().as_ref() == Some(&facts) {
                    PreviewAccess::read(&writable)
                } else {
                    None
                }
            })
    } else {
        None
    };
    Ok(Snapshot {
        parent,
        identity,
        facts,
        bytes,
        access,
    })
}

fn save_snapshot(
    path: &Path,
    expected: &str,
    content: &str,
    backup_suffix: &str,
) -> StorageResult<String> {
    let leaf = path.file_name().ok_or(PreviewError::InvalidPath)?;
    let parent_path = path.parent().ok_or(PreviewError::InvalidPath)?;
    let snapshot = read_snapshot(path, &Kind::Text)?;
    if snapshot.revision() != expected {
        return Err(PreviewError::Changed);
    }
    let access = snapshot.access.as_ref().ok_or(PreviewError::ReadOnly)?;
    let utf8_bom = b"\xef\xbb\xbf";
    let mut bytes = Vec::new();
    if snapshot.bytes.starts_with(utf8_bom) && !content.as_bytes().starts_with(utf8_bom) {
        bytes.extend_from_slice(utf8_bom);
    }
    bytes.extend_from_slice(content.as_bytes());
    if bytes.len() as u64 > Kind::Text.limit() {
        return Err(PreviewError::TooLarge);
    }
    let mut verify_count = 0;
    let backup = format!(".kcoder-previous-{backup_suffix}");
    let saved = snapshot
        .parent
        .publish_retaining_previous_with_stage_check(
            leaf,
            &mut bytes.as_slice(),
            backup.as_ref(),
            |original, stage| {
                verify_original(original, &snapshot, true)?;
                if PreviewAccess::read(original).as_ref() != Some(access) {
                    return Err(PreviewError::Changed.into());
                }
                if PreviewAccess::read(stage).as_ref() != Some(access) {
                    return Err(PreviewError::ReadOnly.into());
                }
                Ok(())
            },
            |original| {
                PrivateDirectory::reopen_with_identity(parent_path, &snapshot.identity)
                    .map_err(|_| PreviewError::Changed)?;
                verify_original(original, &snapshot, verify_count == 0)?;
                if PreviewAccess::read(original).as_ref() != Some(access) {
                    return Err(PreviewError::Changed.into());
                }
                verify_count += 1;
                Ok(())
            },
        )
        .map_err(|error| {
            error
                .downcast_ref::<PreviewError>()
                .copied()
                .unwrap_or(PreviewError::SaveUnknown)
        })?;
    let published = NativeEntryFacts::of_file(&saved).map_err(|_| PreviewError::SaveUnknown)?;
    // Windows may finalize the write timestamp when the last writer closes.
    drop(saved);
    let current = PrivateDirectory::reopen_with_identity(parent_path, &snapshot.identity)
        .map_err(|_| PreviewError::SaveUnknown)?;
    let (mut current_file, named) = current
        .open_single_link_regular_file_with_facts(leaf)
        .map_err(|_| PreviewError::SaveUnknown)?;
    if published.device != named.device
        || published.file_id != named.file_id
        || named.len != bytes.len() as u64
    {
        return Err(PreviewError::SaveUnknown);
    }
    let mut confirmed = vec![0; bytes.len()];
    current_file
        .read_exact(&mut confirmed)
        .map_err(|_| PreviewError::SaveUnknown)?;
    if confirmed != bytes
        || PreviewAccess::read(&current_file).as_ref() != Some(access)
        || NativeEntryFacts::of_file(&current_file).map_err(|_| PreviewError::SaveUnknown)? != named
    {
        return Err(PreviewError::SaveUnknown);
    }
    Ok(revision(&snapshot.identity, &named, &bytes))
}

fn verify_original(file: &File, snapshot: &Snapshot, original_name: bool) -> StorageResult<()> {
    let before = NativeEntryFacts::of_file(file).map_err(|_| PreviewError::Changed)?;
    if before.device != snapshot.facts.device
        || before.file_id != snapshot.facts.file_id
        || before.len != snapshot.facts.len
        || before.link_count != 1
        || before.is_link
        || !before.is_file
        || before.modified != snapshot.facts.modified
        || (original_name && before != snapshot.facts)
    {
        return Err(PreviewError::Changed);
    }
    let mut bytes = vec![0; snapshot.bytes.len()];
    let mut file = file.try_clone().map_err(|_| PreviewError::Changed)?;
    file.read_exact(&mut bytes)
        .map_err(|_| PreviewError::Changed)?;
    if bytes != snapshot.bytes
        || NativeEntryFacts::of_file(&file).map_err(|_| PreviewError::Changed)? != before
    {
        return Err(PreviewError::Changed);
    }
    Ok(())
}

fn drive(path: &Path) -> std::result::Result<u8, PreviewError> {
    let Some(Component::Prefix(prefix)) = path.components().next() else {
        return Err(PreviewError::InvalidPath);
    };
    let Prefix::Disk(letter) = prefix.kind() else {
        return Err(PreviewError::InvalidPath);
    };
    let raw = path.to_str().ok_or(PreviewError::InvalidPath)?;
    if !path.is_absolute()
        || raw.chars().any(char::is_control)
        || raw[2..].split(['/', '\\']).skip(1).any(|part| {
            part.is_empty()
                || part.ends_with([' ', '.'])
                || part.contains([':', '"', '<', '>', '|', '?', '*'])
        })
        || path.file_name().is_none()
    {
        return Err(PreviewError::InvalidPath);
    }
    Ok(letter)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn rejects_unsafe_paths_and_reads_only_bounded_single_link_files() {
        for path in [
            r"C:\notes\..\other.md",
            r"C:\notes\file.md:stream",
            r"\\server\share\sample.md",
            r"C:relative.md",
        ] {
            assert_eq!(drive(Path::new(path)), Err(PreviewError::InvalidPath));
        }
        let root = tempfile::tempdir().unwrap();
        let file = root.path().join("中文 说明.md");
        fs::write(&file, "预览内容").unwrap();
        assert_eq!(
            read_snapshot(&file, &Kind::Text).unwrap().bytes,
            "预览内容".as_bytes()
        );
        let alias = root.path().join("alias.md");
        fs::hard_link(&file, &alias).unwrap();
        assert_eq!(
            read_snapshot(&file, &Kind::Text).err(),
            Some(PreviewError::Unavailable)
        );
        fs::remove_file(alias).unwrap();
        fs::write(&file, [0xff]).unwrap();
        assert_eq!(
            read_snapshot(&file, &Kind::Text).err(),
            Some(PreviewError::InvalidUtf8)
        );
        fs::OpenOptions::new()
            .write(true)
            .open(&file)
            .unwrap()
            .set_len(Kind::Text.limit() + 1)
            .unwrap();
        assert_eq!(
            read_snapshot(&file, &Kind::Text).err(),
            Some(PreviewError::TooLarge)
        );
        assert_eq!(
            read_snapshot(&file, &Kind::Binary).unwrap().bytes.len(),
            Kind::Text.limit() as usize + 1
        );
    }

    #[test]
    fn saves_edited_text_with_its_bom_and_rejects_stale_revisions() {
        let root = tempfile::tempdir().unwrap();
        let file = root.path().join("待编辑 文件.md");
        fs::write(&file, b"\xef\xbb\xbfhello\r\n").unwrap();
        let original = read_snapshot(&file, &Kind::Text).unwrap();
        assert!(original.access.is_some());
        let operation = "f01234cdef56789a803496bedd27861a";
        let next =
            save_snapshot(&file, &original.revision(), "hello again\r\n", operation).unwrap();
        assert_eq!(fs::read(&file).unwrap(), b"\xef\xbb\xbfhello again\r\n");
        assert_eq!(
            fs::read(root.path().join(format!(".kcoder-previous-{operation}"))).unwrap(),
            original.bytes
        );
        assert_eq!(read_snapshot(&file, &Kind::Text).unwrap().revision(), next);
        fs::write(&file, "another editor").unwrap();
        assert_eq!(
            save_snapshot(
                &file,
                &next,
                "overwrite",
                "c01234cdef56789a803496bedd27861a"
            ),
            Err(PreviewError::Changed)
        );
        assert_eq!(fs::read_to_string(&file).unwrap(), "another editor");
    }
}
