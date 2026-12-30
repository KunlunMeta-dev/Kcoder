use anyhow::{Context, Result};
use kcoder_types::ContentBlock;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::path::PathBuf;
use tokio::fs;
use tracing::{debug, warn};

/// Default maximum characters for a single tool result before it is persisted
/// to disk instead of being kept in the conversation. Matches the TypeScript
/// default of ~50k characters.
const DEFAULT_MAX_RESULT_SIZE_CHARS: usize = 50_000;

/// Default maximum aggregate characters for all tool results inside a single
/// user message. Matches the TypeScript aggregate cap of ~200k characters.
const DEFAULT_MAX_RESULTS_PER_MESSAGE_CHARS: usize = 200_000;

/// Preview size in bytes/characters for the reference message.
const PREVIEW_SIZE: usize = 2_000;

/// XML tag used to wrap persisted output messages.
const PERSISTED_OUTPUT_TAG: &str = "<persisted-output>";
const PERSISTED_OUTPUT_CLOSING_TAG: &str = "</persisted-output>";

/// Message used when tool result content was cleared without persisting.
pub const TOOL_RESULT_CLEARED_MESSAGE: &str = "[Old tool result content cleared]";

/// Persistent storage for oversized tool results.
#[derive(Debug, Clone)]
pub struct ToolResultStorage {
    tool_results_dir: PathBuf,
    default_max_chars: usize,
    per_message_max_chars: usize,
    overrides: HashMap<String, usize>,
}

impl ToolResultStorage {
    pub fn new(session_dir: impl Into<PathBuf>) -> Self {
        Self {
            tool_results_dir: session_dir.into().join("tool-results"),
            default_max_chars: DEFAULT_MAX_RESULT_SIZE_CHARS,
            per_message_max_chars: DEFAULT_MAX_RESULTS_PER_MESSAGE_CHARS,
            overrides: HashMap::new(),
        }
    }

    /// Set per-tool persistence thresholds. A tool not present in the map uses
    /// the default cap.
    pub fn with_overrides(mut self, overrides: HashMap<String, usize>) -> Self {
        self.overrides = overrides;
        self
    }

    /// Ensure the tool-results directory exists.
    pub async fn ensure_dir(&self) -> Result<()> {
        fs::create_dir_all(&self.tool_results_dir)
            .await
            .with_context(|| format!("failed to create {:?}", self.tool_results_dir))
    }

    /// Resolve the effective persistence threshold for a tool.
    fn threshold_for(&self, tool_name: &str) -> usize {
        if let Some(&override_threshold) = self.overrides.get(tool_name) {
            return override_threshold;
        }
        self.default_max_chars
    }

    /// Enforce caps on all tool-result blocks contained in `messages`.
    ///
    /// Returns the number of tool results that were persisted/cleared.
    pub async fn enforce_on_messages(
        &self,
        messages: &mut [kcoder_types::Message],
    ) -> Result<usize> {
        let mut total_modified = 0;
        for msg in messages.iter_mut() {
            let content = match msg {
                kcoder_types::Message::User { content, .. } => content,
                kcoder_types::Message::Assistant { content, .. } => content,
            };
            total_modified += self.enforce_on_content(content).await?;
        }
        Ok(total_modified)
    }

    /// Enforce per-tool and per-message caps on a slice of content blocks.
    async fn enforce_on_content(&self, content: &mut [ContentBlock]) -> Result<usize> {
        let mut total_tool_result_chars: usize = 0;
        for block in content.iter_mut() {
            if let ContentBlock::ToolResult { content: inner, .. } = block {
                total_tool_result_chars += inner
                    .iter()
                    .map(|b| match b {
                        ContentBlock::Text { text } => text.len(),
                        _ => 0,
                    })
                    .sum::<usize>();
            }
        }

        let mut modified = 0;
        for block in content.iter_mut() {
            let ContentBlock::ToolResult {
                tool_use_id,
                content: inner,
                ..
            } = block
            else {
                continue;
            };

            // Determine the owning tool name. The tool_use_id is unique per
            // invocation but does not encode the tool name. We therefore use a
            // generic threshold unless a caller has supplied a per-tool hint.
            // In practice the QueryEngine will call `enforce_tool_result`
            // directly when the tool name is known.
            let threshold = self.default_max_chars;

            let text_len: usize = inner
                .iter()
                .map(|b| match b {
                    ContentBlock::Text { text } => text.len(),
                    _ => 0,
                })
                .sum();

            let over_per_tool = text_len > threshold;
            let over_per_message =
                total_tool_result_chars > self.per_message_max_chars && text_len > PREVIEW_SIZE;

            if over_per_tool || over_per_message {
                match self.persist_tool_result(tool_use_id, inner).await {
                    Ok(info) => {
                        let preview = build_large_tool_result_message(&info);
                        replace_persisted_text(inner, preview);
                        modified += 1;
                    }
                    Err(e) => {
                        warn!(
                            "failed to persist tool result {} ({} chars): {}",
                            tool_use_id, text_len, e
                        );
                        // Fall back to in-place truncation rather than losing
                        // the result entirely.
                        truncate_text_blocks(inner, threshold);
                        modified += 1;
                    }
                }
            }
        }
        Ok(modified)
    }

