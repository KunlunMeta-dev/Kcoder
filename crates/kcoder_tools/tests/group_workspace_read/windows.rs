//! Windows contract of the held-handle workspace read capability on real NTFS files in an
//! owned temporary directory. Junctions are created with `mklink /J`, which needs no
//! privilege; directory and file symbolic links need Developer Mode, so those cases skip
//! with a printed reason when creation is refused instead of passing silently.
use kcoder_tools::group_chat::workspace_read::{
    PathRejection, ReadControl, ReadLimits, RootRejection, ScanLimits, WorkspaceEntryKind,
    WorkspaceFileSnapshot, WorkspaceReadCapability, WorkspaceReadError, WorkspaceRelativePath,
};
use sha2::{Digest, Sha256};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use tempfile::TempDir;

const README: &[u8] = b"# workspace\r\n";
const DEEP: &[u8] = b"deep nested bytes\r\n";

struct Fixture {
    _base: TempDir,
    root: PathBuf,
    outside: PathBuf,
}

impl Fixture {
    /// `ws\{README.md, src\lib.rs, src\nested\deep.txt, Secret\key.txt, private.txt}` and
    /// `outside\sentinel.txt` beside it.
    fn new() -> Self {
        let base_dir = tempfile::Builder::new()
            .prefix("gc-ws-read-win-")
            .tempdir()
            .unwrap();
        // A drive-letter path: the capability refuses verbatim `\\?\` roots.
        let base = dunce::canonicalize(base_dir.path()).unwrap();
        let root = base.join("ws");
        let outside = base.join("outside");
        for directory in [
            root.join("src").join("nested"),
            root.join("Secret"),
            outside.clone(),
        ] {
            fs::create_dir_all(directory).unwrap();
        }
        fs::write(root.join("README.md"), README).unwrap();
        fs::write(root.join("src").join("lib.rs"), b"pub fn lib() {}\r\n").unwrap();
        fs::write(root.join("src").join("nested").join("deep.txt"), DEEP).unwrap();
        fs::write(root.join("Secret").join("key.txt"), b"denied key\r\n").unwrap();
        fs::write(root.join("private.txt"), b"denied leaf\r\n").unwrap();
        fs::write(outside.join("sentinel.txt"), b"OUTSIDE-SENTINEL").unwrap();
        Self {
            _base: base_dir,
            root,
            outside,
        }
    }

    fn open(&self, denied: &[&str]) -> WorkspaceReadCapability {
        let denied: Vec<PathBuf> = denied.iter().map(PathBuf::from).collect();
        WorkspaceReadCapability::open(&self.root, &denied).unwrap()
    }
}

fn rel(path: &str) -> WorkspaceRelativePath {
    WorkspaceRelativePath::parse(path).unwrap()
}

fn read(
    capability: &WorkspaceReadCapability,
    path: &str,
) -> Result<WorkspaceFileSnapshot, WorkspaceReadError> {
    capability.read_file(
        &rel(path),
        ReadLimits::new(1024 * 1024).unwrap(),
        &mut ReadControl::new(),
    )
}

fn scan_names(capability: &WorkspaceReadCapability) -> Vec<(String, WorkspaceEntryKind)> {
    let scan = capability
        .scan(
            &WorkspaceRelativePath::root(),
            ScanLimits::new(10_000, 16).unwrap(),
            &mut ReadControl::new(),
        )
        .unwrap();
    assert!(scan.is_complete());
    let mut names: Vec<_> = scan
        .entries()
        .iter()
        .map(|entry| (entry.path.to_string(), entry.kind))
        .collect();
    names.sort_by(|left, right| left.0.cmp(&right.0));
    names
}

fn junction(link: &Path, target: &Path) {
    let status = Command::new("cmd")
        .args(["/C", "mklink", "/J"])
        .arg(link)
        .arg(target)
        .output()
        .unwrap();
    assert!(status.status.success(), "mklink /J failed: {status:?}");
}

/// A directory symbolic link, or `None` when this account may not create one.
fn directory_symlink(link: &Path, target: &Path) -> Option<()> {
    match std::os::windows::fs::symlink_dir(target, link) {
        Ok(()) => Some(()),
        Err(error) => {
            eprintln!("skipping: directory symbolic links are unavailable here ({error})");
            None
        }
    }
}

#[test]
fn nested_read_returns_exact_bytes_digest_and_a_stable_identity() {
    let fixture = Fixture::new();
    let capability = fixture.open(&["Secret", "private.txt"]);
    let snapshot = read(&capability, "src/nested/deep.txt").unwrap();
    assert_eq!(snapshot.bytes(), DEEP);
    assert_eq!(snapshot.sha256(), format!("{:x}", Sha256::digest(DEEP)));
    let identity = snapshot.identity();
    assert_eq!(identity.kind, WorkspaceEntryKind::File);
    assert_ne!(identity.inode, 0);
    assert_eq!(identity.len, DEEP.len() as u64);
    assert_eq!(identity.link_count, 1);
    let lookup = capability
        .entry_identity(&rel("src/nested/deep.txt"), &mut ReadControl::new())
        .unwrap();
    assert_eq!(lookup, identity);
    // Backslashes parse to the same relative path.
    assert_eq!(
        read(&capability, "src\\nested\\deep.txt").unwrap().bytes(),
        DEEP
    );
    assert_eq!(read(&capability, "README.md").unwrap().bytes(), README);
}

