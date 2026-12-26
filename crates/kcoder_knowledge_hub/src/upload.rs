//! Local sources of a document upload: an opened file (a connection-owned staged attachment
//! or a workspace file), hashing, and the streamed multipart body.
//!
//! The file is read twice with bounded buffers: once for its SHA-256 (the journal's source
//! identity and the server's duplicate key) and once while streaming the request. Neither
//! pass holds the whole file in memory.
use crate::error::{SourceResult, invalid_request, source_error};
use crate::transport::StreamBody;
use kcoder_config::PrivateDirectory;
use kcoder_types::knowledge_hub::{KnowledgeHubErrorCode as Code, KnowledgeHubOperationPhase};
use sha2::{Digest, Sha256};
use std::ffi::OsStr;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

const READ_CHUNK: usize = 64 * 1024;
/// Progress is reported at most this often (in bytes) while streaming.
const PROGRESS_STEP: u64 = 256 * 1024;
const MAX_FILE_NAME_CHARS: usize = 255;
const MAX_RELATIVE_PATH_CHARS: usize = 1024;
/// Assumed slowest useful upload rate when sizing the request deadline.
const MIN_UPLOAD_BYTES_PER_SEC: u64 = 128 * 1024;

/// Upload progress callback: phase, bytes done, bytes total.
pub type ProgressSink = Arc<dyn Fn(KnowledgeHubOperationPhase, u64, u64) + Send + Sync>;

/// Deadline for a streamed upload of `length` bytes.
pub(crate) fn upload_timeout(length: u64) -> Duration {
    Duration::from_secs(60 + length / MIN_UPLOAD_BYTES_PER_SEC)
}

/// A file opened for upload. The handle was opened by the caller under its own authority
/// (a staged attachment owned by the client connection, or a contained workspace path).
pub struct UploadFile {
    file: Arc<File>,
    pub file_name: String,
    pub size: u64,
}

impl std::fmt::Debug for UploadFile {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("UploadFile")
            .field("size", &self.size)
            .finish_non_exhaustive()
    }
}

pub(crate) fn valid_file_name(name: &str) -> bool {
    let trimmed = name.trim();
    !trimmed.is_empty()
        && trimmed.chars().count() <= MAX_FILE_NAME_CHARS
        && !matches!(trimmed, "." | "..")
        && !name
            .chars()
            .any(|ch| ch.is_control() || matches!(ch, '/' | '\\'))
}

pub(crate) fn valid_relative_path(path: &str) -> bool {
    !path.is_empty()
        && path.chars().count() <= MAX_RELATIVE_PATH_CHARS
        && !path.starts_with('/')
        && !path.chars().any(|ch| ch.is_control() || ch == '\\')
        && path
            .split('/')
            .all(|part| !part.is_empty() && part != "." && part != "..")
}

impl UploadFile {
    /// Wrap an already opened regular file.
    pub fn from_file(file: File, file_name: &str) -> SourceResult<Self> {
        if !valid_file_name(file_name) {
            return Err(invalid_request("invalid file name").with_reason("invalidFileName"));
        }
        let metadata = file.metadata().map_err(|_| unreadable())?;
        if !metadata.is_file() {
            return Err(
                invalid_request("only regular files can be uploaded").with_reason("notRegularFile")
            );
        }
        Ok(Self {
            file: Arc::new(file),
            file_name: file_name.trim().to_owned(),
            size: metadata.len(),
        })
    }

    /// SHA-256 of the whole file as lowercase hex. Fails when the size changed since open.
    pub(crate) async fn sha256(&self, progress: Option<ProgressSink>) -> SourceResult<String> {
        let file = self.file.clone();
        let size = self.size;
        crate::session::blocking(move || {
            let mut reader = file.try_clone().map_err(|_| unreadable())?;
            reader.seek(SeekFrom::Start(0)).map_err(|_| unreadable())?;
            let mut digest = Sha256::new();
            let mut buffer = vec![0; READ_CHUNK];
            let mut total = 0u64;
            let mut reported = 0u64;
            loop {
                let read = reader.read(&mut buffer).map_err(|_| unreadable())?;
                if read == 0 {
                    break;
                }
                total += read as u64;
                if total > size {
                    return Err(changed());
                }
                digest.update(&buffer[..read]);
                if let Some(progress) = &progress
                    && total - reported >= PROGRESS_STEP
                {
                    reported = total;
                    progress(KnowledgeHubOperationPhase::Hashing, total, size);
                }
            }
            if total != size {
                return Err(changed());
            }
            Ok(hex(&digest.finalize()))
        })
        .await
    }