    /// Enforce caps on a single tool-result block when the tool name is known.
    ///
    /// This is the preferred entry point used by `QueryEngine` after executing
    /// a tool, because it can apply per-tool thresholds.
    pub async fn enforce_tool_result(
        &self,
        tool_name: &str,
        tool_use_id: &str,
        content: &mut Vec<ContentBlock>,
    ) -> Result<bool> {
        let text_len: usize = content
            .iter()
            .map(|b| match b {
                ContentBlock::Text { text } => text.len(),
                _ => 0,
            })
            .sum();
        let threshold = self.threshold_for(tool_name);

        if text_len <= threshold {
            return Ok(false);
        }

        match self.persist_tool_result(tool_use_id, content).await {
            Ok(info) => {
                let preview = build_large_tool_result_message(&info);
                replace_persisted_text(content, preview);
                Ok(true)
            }
            Err(e) => {
                warn!(
                    "failed to persist tool result {} ({} chars): {}",
                    tool_use_id, text_len, e
                );
                truncate_text_blocks(content, threshold);
                Ok(true)
            }
        }
    }

    /// Persist a tool result to disk and return metadata about the file.
    async fn persist_tool_result(
        &self,
        tool_use_id: &str,
        content: &[ContentBlock],
    ) -> Result<PersistedToolResult> {
        let is_json = content.len() > 1 || !is_single_text_block(content);

        // Extract only text blocks for persistence.
        let text_blocks: Vec<String> = content
            .iter()
            .filter_map(|b| match b {
                ContentBlock::Text { text } => Some(text.clone()),
                _ => None,
            })
            .collect();

        let content_str = if is_json {
            serde_json::to_string_pretty(&text_blocks).unwrap_or_else(|_| text_blocks.join("\n"))
        } else {
            text_blocks.join("\n")
        };

        let original_size = content_str.len();
        let (preview, has_more) = generate_preview(&content_str, PREVIEW_SIZE);
        let filepath = self.tool_result_path(tool_use_id, is_json, &content_str);
        let destination = filepath.clone();
        tokio::task::spawn_blocking(move || publish_tool_result(&destination, &content_str))
            .await
            .context("tool result publication worker stopped")??;
        debug!(
            "persisted tool result to {:?} ({} bytes)",
            filepath, original_size
        );

        Ok(PersistedToolResult {
            filepath,
            original_size,
            is_json,
            preview,
            has_more,
        })
    }

    fn tool_result_path(&self, tool_use_id: &str, is_json: bool, content: &str) -> PathBuf {
        let ext = if is_json { "json" } else { "txt" };
        // Use one fixed-width, full digest of the length-framed identity.
        // Provider IDs are untrusted and can be reused with different bytes.
        let mut digest = Sha256::new();
        digest.update((tool_use_id.len() as u64).to_be_bytes());
        digest.update(tool_use_id.as_bytes());
        digest.update(content.as_bytes());
        self.tool_results_dir
            .join(format!("{:x}.{ext}", digest.finalize()))
    }
}

fn is_not_found(error: &anyhow::Error) -> bool {
    error.chain().any(|cause| {
        cause
            .downcast_ref::<std::io::Error>()
            .is_some_and(|error| error.kind() == std::io::ErrorKind::NotFound)
    })
}

