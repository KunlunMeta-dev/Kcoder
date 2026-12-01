//! Ordinary reads, scans, validation, content-free diagnostics and I/O cost evidence.
use super::support::*;
use kcoder_tools::group_chat::workspace_read::{
    PathRejection, ReadControl, RootRejection, ScanLimits, WorkspaceEntryKind,
    WorkspaceReadCapability, WorkspaceReadError, WorkspaceRelativePath,
};
use sha2::{Digest, Sha256};
use std::ffi::OsStr;
use std::fs;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::path::{Path, PathBuf};

#[test]
fn nested_public_mode_read_returns_exact_bytes_digest_and_identity() {
    let fixture = Fixture::new();
    let before = fixture.state();
    let capability = fixture.open(&["secret", "private.txt"]);
    let snapshot = read(&capability, "src/nested/deep.txt").unwrap();
    assert_eq!(snapshot.bytes(), DEEP);
    assert_eq!(snapshot.sha256(), format!("{:x}", Sha256::digest(DEEP)));
    let metadata = fs::metadata(fixture.path("src/nested/deep.txt")).unwrap();
    let identity = snapshot.identity();
    assert_eq!(identity.kind, WorkspaceEntryKind::File);
    assert_eq!(
        (identity.device, identity.inode),
        (metadata.dev(), metadata.ino())
    );
    assert_eq!(identity.len, DEEP.len() as u64);
    assert_eq!(snapshot.path(), &rel("src/nested/deep.txt"));
    let lookup = capability
        .entry_identity(&rel("src/nested/deep.txt"), &mut ReadControl::new())
        .unwrap();
    assert_eq!(lookup, identity);
    let root = capability
        .entry_identity(&WorkspaceRelativePath::root(), &mut ReadControl::new())
        .unwrap();
    assert_eq!(root.kind, WorkspaceEntryKind::Directory);
    assert_eq!(read(&capability, "README.md").unwrap().bytes(), README);
    // 0755/0644 modes are untouched; nothing is created or chmod-ed.
    assert_eq!(fixture.state(), before);
    assert_eq!(
        fs::metadata(&fixture.root).unwrap().permissions().mode() & 0o777,
        0o755
    );
}

#[test]
fn bounded_scan_lists_the_tree_completely_without_denied_entries() {
    let fixture = Fixture::new();
    let before = fixture.state();
    let capability = fixture.open(&["secret", "private.txt"]);
    let result = scan(&capability, "").unwrap();
    assert!(result.is_complete());
    assert_eq!(
        names(&result),
        [
            "README.md",
            "src",
            "src/lib.rs",
            "src/nested",
            "src/nested/deep.txt"
        ]
    );
    assert_eq!(result.denied_omitted(), 2);
    let deep = result
        .entries()
        .iter()
        .find(|entry| entry.path == rel("src/nested/deep.txt"))
        .unwrap();
    assert_eq!(deep.kind, WorkspaceEntryKind::File);
    assert_eq!(deep.len, Some(DEEP.len() as u64));
    let nested = scan(&capability, "src/nested").unwrap();
    assert_eq!(names(&nested), ["src/nested/deep.txt"]);
    assert_eq!(
        scan(&capability, "README.md").unwrap_err(),
        WorkspaceReadError::NotADirectory
    );
    assert_eq!(
        read(&capability, "src").unwrap_err(),
        WorkspaceReadError::NotAFile
    );
    assert_eq!(
        read(&capability, "missing.txt").unwrap_err(),
        WorkspaceReadError::NotFound
    );
    assert_eq!(fixture.state(), before);
}