    /// A fresh multipart body for one attempt. Retrying after a rejected attempt builds a
    /// new body that reads the file again from the start.
    pub(crate) fn multipart(
        &self,
        title: Option<&str>,
        classification: Option<u8>,
        progress: Option<ProgressSink>,
    ) -> SourceResult<StreamBody> {
        let boundary = format!("kcoder-{}", uuid::Uuid::new_v4().simple());
        let mut head = Vec::new();
        if let Some(title) = title {
            head.extend_from_slice(
                format!(
                    "--{boundary}\r\nContent-Disposition: form-data; name=\"title\"\r\n\r\n{title}\r\n"
                )
                .as_bytes(),
            );
        }
        if let Some(classification) = classification {
            head.extend_from_slice(
                format!(
                    "--{boundary}\r\nContent-Disposition: form-data; name=\"classification\"\r\n\r\n{classification}\r\n"
                )
                .as_bytes(),
            );
        }
        head.extend_from_slice(
            format!(
                "--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{}\"\r\nContent-Type: {}\r\n\r\n",
                quoted(&self.file_name),
                media_type(&self.file_name)
            )
            .as_bytes(),
        );
        let tail = format!("\r\n--{boundary}--\r\n").into_bytes();
        let length = head.len() as u64 + self.size + tail.len() as u64;
        let mut reader = (*self.file).try_clone().map_err(|_| unreadable())?;
        reader.seek(SeekFrom::Start(0)).map_err(|_| unreadable())?;
        let reader = tokio::fs::File::from_std(reader);
        let size = self.size;
        enum Part {
            Head(Vec<u8>, tokio::fs::File, Vec<u8>),
            Body(tokio::fs::File, u64, u64, Vec<u8>),
            Tail(Vec<u8>),
            Done,
        }
        let stream = futures::stream::unfold(Part::Head(head, reader, tail), move |part| {
            let progress = progress.clone();
            async move {
                use tokio::io::AsyncReadExt;
                match part {
                    Part::Head(head, reader, tail) => {
                        if let Some(progress) = &progress {
                            progress(KnowledgeHubOperationPhase::Uploading, 0, size);
                        }
                        Some((Ok(head), Part::Body(reader, 0, 0, tail)))
                    }
                    Part::Body(mut reader, sent, reported, tail) => {
                        if sent == size {
                            if let Some(progress) = &progress {
                                progress(KnowledgeHubOperationPhase::Waiting, size, size);
                            }
                            return Some((Ok(tail), Part::Done));
                        }
                        let want = (size - sent).min(READ_CHUNK as u64) as usize;
                        let mut buffer = vec![0; want];
                        match reader.read(&mut buffer).await {
                            Ok(0) => Some((
                                Err(std::io::Error::new(
                                    std::io::ErrorKind::UnexpectedEof,
                                    "the file became shorter while uploading",
                                )),
                                Part::Tail(Vec::new()),
                            )),
                            Ok(read) => {
                                buffer.truncate(read);
                                let sent = sent + read as u64;
                                let mut reported = reported;
                                if let Some(progress) = &progress
                                    && (sent - reported >= PROGRESS_STEP || sent == size)
                                {
                                    reported = sent;
                                    progress(KnowledgeHubOperationPhase::Uploading, sent, size);
                                }
                                Some((Ok(buffer), Part::Body(reader, sent, reported, tail)))
                            }
                            Err(error) => Some((Err(error), Part::Tail(Vec::new()))),
                        }
                    }
                    Part::Tail(tail) if !tail.is_empty() => Some((Ok(tail), Part::Done)),
                    Part::Tail(_) | Part::Done => None,
                }
            }
        });
        Ok(StreamBody {
            content_type: format!("multipart/form-data; boundary={boundary}"),
            length,
            body: reqwest::Body::wrap_stream(stream),
        })
    }
}

/// Open `requested` (absolute, or relative to `root`) for reading. The path must stay inside
/// the workspace: `..`, symbolic links and hard-link aliases are refused, and every component
/// is opened from the workspace handle without following links.
pub fn open_workspace_file(root: &Path, requested: &str) -> SourceResult<UploadFile> {
    let escape = || {
        source_error(
            Code::InvalidRequest,
            "the file must be inside the current workspace",
        )
        .with_reason("pathOutsideWorkspace")
    };
    if requested.is_empty() || requested.len() > 4096 || requested.contains('\0') {
        return Err(escape());
    }
    let requested = Path::new(requested);
    let root_canonical = std::fs::canonicalize(root).map_err(|_| escape())?;
    let relative: PathBuf = if requested.is_absolute() {
        if let Ok(relative) = requested.strip_prefix(&root_canonical) {
            relative.to_path_buf()
        } else {
            requested
                .strip_prefix(root)
                .map_err(|_| escape())?
                .to_path_buf()
        }
    } else {
        requested.to_path_buf()
    };
    let mut names = Vec::new();
    for component in relative.components() {
        match component {
            Component::Normal(name) => names.push(name.to_owned()),
            Component::CurDir => {}
            _ => return Err(escape()),
        }
    }
    let Some(leaf) = names.pop() else {
        return Err(escape());
    };
    let mut directory = PrivateDirectory::open_existing(&root_canonical).map_err(|_| escape())?;
    for name in &names {
        directory = directory.open_child(name, false).map_err(|_| escape())?;
    }
    let file = directory
        .open_single_link_regular_file(&leaf)
        .map_err(|_| escape())?;
    let file_name = leaf.to_str().ok_or_else(escape)?;
    UploadFile::from_file(file, file_name)
}

fn unreadable() -> crate::SourceError {
    source_error(Code::InvalidRequest, "the file could not be read").with_reason("fileUnreadable")
}

