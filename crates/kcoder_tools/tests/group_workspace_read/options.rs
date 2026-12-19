//! `ScanOptions` pruning and verified file modification metadata.
use super::support::*;
use kcoder_tools::group_chat::workspace_read::{
    LimitRejection, MAX_WORKSPACE_SCAN_PRUNED_NAMES, ReadControl, ScanCompletion, ScanOptions,
    WorkspaceEntryKind, WorkspaceReadError,
};
use std::os::unix::fs::MetadataExt;

#[test]
fn default_options_scan_exactly_like_scan() {
    let fixture = Fixture::new();
    let capability = fixture.open(&[]);
    let plain = scan(&capability, "").unwrap();
    let optioned = capability
        .scan_with_options(
            &rel(""),
            scan_limits(),
            &ScanOptions::new(),
            &mut ReadControl::new(),
        )
        .unwrap();
    assert_eq!(plain.entries(), optioned.entries());
    assert_eq!(optioned.pruned(), 0);
}

#[test]
fn pruned_directories_are_published_but_never_listed() {
    let fixture = Fixture::new();
    for index in 0..200 {
        write(&fixture.path(&format!("src/nested/gen{index}.txt")), b"x");
    }
    let capability = fixture.open(&["secret"]);
    let options = ScanOptions::new()
        .prune_directory_names(["nested"])
        .unwrap();
    let before = capability.counters();
    let result = capability
        .scan_with_options(&rel(""), scan_limits(), &options, &mut ReadControl::new())
        .unwrap();
    let listed = capability.counters().names_listed - before.names_listed;
    assert_eq!(result.completion(), ScanCompletion::Complete);
    assert_eq!(result.pruned(), 1);
    let names = names(&result);
    assert!(names.contains(&"src/nested".to_string()), "{names:?}");
    assert!(
        !names.iter().any(|name| name.starts_with("src/nested/")),
        "{names:?}"
    );
    // Denied rules still take precedence over options.
    assert!(
        !names.iter().any(|name| name.starts_with("secret")),
        "{names:?}"
    );
    // Root (4 names) and src (2 names), each listed twice by final verification.
    assert!(listed <= 12, "pruned children were listed: {listed}");
}

#[test]
fn the_start_directory_itself_is_never_pruned() {
    let fixture = Fixture::new();
    let capability = fixture.open(&[]);
    let options = ScanOptions::new()
        .prune_directory_names(["nested"])
        .unwrap();
    let result = capability
        .scan_with_options(
            &rel("src/nested"),
            scan_limits(),
            &options,
            &mut ReadControl::new(),
        )
        .unwrap();
    assert_eq!(names(&result), vec!["src/nested/deep.txt".to_string()]);
}

#[test]
fn invalid_or_excessive_pruned_names_are_refused() {
    let invalid = WorkspaceReadError::InvalidLimits(LimitRejection::PrunedNames);
    for name in [
        "", ".", "..", "a\0b", "a/b", "/tmp", "/", "a/./b", "a/../b", "a/", "a//", "./a", "../a",
        "//a",
    ] {
        assert_eq!(
            ScanOptions::new()
                .prune_directory_names([name])
                .unwrap_err(),
            invalid,
            "{name:?}"
        );
    }
    let names = (0..=MAX_WORKSPACE_SCAN_PRUNED_NAMES).map(|index| format!("n{index}"));
    assert_eq!(
        ScanOptions::new().prune_directory_names(names).unwrap_err(),
        invalid
    );
    let repeated = std::iter::repeat_n("same", MAX_WORKSPACE_SCAN_PRUNED_NAMES + 5);
    assert!(ScanOptions::new().prune_directory_names(repeated).is_ok());
}

#[test]
fn valid_native_single_names_including_non_utf8_still_prune() {
    use std::os::unix::ffi::OsStrExt;
    let fixture = Fixture::new();
    let name = std::ffi::OsStr::from_bytes(b"gen\xff");
    std::fs::create_dir(fixture.path("src").join(name)).unwrap();
    write(&fixture.path("src").join(name).join("child.txt"), b"x");
    let capability = fixture.open(&[]);
    let options = ScanOptions::new()
        .prune_directory_names([name, std::ffi::OsStr::new("nested"), name])
        .unwrap();
    let result = capability
        .scan_with_options(
            &rel("src"),
            scan_limits(),
            &options,
            &mut ReadControl::new(),
        )
        .unwrap();
    assert_eq!(result.pruned(), 2);
    assert!(
        result
            .entries()
            .iter()
            .all(|entry| entry.path.components().len() == 2),
        "no child of a pruned directory is published: {:?}",
        names(&result)
    );
    // Exactly the limit of distinct names is accepted.
    let names = (0..MAX_WORKSPACE_SCAN_PRUNED_NAMES).map(|index| format!("n{index}"));
    assert!(ScanOptions::new().prune_directory_names(names).is_ok());
}

#[test]
fn file_entries_carry_their_verified_modification_time() {
    let fixture = Fixture::new();
    let capability = fixture.open(&[]);
    let result = scan(&capability, "src").unwrap();
    for entry in result.entries() {
        match entry.kind {
            WorkspaceEntryKind::File => {
                let metadata =
                    std::fs::symlink_metadata(fixture.path(&entry.path.to_string())).unwrap();
                assert_eq!(
                    entry.modified,
                    Some((metadata.mtime(), metadata.mtime_nsec()))
                );
            }
            _ => assert_eq!(entry.modified, None),
        }
    }
}
