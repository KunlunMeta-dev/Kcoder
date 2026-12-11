//! Owned real-filesystem fixture: a public-mode workspace next to an outside directory
//! holding a unique sentinel. Nothing outside the fixture's own temporary directory is
//! touched.
use kcoder_tools::group_chat::workspace_read::{
    ReadControl, ReadLimits, ScanLimits, WorkspaceFileSnapshot, WorkspaceReadCapability,
    WorkspaceReadError, WorkspaceRelativePath, WorkspaceScan,
};
use std::collections::BTreeMap;
use std::fs;
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::path::{Path, PathBuf};
use tempfile::TempDir;

pub struct Fixture {
    _base: TempDir,
    pub base: PathBuf,
    pub root: PathBuf,
    pub outside: PathBuf,
    pub sentinel: Vec<u8>,
}

pub const README: &[u8] = b"# workspace\n";
pub const DEEP: &[u8] = b"deep nested bytes\n";

impl Fixture {
    /// `ws/{README.md, src/lib.rs, src/nested/deep.txt, secret/key.txt, private.txt}` with
    /// 0755 directories and 0644 files, and `outside/sentinel.txt` beside it.
    pub fn new() -> Self {
        let base_dir = tempfile::Builder::new()
            .prefix("gc-ws-read-")
            .tempdir()
            .unwrap();
        // Canonical because the capability refuses any link component in its root.
        let base = fs::canonicalize(base_dir.path()).unwrap();
        let root = base.join("ws");
        let outside = base.join("outside");
        let sentinel = format!("OUTSIDE-SENTINEL-{}", uuid::Uuid::new_v4()).into_bytes();
        for directory in [
            &root,
            &root.join("src/nested"),
            &root.join("secret"),
            &outside,
        ] {
            fs::create_dir_all(directory).unwrap();
        }
        write(&root.join("README.md"), README);
        write(&root.join("src/lib.rs"), b"pub fn lib() {}\n");
        write(&root.join("src/nested/deep.txt"), DEEP);
        write(&root.join("secret/key.txt"), b"denied key\n");
        write(&root.join("private.txt"), b"denied leaf\n");
        write(&outside.join("sentinel.txt"), &sentinel);
        for directory in [
            &root,
            &root.join("src"),
            &root.join("src/nested"),
            &root.join("secret"),
            &outside,
        ] {
            fs::set_permissions(directory, fs::Permissions::from_mode(0o755)).unwrap();
        }
        Self {
            _base: base_dir,
            base,
            root,
            outside,
            sentinel,
        }
    }

    pub fn path(&self, relative: &str) -> PathBuf {
        self.root.join(relative)
    }

    pub fn open(&self, denied: &[&str]) -> WorkspaceReadCapability {
        self.try_open(denied).unwrap()
    }

    pub fn try_open(&self, denied: &[&str]) -> Result<WorkspaceReadCapability, WorkspaceReadError> {
        let denied: Vec<PathBuf> = denied.iter().map(PathBuf::from).collect();
        WorkspaceReadCapability::open(&self.root, &denied)
    }

    pub fn state(&self) -> TreeState {
        TreeState::capture(&self.base)
    }

    /// Fail if any returned byte sequence contains the outside sentinel.
    pub fn assert_no_sentinel(&self, bytes: &[u8]) {
        assert!(
            !bytes
                .windows(self.sentinel.len())
                .any(|window| window == self.sentinel.as_slice()),
            "outside sentinel bytes were returned"
        );
    }
}

pub fn write(path: &Path, bytes: &[u8]) {
    fs::write(path, bytes).unwrap();
    fs::set_permissions(path, fs::Permissions::from_mode(0o644)).unwrap();
}

pub fn rel(path: &str) -> WorkspaceRelativePath {
    WorkspaceRelativePath::parse(path).unwrap()
}

pub fn limits() -> ReadLimits {
    ReadLimits::new(1024 * 1024).unwrap()
}

pub fn scan_limits() -> ScanLimits {
    ScanLimits::new(10_000, 16).unwrap()
}

pub fn read(
    capability: &WorkspaceReadCapability,
    path: &str,
) -> Result<WorkspaceFileSnapshot, WorkspaceReadError> {
    capability.read_file(&rel(path), limits(), &mut ReadControl::new())
}

pub fn scan(
    capability: &WorkspaceReadCapability,
    path: &str,
) -> Result<WorkspaceScan, WorkspaceReadError> {
    capability.scan(&rel(path), scan_limits(), &mut ReadControl::new())
}

pub fn names(scan: &WorkspaceScan) -> Vec<String> {
    scan.entries()
        .iter()
        .map(|entry| entry.path.to_string())
        .collect()
}

pub fn is_root() -> bool {
    // SAFETY: geteuid only reads this process's effective user.
    unsafe { libc::geteuid() == 0 }
}

/// No-follow modes, sizes and contents of every entry below a directory.
#[derive(Debug, PartialEq, Eq)]
pub struct TreeState(BTreeMap<PathBuf, (u32, u64, Option<Vec<u8>>)>);

impl TreeState {
    pub fn capture(base: &Path) -> Self {
        let mut entries = BTreeMap::new();
        let mut stack = vec![base.to_path_buf()];
        while let Some(path) = stack.pop() {
            let metadata = fs::symlink_metadata(&path).unwrap();
            let contents = if metadata.is_file() {
                fs::read(&path).ok()
            } else if metadata.file_type().is_symlink() {
                Some(
                    fs::read_link(&path)
                        .unwrap()
                        .into_os_string()
                        .into_encoded_bytes(),
                )
            } else {
                None
            };
            if metadata.is_dir() {
                for entry in fs::read_dir(&path).unwrap() {
                    stack.push(entry.unwrap().path());
                }
            }
            entries.insert(path, (metadata.mode(), metadata.nlink(), contents));
        }
        Self(entries)
    }
}

/// Descriptors of this process that resolve inside `base`.
pub fn open_descriptors_under(base: &Path) -> usize {
    fs::read_dir("/proc/self/fd")
        .unwrap()
        .filter_map(|entry| fs::read_link(entry.ok()?.path()).ok())
        .filter(|target| target.starts_with(base))
        .count()
}