fn verify_existing_result(mut file: std::fs::File, expected: &[u8]) -> Result<()> {
    use std::io::Read;
    anyhow::ensure!(
        file.metadata()?.len() == expected.len() as u64,
        "persisted tool result content mismatch"
    );
    let mut offset = 0;
    let mut buffer = [0u8; 8192];
    loop {
        let count = file.read(&mut buffer)?;
        if count == 0 {
            break;
        }
        let next = offset + count;
        anyhow::ensure!(
            expected.get(offset..next) == Some(&buffer[..count]),
            "persisted tool result content mismatch"
        );
        offset = next;
    }
    anyhow::ensure!(
        offset == expected.len(),
        "persisted tool result content mismatch"
    );
    Ok(())
}

fn publish_tool_result(path: &std::path::Path, text: &str) -> Result<()> {
    let path = std::path::absolute(path)?;
    let parent = path.parent().context("tool result has no directory")?;
    let name = path.file_name().context("tool result has no file name")?;
    let directory = kcoder_config::PrivateDirectory::open_or_create(parent)?;
    match directory.open_regular_file(name) {
        Ok(file) => {
            verify_existing_result(file, text.as_bytes())?;
            return directory.sync();
        }
        Err(error) if is_not_found(&error) => {}
        Err(error) => return Err(error),
    }
    match directory.atomic_publish_from_reader(
        name,
        &mut std::io::Cursor::new(text.as_bytes()),
        false,
        || Ok(()),
    ) {
        Ok(_) => Ok(()),
        Err(error)
            if error.chain().any(|cause| {
                cause
                    .downcast_ref::<std::io::Error>()
                    .is_some_and(|error| error.kind() == std::io::ErrorKind::AlreadyExists)
            }) =>
        {
            // Another caller can publish the same immutable bytes while this
            // writer stages its file. Validate that winner rather than replace it.
            verify_existing_result(directory.open_regular_file(name)?, text.as_bytes())?;
            directory.sync()
        }
        Err(error) => Err(error),
    }
}

fn is_single_text_block(content: &[ContentBlock]) -> bool {
    content.len() == 1 && matches!(content.first(), Some(ContentBlock::Text { .. }))
}

fn truncate_text_blocks(content: &mut [ContentBlock], max_bytes: usize) {
    let mut remaining = max_bytes;
    let mut first_truncated = None;
    let mut omitted_bytes = 0usize;
    for (index, block) in content.iter_mut().enumerate() {
        let ContentBlock::Text { text } = block else {
            continue;
        };
        if first_truncated.is_none() && text.len() <= remaining {
            remaining -= text.len();
            continue;
        }
        let end = if first_truncated.is_some() {
            0
        } else {
            text.char_indices()
                .take_while(|(offset, ch)| offset + ch.len_utf8() <= remaining)
                .map(|(offset, ch)| offset + ch.len_utf8())
                .last()
                .unwrap_or(0)
        };
        omitted_bytes += text.len() - end;
        text.truncate(end);
        first_truncated.get_or_insert(index);
    }
    if let Some(index) = first_truncated
        && let ContentBlock::Text { text } = &mut content[index]
    {
        // The retained output is bounded by max_bytes; this single notice adds
        // a small fixed overhead regardless of the number of text blocks.
        text.push_str(&format!(
            "\n\n[... output truncated; {omitted_bytes} bytes omitted ...]"
        ));
    }
}

#[derive(Debug, Clone)]
pub struct PersistedToolResult {
    pub filepath: PathBuf,
    pub original_size: usize,
    pub is_json: bool,
    pub preview: String,
    pub has_more: bool,
}

fn generate_preview(content: &str, max_len: usize) -> (String, bool) {
    if content.len() <= max_len {
        return (content.to_string(), false);
    }
    let preview: String = content.chars().take(max_len).collect();
    (preview, true)
}

fn format_file_size(bytes: usize) -> String {
    if bytes < 1024 {
        format!("{} B", bytes)
    } else if bytes < 1024 * 1024 {
        format!("{:.1} KB", bytes as f64 / 1024.0)
    } else {
        format!("{:.1} MB", bytes as f64 / (1024.0 * 1024.0))
    }
}

fn build_large_tool_result_message(result: &PersistedToolResult) -> String {
    let mut message = format!("{}\n", PERSISTED_OUTPUT_TAG);
    message.push_str(&format!(
        "Output too large ({}). {}: {}\n\n",
        format_file_size(result.original_size),
        if result.preview.contains("[Complete stream at ")
            || result.preview.contains("[Truncated stream.")
            || result.preview.contains("...[truncated ")
        {
            "Captured preview saved to"
        } else {
            "Full output saved to"
        },
        result.filepath.display()
    ));
    message.push_str(&format!(
        "Preview (first {}):\n",
        format_file_size(PREVIEW_SIZE)
    ));
    message.push_str(&result.preview);
    message.push_str(if result.has_more { "\n...\n" } else { "\n" });
    message.push_str(PERSISTED_OUTPUT_CLOSING_TAG);
    message
}

