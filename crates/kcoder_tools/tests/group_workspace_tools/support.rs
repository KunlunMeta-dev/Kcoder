//! Owned fixtures: a workspace root beside an outside directory holding a sentinel,
//! and real registered builtins called with a real context.
use kcoder_tools::group_chat::workspace_read::WorkspaceReadCapability;
use kcoder_tools::{ToolContext, ToolError, ToolOutput};
use kcoder_types::ContentBlock;
use serde_json::Value;
use std::path::{Path, PathBuf};

pub const SENTINEL: &str = "OUTSIDE-SENTINEL-7b2";

pub struct Fixture {
    _temp: tempfile::TempDir,
    pub base: PathBuf,
    pub root: PathBuf,
    pub outside: PathBuf,
}

impl Fixture {
    pub fn new() -> Self {
        let temp = tempfile::tempdir().unwrap();
        let base = std::fs::canonicalize(temp.path()).unwrap();
        let root = base.join("ws");
        let outside = base.join("outside");
        std::fs::create_dir_all(root.join("src/nested")).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(outside.join("secret.txt"), format!("{SENTINEL}\n")).unwrap();
        Self {
            _temp: temp,
            base,
            root,
            outside,
        }
    }

    pub fn write(&self, relative: &str, bytes: impl AsRef<[u8]>) -> PathBuf {
        let path = self.root.join(relative);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, bytes).unwrap();
        path
    }

    pub fn capability(&self, denied: &[&str]) -> WorkspaceReadCapability {
        let denied = denied.iter().map(PathBuf::from).collect::<Vec<_>>();
        WorkspaceReadCapability::open(&self.root, &denied).unwrap()
    }

    /// Strict context whose session cwd is deliberately the parent of the root, so a
    /// cwd-relative fallback would be observable.
    pub fn strict(&self, denied: &[&str]) -> ToolContext {
        ToolContext::new(kcoder_state::AppState::new(self.base.clone()))
            .with_group_workspace_read(self.capability(denied))
    }

    pub fn ordinary(&self) -> ToolContext {
        ToolContext::new(kcoder_state::AppState::new(self.root.clone()))
    }

    /// Every path below the fixture base, to prove no files were created.
    pub fn tree(&self) -> Vec<(PathBuf, u32)> {
        let mut entries = Vec::new();
        collect(&self.base, &mut entries);
        entries.sort();
        entries
    }
}

fn collect(directory: &Path, entries: &mut Vec<(PathBuf, u32)>) {
    use std::os::unix::fs::MetadataExt;
    for entry in std::fs::read_dir(directory).unwrap() {
        let entry = entry.unwrap();
        let metadata = std::fs::symlink_metadata(entry.path()).unwrap();
        entries.push((entry.path(), metadata.mode()));
        if metadata.is_dir() {
            collect(&entry.path(), entries);
        }
    }
}

pub async fn call(tool: &str, input: Value, ctx: &ToolContext) -> Result<ToolOutput, ToolError> {
    let tool = kcoder_tools::default_registry()
        .get(tool)
        .expect("registered builtin");
    tool.call(input, ctx).await
}

pub fn text(output: &ToolOutput) -> String {
    output
        .content
        .iter()
        .filter_map(|block| match block {
            ContentBlock::Text { text } => Some(text.as_str()),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// Neither the result nor its error may reveal outside content or paths.
pub fn assert_no_leak(result: &Result<ToolOutput, ToolError>, fixture: &Fixture) {
    let rendered = match result {
        Ok(output) => format!("{}{:?}", text(output), output.execution_metadata),
        Err(error) => format!("{error} {error:?}"),
    };
    assert!(!rendered.contains(SENTINEL), "sentinel leaked: {rendered}");
    assert!(
        !rendered.contains(&fixture.outside.display().to_string()),
        "outside path leaked: {rendered}"
    );
}

/// The actual read evidence attached to an output.
#[macro_export]
macro_rules! file_read {
    ($output:expr) => {
        $output
            .execution_metadata
            .iter()
            .find_map(|meta| match meta {
                kcoder_tools::ToolExecutionMetadata::FileRead(read) => Some(read),
                _ => None,
            })
    };
}

pub fn png(width: u32, height: u32) -> Vec<u8> {
    let mut bytes = std::io::Cursor::new(Vec::new());
    image::DynamicImage::new_rgb8(width, height)
        .write_to(&mut bytes, image::ImageFormat::Png)
        .unwrap();
    bytes.into_inner()
}