#[test]
fn relative_paths_reject_traversal_absolute_home_and_invalid_components() {
    let invalid = |path: &Path| WorkspaceRelativePath::parse(path).unwrap_err();
    let reason = |reason| WorkspaceReadError::InvalidPath(reason);
    assert_eq!(
        invalid(Path::new("../x")),
        reason(PathRejection::ParentTraversal)
    );
    assert_eq!(
        invalid(Path::new("a/../../x")),
        reason(PathRejection::ParentTraversal)
    );
    assert_eq!(
        invalid(Path::new("a/..")),
        reason(PathRejection::ParentTraversal)
    );
    assert_eq!(
        invalid(Path::new("/etc/passwd")),
        reason(PathRejection::Absolute)
    );
    assert_eq!(
        invalid(Path::new("~/x")),
        reason(PathRejection::HomeExpansion)
    );
    assert_eq!(
        invalid(Path::new("~root")),
        reason(PathRejection::HomeExpansion)
    );
    assert_eq!(
        invalid(Path::new(OsStr::from_bytes(b"a\0b"))),
        reason(PathRejection::InvalidComponent)
    );
    assert_eq!(
        invalid(Path::new(&"x".repeat(256))),
        reason(PathRejection::TooLong)
    );
    let deep: PathBuf = std::iter::repeat_n("d", 65).collect();
    assert_eq!(invalid(&deep), reason(PathRejection::TooLong));
    assert_eq!(
        invalid(Path::new(&"a/".repeat(2100))),
        reason(PathRejection::TooLong)
    );
    // `~` is ordinary below the first component, and `./` prefixes are accepted.
    assert_eq!(rel("./a/~b").to_string(), "a/~b");
    assert!(rel("").is_root() && rel(".").is_root());

    let fixture = Fixture::new();
    let capability = fixture.open(&[]);
    assert_eq!(
        capability
            .relative_from_absolute(&fixture.path("src/lib.rs"))
            .unwrap(),
        rel("src/lib.rs")
    );
    assert!(
        capability
            .relative_from_absolute(&fixture.root)
            .unwrap()
            .is_root()
    );
    let outside = reason(PathRejection::OutsideWorkspace);
    for path in [
        fixture.outside.join("sentinel.txt"),
        fixture.root.join("../outside/sentinel.txt"),
        fixture.root.join("./src"),
        PathBuf::from(format!("{}//src", fixture.root.display())),
        PathBuf::from(format!("{}-sibling/x", fixture.root.display())),
        PathBuf::from("src/lib.rs"),
    ] {
        assert_eq!(
            capability.relative_from_absolute(&path).unwrap_err(),
            outside,
            "{path:?}"
        );
    }
    assert_eq!(
        capability
            .read_file(
                &WorkspaceRelativePath::root(),
                limits(),
                &mut ReadControl::new()
            )
            .unwrap_err(),
        reason(PathRejection::RootHasNoLeaf)
    );
}

#[test]
fn roots_must_be_existing_canonical_ordinary_directories() {
    let fixture = Fixture::new();
    let invalid = |path: &Path| WorkspaceReadCapability::open(path, &[]).unwrap_err();
    let reason = |reason| WorkspaceReadError::InvalidRoot(reason);
    assert_eq!(invalid(Path::new("ws")), reason(RootRejection::NotAbsolute));
    assert_eq!(
        invalid(Path::new("/")),
        reason(RootRejection::FilesystemRoot)
    );
    assert_eq!(
        invalid(&fixture.root.join("../ws")),
        reason(RootRejection::NotCanonical)
    );
    assert_eq!(
        invalid(&fixture.root.join(".")),
        reason(RootRejection::NotCanonical)
    );
    assert_eq!(
        invalid(&fixture.base.join("absent")),
        reason(RootRejection::Missing)
    );
    assert!(
        !fixture.base.join("absent").exists(),
        "a missing root is never created"
    );
    assert_eq!(
        invalid(&fixture.path("README.md")),
        reason(RootRejection::NotOrdinaryDirectory)
    );
    std::os::unix::fs::symlink(&fixture.root, fixture.base.join("root-link")).unwrap();
    assert_eq!(
        invalid(&fixture.base.join("root-link")),
        reason(RootRejection::NotOrdinaryDirectory)
    );
    // A link component above the root is refused before canonicalization could hide it.
    std::os::unix::fs::symlink(&fixture.base, fixture.base.join("base-link")).unwrap();
    assert_eq!(
        invalid(&fixture.base.join("base-link/ws")),
        reason(RootRejection::NotOrdinaryDirectory)
    );
    // A trailing separator names the same canonical root.
    let trailing = PathBuf::from(format!("{}/", fixture.root.display()));
    assert!(WorkspaceReadCapability::open(&trailing, &[]).is_ok());
}

