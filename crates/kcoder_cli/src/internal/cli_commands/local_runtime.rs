//! Hidden `kcoder local-runtime install` helper for Studio's local model runtimes.
//!
//! Electron downloads pinned llama.cpp archives and verifies them while
//! streaming. This helper verifies each archive again, extracts all of them into
//! one staging directory owned by this run with bounded, link-safe rules, writes
//! the `.kcoder-runtime.json` manifest and publishes the result with a same-parent
//! no-replace rename. It loads no settings, credentials, storage context or
//! Engine, and never deletes its input archives.

use serde::Serialize;
use sha2::{Digest, Sha256};
use std::{
    ffi::{OsStr, OsString},
    fmt,
    fs::File,
    io::{Read, Seek, SeekFrom, Write},
    path::{Component, Path, PathBuf},
};

#[path = "local_runtime/archive_path.rs"]
mod archive_path;
#[path = "local_runtime/extract.rs"]
mod extract;

/// First argument after the executable name.
pub const ENTRY: &str = "local-runtime";
/// Manifest written at the published runtime root; it never lists itself.
pub const MANIFEST_NAME: &str = ".kcoder-runtime.json";
const MAX_ARCHIVES: usize = 4;
const MAX_TARGET_NAME_BYTES: usize = 128;
const MESSAGE_LIMIT: usize = 512;
const HASH_BUFFER_BYTES: usize = 128 * 1024;
/// Exit status for every reported failure.
pub const EXIT_FAILURE: i32 = 2;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ErrorCode {
    InvalidArguments,
    ChecksumMismatch,
    ArchiveUnsafe,
    ArchiveLimit,
    ArchiveInvalid,
    BinaryMissing,
    TargetExists,
    Io,
}

impl ErrorCode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::InvalidArguments => "LOCAL_RUNTIME_INVALID_ARGUMENTS",
            Self::ChecksumMismatch => "LOCAL_RUNTIME_CHECKSUM_MISMATCH",
            Self::ArchiveUnsafe => "LOCAL_RUNTIME_ARCHIVE_UNSAFE",
            Self::ArchiveLimit => "LOCAL_RUNTIME_ARCHIVE_LIMIT",
            Self::ArchiveInvalid => "LOCAL_RUNTIME_ARCHIVE_INVALID",
            Self::BinaryMissing => "LOCAL_RUNTIME_BINARY_MISSING",
            Self::TargetExists => "LOCAL_RUNTIME_TARGET_EXISTS",
            Self::Io => "LOCAL_RUNTIME_IO",
        }
    }
}

/// A bounded failure without host paths; archive entry names may be included.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct InstallError {
    pub code: ErrorCode,
    pub message: String,
}

impl InstallError {
    pub(crate) fn new(code: ErrorCode, message: impl Into<String>) -> Self {
        let mut message = message.into();
        if message.len() > MESSAGE_LIMIT {
            let mut end = MESSAGE_LIMIT;
            while !message.is_char_boundary(end) {
                end -= 1;
            }
            message.truncate(end);
        }
        Self { code, message }
    }

    pub(crate) fn io(operation: &str, error: &std::io::Error) -> Self {
        let kind = io_kind(error);
        Self::new(ErrorCode::Io, format!("{operation} failed: {kind}"))
    }

    /// Report only the operating-system error kind from a handle helper error.
    pub(crate) fn io_any(operation: &str, error: &anyhow::Error) -> Self {
        match io_cause(error) {
            Some(cause) => Self::io(operation, cause),
            None => Self::new(ErrorCode::Io, format!("{operation} failed")),
        }
    }

    /// Prefix archive diagnostics with the one-based archive and entry name.
    pub(crate) fn at(self, archive: usize, entry: &str) -> Self {
        let (number, message) = (archive + 1, self.message);
        let message = format!("archive {number} entry \"{entry}\": {message}");
        Self::new(self.code, message)
    }
}

impl fmt::Display for InstallError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(formatter, "{}: {}", self.code.as_str(), self.message)
    }
}

impl std::error::Error for InstallError {}

fn io_kind(error: &std::io::Error) -> String {
    match error.raw_os_error() {
        Some(code) => format!("{:?} (os error {code})", error.kind()),
        None => format!("{:?}", error.kind()),
    }
}