// Persistence above stores text only. Retain bounded image observations so a
// large UIA tree cannot erase the screenshot before the model sees it.
fn replace_persisted_text(content: &mut Vec<ContentBlock>, preview: String) {
    content.retain(|block| !matches!(block, ContentBlock::Text { .. }));
    content.insert(0, ContentBlock::Text { text: preview });
}

#[cfg(test)]
mod tests {
    use super::*;
    use kcoder_types::ContentBlock;

    #[tokio::test]
    async fn failed_persistence_bounds_all_text_blocks_and_preserves_images() {
        let temp = tempfile::tempdir().unwrap();
        std::fs::write(temp.path().join("tool-results"), "not a directory").unwrap();
        let storage =
            ToolResultStorage::new(temp.path()).with_overrides(HashMap::from([("test".into(), 8)]));
        let image = ContentBlock::Image {
            source: kcoder_types::ImageSource::base64("image/png", "image-bytes"),
        };
        let mut content = vec![
            ContentBlock::Text {
                text: "ab你".into(),
            },
            image.clone(),
            ContentBlock::Text {
                text: "好xyz".into(),
            },
            ContentBlock::Text {
                text: "tail".into(),
            },
        ];
        assert!(
            storage
                .enforce_tool_result("test", "call", &mut content)
                .await
                .unwrap()
        );
        assert_eq!(
            content[0],
            ContentBlock::Text {
                text: "ab你".into()
            }
        );
        assert_eq!(content[1], image);
        assert_eq!(
            content[2],
            ContentBlock::Text {
                text: "好\n\n[... output truncated; 7 bytes omitted ...]".into(),
            }
        );
        assert_eq!(
            content[3],
            ContentBlock::Text {
                text: String::new()
            }
        );
    }

    #[tokio::test]
    async fn failed_message_persistence_bounds_total_instead_of_each_block() {
        let temp = tempfile::tempdir().unwrap();
        std::fs::write(temp.path().join("tool-results"), "not a directory").unwrap();
        let storage = ToolResultStorage::new(temp.path());
        let mut messages = vec![kcoder_types::Message::user_content(vec![
            ContentBlock::ToolResult {
                tool_use_id: "call".into(),
                content: vec![
                    ContentBlock::Text {
                        text: "a".repeat(40_000),
                    },
                    ContentBlock::Text {
                        text: "b".repeat(40_000),
                    },
                    ContentBlock::Text {
                        text: "c".repeat(40_000),
                    },
                ],
                is_error: Some(false),
            },
        ])];
        assert_eq!(storage.enforce_on_messages(&mut messages).await.unwrap(), 1);
        let kcoder_types::Message::User { content, .. } = &messages[0] else {
            panic!()
        };
        let ContentBlock::ToolResult { content, .. } = &content[0] else {
            panic!()
        };
        let ContentBlock::Text { text: first } = &content[0] else {
            panic!()
        };
        let ContentBlock::Text { text: second } = &content[1] else {
            panic!()
        };
        let ContentBlock::Text { text: third } = &content[2] else {
            panic!()
        };
        assert_eq!(first.len(), 40_000);
        assert_eq!(
            second,
            &format!(
                "{}\n\n[... output truncated; 70000 bytes omitted ...]",
                "b".repeat(10_000)
            )
        );
        assert!(third.is_empty());
    }

    #[tokio::test]
    async fn oversized_desktop_text_preserves_screenshot_in_both_storage_paths() {
        let temp = tempfile::tempdir().unwrap();
        let storage = ToolResultStorage::new(temp.path());
        let image = ContentBlock::Image {
            source: kcoder_types::ImageSource::base64("image/png", "image-bytes"),
        };
        let make_content = || {
            vec![
                ContentBlock::Text {
                    text: "x".repeat(60_000),
                },
                image.clone(),
            ]
        };
        let mut content = make_content();
        assert!(
            storage
                .enforce_tool_result("Snapshot", "single-shot", &mut content)
                .await
                .unwrap()
        );
        assert_eq!(content[1], image);
        let mut messages = vec![kcoder_types::Message::user_content(vec![
            ContentBlock::ToolResult {
                tool_use_id: "batch-shot".into(),
                content: make_content(),
                is_error: Some(false),
            },
        ])];
        assert_eq!(storage.enforce_on_messages(&mut messages).await.unwrap(), 1);
        let kcoder_types::Message::User { content, .. } = &messages[0] else {
            panic!()
        };
        let ContentBlock::ToolResult { content, .. } = &content[0] else {
            panic!()
        };
        assert_eq!(content[1], image);
    }