fn changed() -> crate::SourceError {
    source_error(Code::Conflict, "the file changed while it was being read")
        .with_reason("fileChanged")
}

pub(crate) fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

pub(crate) fn sha256_hex(bytes: &[u8]) -> String {
    hex(&Sha256::digest(bytes))
}

fn quoted(name: &str) -> String {
    name.chars()
        .filter(|ch| !ch.is_control())
        .map(|ch| match ch {
            '"' => "%22".to_owned(),
            other => other.to_string(),
        })
        .collect()
}

/// Media type by extension; the server decides acceptance by the file name and content.
fn media_type(name: &str) -> &'static str {
    let extension = Path::new(name)
        .extension()
        .and_then(OsStr::to_str)
        .map(str::to_ascii_lowercase)
        .unwrap_or_default();
    match extension.as_str() {
        "md" | "markdown" => "text/markdown",
        "txt" => "text/plain",
        "csv" => "text/csv",
        "json" => "application/json",
        "html" | "htm" => "text/html",
        "pdf" => "application/pdf",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "docx" => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "xlsx" => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "pptx" => "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        _ => "application/octet-stream",
    }
}

/// At most this many accepted file types are kept from a server answer.
const MAX_FILE_TYPES: usize = 128;
/// Longest accepted file type (extension without the dot).
const MAX_FILE_TYPE_CHARS: usize = 16;

/// The file type a server compares against its accepted list: the lowercase text after the
/// last dot of the base name, empty when there is none (Go `filepath.Ext` semantics).
pub(crate) fn file_type(name: &str) -> String {
    let base = name.rsplit(['/', '\\']).next().unwrap_or(name);
    base.rfind('.')
        .map(|dot| base[dot + 1..].to_lowercase())
        .unwrap_or_default()
}

/// Validate a server-published list of accepted file types: a non-empty array of short
/// lowercase extensions without dots. Anything else yields `None` (unknown), so a malformed
/// answer never makes the client refuse files the server would accept.
pub(crate) fn parse_file_types(value: &serde_json::Value) -> Option<Vec<String>> {
    let items = value.as_array()?;
    if items.is_empty() || items.len() > MAX_FILE_TYPES {
        return None;
    }
    let mut types = items
        .iter()
        .map(|item| {
            item.as_str()
                .filter(|text| {
                    (1..=MAX_FILE_TYPE_CHARS).contains(&text.len())
                        && text
                            .bytes()
                            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit())
                })
                .map(str::to_owned)
        })
        .collect::<Option<Vec<_>>>()?;
    types.sort();
    types.dedup();
    Some(types)
}

/// Whether a known accepted-type list rejects this file name. Unknown lists accept all.
pub(crate) fn file_type_rejected(supported: Option<&[String]>, name: &str) -> bool {
    supported.is_some_and(|types| {
        let kind = file_type(name);
        kind.is_empty() || types.binary_search(&kind).is_err()
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn file_types_follow_the_server_extension_rule() {
        assert_eq!(file_type("Report.PDF"), "pdf");
        assert_eq!(file_type("archive.tar.gz"), "gz");
        assert_eq!(file_type("dir/notes.md"), "md");
        assert_eq!(file_type("README"), "");
        assert_eq!(file_type("trailing."), "");
    }

    #[test]
    fn published_file_types_are_validated() {
        assert_eq!(
            parse_file_types(&json!(["pdf", "md", "md", "7z"])),
            Some(vec!["7z".to_owned(), "md".to_owned(), "pdf".to_owned()])
        );
        for garbage in [
            json!(null),
            json!("pdf"),
            json!([]),
            json!(["pdf", 1]),
            json!(["PDF"]),
            json!([".pdf"]),
            json!(["a".repeat(MAX_FILE_TYPE_CHARS + 1)]),
            json!(vec!["md"; MAX_FILE_TYPES + 1]),
        ] {
            assert_eq!(parse_file_types(&garbage), None, "{garbage}");
        }
    }

    #[test]
    fn known_lists_reject_other_types_and_unknown_lists_accept_all() {
        let types = vec!["md".to_owned(), "pdf".to_owned()];
        assert!(!file_type_rejected(Some(&types), "Guide.PDF"));
        assert!(file_type_rejected(Some(&types), "bundle.zip"));
        assert!(file_type_rejected(Some(&types), "Makefile"));
        assert!(!file_type_rejected(None, "bundle.zip"));
    }

    #[test]
    fn names_and_relative_paths_are_bounded() {
        assert!(valid_file_name("说明.md"));
        assert!(!valid_file_name("a/b.md"));
        assert!(!valid_file_name(".."));
        assert!(valid_relative_path("docs/a.md"));
        assert!(!valid_relative_path("../a.md"));
        assert!(!valid_relative_path("/etc/passwd"));
        assert!(!valid_relative_path("a//b"));
    }

    #[test]
    fn quoting_never_breaks_the_header() {
        assert_eq!(quoted("a\"b\r\n.md"), "a%22b.md");
        assert_eq!(media_type("Guide.MD"), "text/markdown");
    }
}