pub(crate) fn io_cause(error: &anyhow::Error) -> Option<&std::io::Error> {
    error
        .chain()
        .find_map(|cause| cause.downcast_ref::<std::io::Error>())
}

pub(crate) fn has_io_kind(error: &anyhow::Error, kind: std::io::ErrorKind) -> bool {
    error.chain().any(|cause| {
        cause
            .downcast_ref::<std::io::Error>()
            .is_some_and(|error| error.kind() == kind)
    })
}

/// Extraction bounds. Byte limits count bytes actually written, not headers.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct InstallLimits {
    pub max_entries_per_archive: usize,
    pub max_file_bytes: u64,
    pub max_total_bytes: u64,
    pub max_path_bytes: usize,
    pub max_depth: usize,
    pub max_link_bytes: usize,
}

impl Default for InstallLimits {
    fn default() -> Self {
        Self {
            max_entries_per_archive: 2000,
            max_file_bytes: 2 * 1024 * 1024 * 1024,
            max_total_bytes: 4 * 1024 * 1024 * 1024,
            max_path_bytes: 1024,
            max_depth: 32,
            max_link_bytes: 1024,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ArchiveFormat {
    Zip,
    TarGz,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ArchiveInput {
    pub path: PathBuf,
    /// Lowercase hexadecimal SHA-256 of the complete archive file.
    pub sha256: String,
    pub format: ArchiveFormat,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct InstallRequest {
    /// Absolute, valid UTF-8 and not yet existing; its parent must exist.
    pub target: PathBuf,
    /// Extracted in order into the same staging directory.
    pub archives: Vec<ArchiveInput>,
    /// Relative `/`-separated path that must be a regular file after extraction.
    pub binary: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct InstallOutcome {
    pub target: PathBuf,
    /// SHA-256 of the exact `.kcoder-runtime.json` bytes.
    pub manifest_sha256: String,
    /// Number of regular files in the manifest.
    pub files: usize,
    /// Total bytes of those regular files.
    pub bytes: u64,
}

fn invalid(message: &str) -> InstallError {
    InstallError::new(ErrorCode::InvalidArguments, message)
}

fn utf8(value: &OsStr, message: &str) -> Result<String, InstallError> {
    value
        .to_str()
        .map(str::to_owned)
        .ok_or_else(|| invalid(message))
}

fn plain_component(part: Component<'_>) -> bool {
    matches!(
        part,
        Component::Prefix(_) | Component::RootDir | Component::Normal(_)
    )
}

/// An absolute path without `.`/`..` components; lexical only, never resolved.
fn absolute_path(value: &OsStr, message: &str) -> Result<PathBuf, InstallError> {
    let path = PathBuf::from(value);
    if !path.is_absolute() || !path.components().all(plain_component) {
        return Err(invalid(message));
    }
    Ok(path)
}

fn parse_sha256(value: &OsStr) -> Result<String, InstallError> {
    let text = utf8(value, "--sha256 must be 64 hexadecimal characters")?;
    if text.len() != 64 || !text.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err(invalid("--sha256 must be 64 hexadecimal characters"));
    }
    Ok(text.to_ascii_lowercase())
}

fn parse_format(value: &OsStr) -> Result<ArchiveFormat, InstallError> {
    match value.to_str() {
        Some("zip") => Ok(ArchiveFormat::Zip),
        Some("tar.gz") => Ok(ArchiveFormat::TarGz),
        _ => Err(invalid("--format must be zip or tar.gz")),
    }
}

fn parse_binary(value: &OsStr) -> Result<String, InstallError> {
    let message = "--binary must be a portable relative file path";
    let text = utf8(value, message)?;
    let limits = InstallLimits::default();
    match archive_path::parse_entry_path(text.as_bytes(), &limits) {
        Ok(Some(parsed)) if !parsed.directory_hint => Ok(parsed.components.join("/")),
        _ => Err(invalid(message)),
    }
}

#[derive(Default)]
struct PartialArchive {
    path: PathBuf,
    sha256: Option<String>,
    format: Option<ArchiveFormat>,
}

/// Parse `install --target <abs> (--archive <abs> --sha256 <hex> --format <fmt>)+`
/// with an optional `--binary <rel>`. Each `--archive` opens a triplet that its
/// `--sha256` and `--format` complete before the next `--archive`.
pub fn parse_install_args(args: &[OsString]) -> Result<InstallRequest, InstallError> {
    let mut args = args.iter();
    if args.next().map(OsString::as_os_str) != Some(OsStr::new("install")) {
        return Err(invalid("expected: local-runtime install"));
    }
    let mut target = None;
    let mut binary = None;
    let mut archives: Vec<PartialArchive> = Vec::new();
    while let Some(flag) = args.next() {
        let flag = flag.to_str().ok_or_else(|| invalid("unknown argument"))?;
        let value = args
            .next()
            .ok_or_else(|| invalid("every flag requires a value"))?;
        match flag {
            "--target" if target.is_none() => {
                utf8(value, "--target must be valid UTF-8")?;
                target = Some(absolute_path(value, "--target must be an absolute path")?);
            }
            "--archive" => {
                if archives.len() == MAX_ARCHIVES {
                    return Err(invalid("too many archives"));
                }
                archives.push(PartialArchive {
                    path: absolute_path(value, "--archive must be an absolute path")?,
                    ..Default::default()
                });
            }
            "--sha256" => {
                let current = archives
                    .last_mut()
                    .filter(|archive| archive.sha256.is_none())
                    .ok_or_else(|| invalid("--sha256 must follow its --archive"))?;
                current.sha256 = Some(parse_sha256(value)?);
            }
            "--format" => {
                let current = archives
                    .last_mut()
                    .filter(|archive| archive.format.is_none())
                    .ok_or_else(|| invalid("--format must follow its --archive"))?;
                current.format = Some(parse_format(value)?);
            }
            "--binary" if binary.is_none() => {
                binary = Some(parse_binary(value)?);
            }
            _ => return Err(invalid("unknown or repeated argument")),
        }
    }
    let target = target.ok_or_else(|| invalid("--target is required"))?;
    let name = target
        .file_name()
        .and_then(OsStr::to_str)
        .ok_or_else(|| invalid("--target must name a directory"))?;
    if name.len() > MAX_TARGET_NAME_BYTES || archive_path::validate_component(name).is_err() {
        return Err(invalid("--target directory name is not portable"));
    }
    if archives.is_empty() {
        return Err(invalid("at least one --archive is required"));
    }
    let archives = archives
        .into_iter()
        .map(|archive| match (archive.sha256, archive.format) {
            (Some(sha256), Some(format)) => Ok(ArchiveInput {
                path: archive.path,
                sha256,
                format,
            }),
            _ => Err(invalid("each --archive requires --sha256 and --format")),
        })
        .collect::<Result<Vec<_>, _>>()?;
    Ok(InstallRequest {
        target,
        archives,
        binary,
    })
}

/// Open an archive without following a final link and bind it to its lstat.
fn open_archive(index: usize, path: &Path) -> Result<File, InstallError> {
    let not_regular = || invalid(&format!("archive {} is not a regular file", index + 1));
    let metadata = match std::fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Err(invalid(&format!("archive {} does not exist", index + 1)));
        }
        Err(error) => return Err(InstallError::io("inspect archive", &error)),
    };
    if !metadata.is_file() {
        return Err(not_regular());
    }
    let mut options = std::fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        // Non-blocking prevents a FIFO swapped in after lstat from blocking open.
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
        options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let file = options
        .open(path)
        .map_err(|error| InstallError::io("open archive", &error))?;
    let opened = file
        .metadata()
        .map_err(|error| InstallError::io("inspect archive", &error))?;
    if !opened.is_file() || opened.file_type().is_symlink() {
        return Err(not_regular());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if opened.dev() != metadata.dev() || opened.ino() != metadata.ino() {
            return Err(invalid(&format!(
                "archive {} changed while opening",
                index + 1
            )));
        }
    }
    Ok(file)
}

/// Stream the held archive once and rewind it for extraction.
fn verify_checksum(index: usize, file: &mut File, expected: &str) -> Result<(), InstallError> {
    let mut hasher = Sha256::new();
    let mut buffer = vec![0u8; HASH_BUFFER_BYTES];
    loop {
        let count = match file.read(&mut buffer) {
            Ok(0) => break,
            Ok(count) => count,
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(error) => return Err(InstallError::io("read archive", &error)),
        };
        hasher.update(&buffer[..count]);
    }
    if format!("{:x}", hasher.finalize()) != expected {
        let message = format!("archive {} does not match its SHA-256", index + 1);
        return Err(InstallError::new(ErrorCode::ChecksumMismatch, message));
    }
    file.seek(SeekFrom::Start(0))
        .map_err(|error| InstallError::io("rewind archive", &error))?;
    Ok(())
}

/// Install with explicit limits. Input archives are only read, never removed.
pub fn install(
    request: &InstallRequest,
    limits: &InstallLimits,
) -> Result<InstallOutcome, InstallError> {
    install_with_hook(request, limits, || Ok(()))
}

fn install_with_hook(
    request: &InstallRequest,
    limits: &InstallLimits,
    before_publish: impl FnOnce() -> Result<(), InstallError>,
) -> Result<InstallOutcome, InstallError> {
    let name = request
        .target
        .file_name()
        .and_then(OsStr::to_str)
        .ok_or_else(|| invalid("--target must name a directory"))?;
    let parent_path = request
        .target
        .parent()
        .ok_or_else(|| invalid("--target must name a directory"))?;
    let parent = match kcoder_config::PrivateDirectory::open_existing(parent_path) {
        Ok(parent) => parent,
        Err(error) if has_io_kind(&error, std::io::ErrorKind::NotFound) => {
            return Err(invalid("the --target parent directory does not exist"));
        }
        Err(error) => return Err(InstallError::io_any("open target parent", &error)),
    };
    match std::fs::symlink_metadata(&request.target) {
        Ok(_) => {
            let message = "the target directory already exists";
            return Err(InstallError::new(ErrorCode::TargetExists, message));
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(InstallError::io("inspect target", &error)),
    }
    let mut archives = Vec::with_capacity(request.archives.len());
    for (index, archive) in request.archives.iter().enumerate() {
        let mut file = open_archive(index, &archive.path)?;
        verify_checksum(index, &mut file, &archive.sha256)?;
        archives.push((file, archive.format));
    }
    let published = extract::install_archives(
        &parent,
        name,
        &mut archives,
        request.binary.as_deref(),
        limits,
        before_publish,
    )?;
    Ok(InstallOutcome {
        target: request.target.clone(),
        manifest_sha256: published.manifest_sha256,
        files: published.files,
        bytes: published.bytes,
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SuccessLine<'a> {
    version: u32,
    status: &'static str,
    target: &'a str,
    manifest_sha256: &'a str,
    files: usize,
    bytes: u64,
}

#[derive(Serialize)]
struct FailureLine<'a> {
    version: u32,
    error: FailureBody<'a>,
}

#[derive(Serialize)]
struct FailureBody<'a> {
    code: &'static str,
    message: &'a str,
}

fn success_line(outcome: &InstallOutcome) -> String {
    let target = outcome.target.to_string_lossy();
    serde_json::to_string(&SuccessLine {
        version: 1,
        status: "installed",
        target: &target,
        manifest_sha256: &outcome.manifest_sha256,
        files: outcome.files,
        bytes: outcome.bytes,
    })
    .expect("a success line contains only strings and integers")
}

fn failure_line(error: &InstallError) -> String {
    serde_json::to_string(&FailureLine {
        version: 1,
        error: FailureBody {
            code: error.code.as_str(),
            message: &error.message,
        },
    })
    .expect("a failure line contains only strings and integers")
}

/// Run the hidden entry: one JSON line on stdout and exit 0, or one JSON line
/// on stderr and exit 2. `args` excludes the executable and `local-runtime`.
pub fn run(args: &[OsString]) -> i32 {
    let result =
        parse_install_args(args).and_then(|request| install(&request, &InstallLimits::default()));
    let error = match result {
        Ok(outcome) => {
            let line = success_line(&outcome);
            let mut stdout = std::io::stdout().lock();
            let written = writeln!(stdout, "{line}").and_then(|()| stdout.flush());
            match written {
                Ok(()) => return 0,
                Err(error) => InstallError::io("write result", &error),
            }
        }
        Err(error) => error,
    };
    let line = failure_line(&error);
    let mut stderr = std::io::stderr().lock();
    let _ = writeln!(stderr, "{line}").and_then(|()| stderr.flush());
    EXIT_FAILURE
}

#[cfg(test)]
#[path = "local_runtime/tests.rs"]
mod tests;