#[test]
fn scan_lists_the_tree_without_denied_entries() {
    let fixture = Fixture::new();
    let capability = fixture.open(&["Secret", "private.txt"]);
    let names: Vec<String> = scan_names(&capability)
        .into_iter()
        .map(|(name, _)| name)
        .collect();
    assert_eq!(
        names,
        [
            "README.md",
            "src",
            "src/lib.rs",
            "src/nested",
            "src/nested/deep.txt"
        ]
    );
}

#[test]
fn deny_rules_match_without_case_lexically_and_by_identity() {
    let fixture = Fixture::new();
    // The rule's case differs from the directory on disk and from the request.
    let capability = fixture.open(&["secret", "PRIVATE.TXT"]);
    for path in [
        "Secret/key.txt",
        "SECRET/key.txt",
        "secret/KEY.TXT",
        "private.txt",
    ] {
        assert_eq!(
            read(&capability, path).unwrap_err(),
            WorkspaceReadError::Denied,
            "{path}"
        );
    }
    // An absolute rule on the same drive in another case is still in scope.
    let absolute = fixture.root.join("Secret");
    let upper = PathBuf::from(absolute.to_string_lossy().to_uppercase());
    let capability = WorkspaceReadCapability::open(&fixture.root, &[upper]).unwrap();
    assert_eq!(
        read(&capability, "Secret/key.txt").unwrap_err(),
        WorkspaceReadError::Denied
    );
}

#[test]
fn a_hard_link_alias_is_refused_and_a_denied_file_is_refused_through_any_new_name() {
    let fixture = Fixture::new();
    let alias = fixture.root.join("alias.txt");
    fs::hard_link(fixture.root.join("private.txt"), &alias).unwrap();
    let capability = fixture.open(&["private.txt"]);
    assert_eq!(
        read(&capability, "alias.txt").unwrap_err(),
        WorkspaceReadError::MultiplyLinked
    );
    // Removing the original leaves one link, and the identity is still the denied one.
    fs::remove_file(fixture.root.join("private.txt")).unwrap();
    assert_eq!(
        read(&capability, "alias.txt").unwrap_err(),
        WorkspaceReadError::Denied
    );
}

#[test]
fn a_junction_is_a_link_and_is_never_followed() {
    let fixture = Fixture::new();
    junction(&fixture.root.join("escape"), &fixture.outside);
    let capability = fixture.open(&[]);
    assert_eq!(
        read(&capability, "escape/sentinel.txt").unwrap_err(),
        WorkspaceReadError::Link
    );
    assert!(scan_names(&capability).contains(&("escape".to_owned(), WorkspaceEntryKind::Link)));
    let entry = capability
        .entry_identity(&rel("escape"), &mut ReadControl::new())
        .unwrap();
    assert_eq!(entry.kind, WorkspaceEntryKind::Link);
}

#[test]
fn a_directory_symbolic_link_is_a_link_and_is_never_followed() {
    let fixture = Fixture::new();
    if directory_symlink(&fixture.root.join("escape"), &fixture.outside).is_none() {
        return;
    }
    let capability = fixture.open(&[]);
    assert_eq!(
        read(&capability, "escape/sentinel.txt").unwrap_err(),
        WorkspaceReadError::Link
    );
}

#[test]
fn a_root_through_a_junction_is_refused() {
    let fixture = Fixture::new();
    let linked = fixture.outside.join("linked-ws");
    junction(&linked, &fixture.root);
    let error = WorkspaceReadCapability::open(&linked, &[]).unwrap_err();
    assert!(
        matches!(error, WorkspaceReadError::InvalidRoot(_)),
        "{error:?}"
    );
}

#[test]
fn roots_outside_the_drive_letter_namespace_are_refused() {
    let fixture = Fixture::new();
    let verbatim = PathBuf::from(format!(r"\\?\{}", fixture.root.display()));
    assert_eq!(
        WorkspaceReadCapability::open(&verbatim, &[]).unwrap_err(),
        WorkspaceReadError::InvalidRoot(RootRejection::NotCanonical)
    );
    let drive = PathBuf::from(&fixture.root.to_string_lossy()[..3]);
    assert_eq!(
        WorkspaceReadCapability::open(&drive, &[]).unwrap_err(),
        WorkspaceReadError::InvalidRoot(RootRejection::FilesystemRoot)
    );
}

#[test]
fn alternate_streams_and_trailing_dot_aliases_are_invalid_paths() {
    for path in [
        "README.md:secret",
        "README.md::$DATA",
        "README.md.",
        "README.md ",
    ] {
        assert_eq!(
            WorkspaceRelativePath::parse(path).unwrap_err(),
            WorkspaceReadError::InvalidPath(PathRejection::InvalidComponent),
            "{path}"
        );
    }
}

#[test]
fn an_absolute_path_on_another_drive_or_case_maps_only_inside_the_root() {
    let fixture = Fixture::new();
    let capability = fixture.open(&[]);
    let inside = PathBuf::from(
        fixture
            .root
            .join("src")
            .join("lib.rs")
            .to_string_lossy()
            .to_lowercase(),
    );
    assert_eq!(
        capability.relative_from_absolute(&inside).unwrap(),
        rel("src/lib.rs")
    );
    let other_drive = {
        let text = fixture
            .root
            .join("README.md")
            .to_string_lossy()
            .into_owned();
        let letter = if text.starts_with(['Z', 'z']) {
            'Y'
        } else {
            'Z'
        };
        PathBuf::from(format!("{letter}{}", &text[1..]))
    };
    assert_eq!(
        capability.relative_from_absolute(&other_drive).unwrap_err(),
        WorkspaceReadError::InvalidPath(PathRejection::OutsideWorkspace)
    );
}