    #[tokio::test]
    async fn persists_large_tool_result() {
        let tmp = tempfile::tempdir().unwrap();
        let storage = ToolResultStorage::new(tmp.path());

        let tool_use_id = "call_large";
        let mut content = vec![ContentBlock::Text {
            text: "x".repeat(DEFAULT_MAX_RESULT_SIZE_CHARS + 1000),
        }];

        let modified = storage
            .enforce_tool_result("bash", tool_use_id, &mut content)
            .await
            .unwrap();
        assert!(modified);

        let text = match &content[0] {
            ContentBlock::Text { text } => text,
            _ => panic!("expected text block"),
        };
        assert!(text.contains(PERSISTED_OUTPUT_TAG));
        let bytes = "x".repeat(DEFAULT_MAX_RESULT_SIZE_CHARS + 1000);
        let path = storage.tool_result_path(tool_use_id, false, &bytes);
        assert!(text.contains(path.file_name().unwrap().to_str().unwrap()));
        assert_eq!(std::fs::read_to_string(path).unwrap(), bytes);
    }

    #[tokio::test]
    async fn skips_small_tool_result() {
        let tmp = tempfile::tempdir().unwrap();
        let storage = ToolResultStorage::new(tmp.path());

        let mut content = vec![ContentBlock::Text {
            text: "small output".into(),
        }];
        let modified = storage
            .enforce_tool_result("bash", "call_small", &mut content)
            .await
            .unwrap();
        assert!(!modified);
        assert!(
            !tmp.path().join("tool-results").exists(),
            "small tool results should not create an empty storage directory"
        );
    }

    #[tokio::test]
    async fn skips_messages_without_persisted_results_without_creating_dir() {
        let tmp = tempfile::tempdir().unwrap();
        let storage = ToolResultStorage::new(tmp.path());

        let mut messages = vec![kcoder_types::Message::User {
            origin: kcoder_types::MessageOrigin::Unknown,
            content: vec![ContentBlock::Text {
                text: "hello".into(),
            }],
            agent_message: None,
        }];

        let modified = storage.enforce_on_messages(&mut messages).await.unwrap();
        assert_eq!(modified, 0);
        assert!(
            !tmp.path().join("tool-results").exists(),
            "messages without persisted tool results should not create storage"
        );
    }

    #[test]
    fn tool_result_path_sanitizes_untrusted_tool_use_ids() {
        let storage = ToolResultStorage::new("/tmp/kcoder-tool-storage-test");
        for malicious in ["../../etc/passwd", "/abs/path", "a/b\\c", "..", ""] {
            let path = storage.tool_result_path(malicious, false, "owned output");
            assert_eq!(
                path.parent().and_then(|p| p.file_name()),
                Some(std::ffi::OsStr::new("tool-results")),
                "id {malicious:?} escaped the results dir: {path:?}"
            );
        }
        let normal = storage.tool_result_path("toolu_01ABC-def_29", true, "owned output");
        assert_eq!(normal.file_stem().unwrap().len(), 64);
        let long = storage.tool_result_path(&"a".repeat(500), true, "owned output");
        assert!(long.file_name().unwrap().len() <= 69);
        assert_ne!(
            storage.tool_result_path("a", false, "bc"),
            storage.tool_result_path("ab", false, "c")
        );
        assert_ne!(
            storage.tool_result_path("call/a", false, "b"),
            storage.tool_result_path("call?a", false, "b")
        );
        assert_eq!(normal.extension().unwrap(), "json");
    }