#[test]
fn errors_and_debug_output_contain_no_paths_or_contents() {
    let fixture = Fixture::new();
    let capability = fixture.open(&["secret"]);
    let snapshot = read(&capability, "README.md").unwrap();
    let scan = scan(&capability, "").unwrap();
    std::os::unix::fs::symlink(fixture.outside.join("sentinel.txt"), fixture.path("leak")).unwrap();
    let errors = [
        read(&capability, "leak").unwrap_err(),
        read(&capability, "secret/key.txt").unwrap_err(),
        read(&capability, "missing-name").unwrap_err(),
        WorkspaceRelativePath::parse("../outside").unwrap_err(),
        fixture.try_open(&["~/.ssh"]).unwrap_err(),
    ];
    let mut rendered = vec![
        format!("{snapshot:?}"),
        format!("{scan:?}"),
        format!("{capability:?}"),
        format!("{:?}", scan.entries()),
    ];
    for error in &errors {
        rendered.push(format!("{error:?}"));
        rendered.push(error.to_string());
    }
    for text in rendered {
        for secret in [
            "README",
            "secret",
            "sentinel",
            "outside",
            "missing-name",
            "ssh",
            "gc-ws-read",
        ] {
            assert!(!text.contains(secret), "{text} leaks {secret}");
        }
    }
}

#[test]
fn construction_and_warm_identity_lookups_do_not_scan_or_hash_the_tree() {
    let fixture = Fixture::new();
    let bulk = fixture.path("bulk");
    fs::create_dir(&bulk).unwrap();
    for index in 0..2_000 {
        write(&bulk.join(format!("f{index}.txt")), &[b'x'; 512]);
    }
    let capability = fixture.open(&["secret", "private.txt", "later/missing"]);
    let built = capability.counters();
    assert_eq!(
        (built.names_listed, built.file_opens, built.bytes_read),
        (0, 0, 0)
    );
    // Three rules: one probe each for two existing leaves, one for the missing ancestor.
    assert!(built.entry_probes <= 3, "{built:?}");
    let mut previous = built;
    for _ in 0..3 {
        capability
            .entry_identity(&rel("src/nested/deep.txt"), &mut ReadControl::new())
            .unwrap();
        let now = capability.counters();
        assert_eq!(now.names_listed, previous.names_listed);
        assert_eq!(now.bytes_read, previous.bytes_read);
        assert_eq!(now.file_opens, previous.file_opens);
        // Two ancestors and the leaf probed twice (6), three one-component rules resolved
        // at start, final binding and publication reconcile (9), and three root rebinds;
        // independent of the 2,000 files.
        assert!(
            now.directory_opens - previous.directory_opens <= 4,
            "{now:?}"
        );
        assert!(now.entry_probes - previous.entry_probes <= 15, "{now:?}");
        assert_eq!(now.root_rebinds - previous.root_rebinds, 3);
        previous = now;
    }
    let snapshot = read(&capability, "src/nested/deep.txt").unwrap();
    let after_read = capability.counters();
    assert_eq!(after_read.file_opens - previous.file_opens, 1);
    // One pass plus one same-descriptor recheck, nothing else.
    assert_eq!(
        after_read.bytes_read - previous.bytes_read,
        2 * snapshot.bytes().len() as u64
    );
    assert_eq!(after_read.names_listed, previous.names_listed);
    let listed = capability
        .scan(
            &rel("bulk"),
            ScanLimits::new(5_000, 1).unwrap(),
            &mut ReadControl::new(),
        )
        .unwrap();
    assert!(listed.is_complete());
    assert_eq!(listed.entries().len(), 2_000);
    let after_scan = capability.counters();
    // First pass plus the final re-enumeration; still bounded by the entry budget.
    assert_eq!(after_scan.names_listed - after_read.names_listed, 4_000);
    assert!(
        after_scan.entry_probes - after_read.entry_probes <= 4_000 + 32,
        "{after_scan:?}"
    );
    assert_eq!(
        after_scan.bytes_read, after_read.bytes_read,
        "scans never read file bytes"
    );
}