    #[tokio::test]
    async fn reused_tool_id_does_not_point_new_content_at_an_old_file() {
        let tmp = tempfile::tempdir().unwrap();
        let storage = ToolResultStorage::new(tmp.path());
        let first = storage
            .persist_tool_result(
                "reused-id",
                &[ContentBlock::Text {
                    text: "first output".into(),
                }],
            )
            .await
            .unwrap();
        let second = storage
            .persist_tool_result(
                "reused-id",
                &[ContentBlock::Text {
                    text: "second output".into(),
                }],
            )
            .await
            .unwrap();
        assert_ne!(first.filepath, second.filepath);
        assert_eq!(
            std::fs::read_to_string(first.filepath).unwrap(),
            "first output"
        );
        assert_eq!(
            std::fs::read_to_string(second.filepath).unwrap(),
            "second output"
        );
    }

    #[tokio::test]
    async fn sanitized_tool_id_collision_keeps_both_outputs() {
        let tmp = tempfile::tempdir().unwrap();
        let storage = ToolResultStorage::new(tmp.path());
        let first = storage
            .persist_tool_result(
                "call/a",
                &[ContentBlock::Text {
                    text: "first".into(),
                }],
            )
            .await
            .unwrap();
        let second = storage
            .persist_tool_result(
                "call?a",
                &[ContentBlock::Text {
                    text: "second".into(),
                }],
            )
            .await
            .unwrap();
        assert_ne!(first.filepath, second.filepath);
        assert_eq!(std::fs::read_to_string(second.filepath).unwrap(), "second");
    }

    #[tokio::test]
    async fn long_provider_tool_id_can_persist_without_exceeding_the_leaf_limit() {
        let tmp = tempfile::tempdir().unwrap();
        let storage = ToolResultStorage::new(tmp.path());
        let content = vec![ContentBlock::Text {
            text: "complete output".into(),
        }];
        let first = storage
            .persist_tool_result(&"long-id".repeat(100), &content)
            .await
            .unwrap();
        assert!(first.filepath.file_name().unwrap().len() <= 255);
        assert_eq!(
            std::fs::read_to_string(first.filepath).unwrap(),
            "complete output"
        );
    }

    #[tokio::test]
    async fn identical_concurrent_results_share_only_valid_complete_bytes() {
        let tmp = tempfile::tempdir().unwrap();
        let storage = ToolResultStorage::new(tmp.path());
        let content = vec![ContentBlock::Text {
            text: "same complete output".repeat(1000),
        }];
        let (first, second) = tokio::join!(
            storage.persist_tool_result("shared-id", &content),
            storage.persist_tool_result("shared-id", &content)
        );
        let first = first.unwrap();
        let second = second.unwrap();
        assert_eq!(first.filepath, second.filepath);
        assert_eq!(
            std::fs::read_to_string(first.filepath).unwrap(),
            "same complete output".repeat(1000)
        );
        assert_eq!(
            std::fs::read_dir(tmp.path().join("tool-results"))
                .unwrap()
                .count(),
            1
        );
    }

    #[tokio::test]
    async fn corrupted_existing_result_is_not_claimed_as_persisted() {
        let tmp = tempfile::tempdir().unwrap();
        let storage =
            ToolResultStorage::new(tmp.path()).with_overrides(HashMap::from([("bash".into(), 4)]));
        let original = vec![ContentBlock::Text {
            text: "valid output".into(),
        }];
        let saved = storage
            .persist_tool_result("same-id", &original)
            .await
            .unwrap();
        std::fs::write(&saved.filepath, b"bad contents").unwrap();
        assert!(
            storage
                .persist_tool_result("same-id", &original)
                .await
                .is_err()
        );
        let mut content = original;
        assert!(
            storage
                .enforce_tool_result("bash", "same-id", &mut content)
                .await
                .unwrap()
        );
        assert!(content.iter().all(|block| !matches!(block, ContentBlock::Text { text } if text.starts_with(PERSISTED_OUTPUT_TAG))));
        assert_eq!(std::fs::read(saved.filepath).unwrap(), b"bad contents");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn persisted_result_rejects_a_cached_symlink() {
        let tmp = tempfile::tempdir().unwrap();
        let storage = ToolResultStorage::new(tmp.path());
        let content = vec![ContentBlock::Text {
            text: "owned output".into(),
        }];
        let saved = storage.persist_tool_result("call", &content).await.unwrap();
        let outside = tmp.path().join("outside.txt");
        std::fs::write(&outside, b"owned output").unwrap();
        std::fs::remove_file(&saved.filepath).unwrap();
        std::os::unix::fs::symlink(&outside, &saved.filepath).unwrap();
        assert!(storage.persist_tool_result("call", &content).await.is_err());
        assert_eq!(std::fs::read(outside).unwrap(), b"owned output");
    }
}
