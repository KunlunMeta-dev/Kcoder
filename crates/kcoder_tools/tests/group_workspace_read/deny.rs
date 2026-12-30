//! Denied subtrees and leaves: names, bound identities, later creation, unsafe rules,
//! out-of-scope rules and hard-link aliases.
use super::support::*;
use kcoder_tools::group_chat::workspace_read::{
    DeniedPathSummary, DenyRejection, ReadControl, WorkspaceEntryKind, WorkspaceReadCapability,
    WorkspaceReadError,
};
use std::fs;
use std::os::unix::fs::{PermissionsExt, symlink};
use std::path::PathBuf;

const DENIED: WorkspaceReadError = WorkspaceReadError::Denied;

#[test]
fn denied_subtree_and_direct_leaf_are_refused_for_every_operation() {
    let fixture = Fixture::new();
    let before = fixture.state();
    let absolute = fixture.path("private.txt").display().to_string();
    let capability = fixture.open(&["secret", &absolute]);
    assert_eq!(
        capability.denied_summary(),
        DeniedPathSummary {
            in_scope_bound: 2,
            ..DeniedPathSummary::default()
        }
    );
    for path in ["secret/key.txt", "private.txt", "./secret/key.txt"] {
        assert_eq!(read(&capability, path).unwrap_err(), DENIED, "{path}");
    }
    for path in ["secret", "secret/key.txt", "private.txt"] {
        assert_eq!(
            capability
                .entry_identity(&rel(path), &mut ReadControl::new())
                .unwrap_err(),
            DENIED
        );
    }
    assert_eq!(scan(&capability, "secret").unwrap_err(), DENIED);
    let listed = scan(&capability, "").unwrap();
    assert!(
        !names(&listed)
            .iter()
            .any(|name| name.contains("secret") || name.contains("private"))
    );
    assert_eq!(listed.denied_omitted(), 2);
    assert_eq!(fixture.state(), before);
}

#[test]
fn renamed_denied_targets_stay_denied_by_identity() {
    let fixture = Fixture::new();
    let capability = fixture.open(&["secret", "private.txt"]);
    fs::rename(fixture.path("secret"), fixture.path("public")).unwrap();
    fs::rename(fixture.path("private.txt"), fixture.path("src/renamed.txt")).unwrap();
    assert_eq!(read(&capability, "public/key.txt").unwrap_err(), DENIED);
    assert_eq!(read(&capability, "src/renamed.txt").unwrap_err(), DENIED);
    let listed = scan(&capability, "").unwrap();
    assert!(
        !names(&listed)
            .iter()
            .any(|name| name.starts_with("public") || name.ends_with("renamed.txt"))
    );
    // The original names stay denied for new objects too.
    fs::create_dir(fixture.path("secret")).unwrap();
    write(&fixture.path("secret/new.txt"), b"new");
    assert_eq!(read(&capability, "secret/new.txt").unwrap_err(), DENIED);
}

#[test]
fn missing_denied_paths_created_later_are_denied() {
    let fixture = Fixture::new();
    let capability = fixture.open(&["later", "src/future/deep", "late.txt"]);
    assert_eq!(capability.denied_summary().in_scope_missing, 3);
    fs::create_dir_all(fixture.path("later/inner")).unwrap();
    write(&fixture.path("later/inner/x.txt"), b"x");
    fs::create_dir_all(fixture.path("src/future/deep")).unwrap();
    write(&fixture.path("src/future/deep/y.txt"), b"y");
    write(&fixture.path("late.txt"), b"z");
    assert_eq!(read(&capability, "later/inner/x.txt").unwrap_err(), DENIED);
    assert_eq!(
        read(&capability, "src/future/deep/y.txt").unwrap_err(),
        DENIED
    );
    assert_eq!(read(&capability, "late.txt").unwrap_err(), DENIED);
    let listed = scan(&capability, "").unwrap();
    let listed = names(&listed);
    assert!(listed.contains(&"src/future".to_string()));
    assert!(
        !listed
            .iter()
            .any(|name| name.starts_with("later") || name.contains("deep/") || name == "late.txt")
    );
    // Once an operation resolved a later target, renaming it does not escape the rule.
    fs::rename(fixture.path("later"), fixture.path("moved")).unwrap();
    assert_eq!(read(&capability, "moved/inner/x.txt").unwrap_err(), DENIED);
    // A target created and renamed before any operation resolved it was never at the
    // denied name when observed; it is ordinary content at its new name.
    let fresh = fixture.open(&["later"]);
    fs::create_dir(fixture.path("later")).unwrap();
    write(&fixture.path("later/z.txt"), b"z");
    fs::rename(fixture.path("later"), fixture.path("elsewhere")).unwrap();
    assert!(read(&fresh, "elsewhere/z.txt").is_ok());
}

#[test]
fn unsafe_or_non_canonical_in_scope_rules_fail_closed_at_construction() {
    let fixture = Fixture::new();
    symlink(&fixture.outside, fixture.path("link-dir")).unwrap();
    symlink(fixture.path("secret/key.txt"), fixture.path("link-leaf")).unwrap();
    let reject = |denied: &[&str], index, reason| {
        assert_eq!(
            fixture.try_open(denied).unwrap_err(),
            WorkspaceReadError::InvalidDeniedPath { index, reason },
            "{denied:?}"
        );
    };
    reject(&["secret", "link-dir"], 1, DenyRejection::UnsafeComponent);
    reject(
        &["link-dir/sentinel.txt"],
        0,
        DenyRejection::UnsafeComponent,
    );
    reject(&["link-leaf"], 0, DenyRejection::UnsafeComponent);
    reject(&["~/.ssh"], 0, DenyRejection::HomeExpansion);
    reject(&["~"], 0, DenyRejection::HomeExpansion);
    reject(&["../outside"], 0, DenyRejection::NotCanonical);
    reject(&["src/../secret"], 0, DenyRejection::NotCanonical);
    reject(&[""], 0, DenyRejection::Empty);
    reject(&["."], 0, DenyRejection::CoversWorkspaceRoot);
    let root = fixture.root.display().to_string();
    let base = fixture.base.display().to_string();
    reject(&[&root], 0, DenyRejection::CoversWorkspaceRoot);
    reject(&[&base], 0, DenyRejection::CoversWorkspaceRoot);
    reject(&["/"], 0, DenyRejection::CoversWorkspaceRoot);
    let dotted = format!("{root}/./secret");
    reject(&[&dotted], 0, DenyRejection::NotCanonical);
    let too_many: Vec<PathBuf> = (0..65)
        .map(|index| PathBuf::from(format!("d{index}")))
        .collect();
    assert_eq!(
        WorkspaceReadCapability::open(&fixture.root, &too_many).unwrap_err(),
        WorkspaceReadError::TooManyDeniedPaths
    );
}

#[test]
fn rules_that_become_unsafe_after_construction_fail_every_operation_closed() {
    let fixture = Fixture::new();
    let capability = fixture.open(&["later"]);
    assert!(read(&capability, "README.md").is_ok());
    symlink(&fixture.outside, fixture.path("later")).unwrap();
    assert_eq!(
        read(&capability, "README.md").unwrap_err(),
        WorkspaceReadError::DenyRuleUnverifiable
    );
    assert_eq!(
        scan(&capability, "").unwrap_err(),
        WorkspaceReadError::DenyRuleUnverifiable
    );
    fs::remove_file(fixture.path("later")).unwrap();
    assert!(read(&capability, "README.md").is_ok());
}

#[test]
fn unopenable_in_scope_rules_are_never_silently_dropped() {
    let fixture = Fixture::new();
    fs::create_dir_all(fixture.path("locked/inner")).unwrap();
    write(&fixture.path("locked/inner/key.txt"), b"locked");
    fs::set_permissions(fixture.path("locked"), fs::Permissions::from_mode(0o000)).unwrap();
    let result = fixture.try_open(&["locked/inner"]);
    if is_root() {
        // Root bypasses DAC, so the rule binds; this branch is not the permission proof.
        let capability = result.unwrap();
        assert_eq!(capability.denied_summary().in_scope_bound, 1);
        assert_eq!(
            read(&capability, "locked/inner/key.txt").unwrap_err(),
            DENIED
        );
        eprintln!("unopenable_in_scope_rules: ran as root; ordinary-UID branch not exercised");
    } else {
        assert_eq!(
            result.unwrap_err(),
            WorkspaceReadError::InvalidDeniedPath {
                index: 0,
                reason: DenyRejection::Unopenable
            }
        );
        // The capability itself also cannot read below the locked directory.
        let capability = fixture.open(&[]);
        assert_eq!(
            read(&capability, "locked/inner/key.txt").unwrap_err(),
            WorkspaceReadError::PermissionDenied
        );
    }
    fs::set_permissions(fixture.path("locked"), fs::Permissions::from_mode(0o755)).unwrap();
}

#[test]
fn out_of_scope_rules_grant_nothing_and_bind_aliases_into_the_workspace() {
    let fixture = Fixture::new();
    symlink(fixture.path("src/nested"), fixture.outside.join("alias")).unwrap();
    let alias = fixture.outside.join("alias").display().to_string();
    let existing = fixture.outside.join("sentinel.txt").display().to_string();
    let missing = fixture.base.join("absent/x").display().to_string();
    let capability = fixture.open(&[&alias, &existing, &missing]);
    assert_eq!(
        capability.denied_summary(),
        DeniedPathSummary {
            out_of_scope_bound: 2,
            out_of_scope_unresolved: 1,
            ..DeniedPathSummary::default()
        }
    );
    // The outside link's target is inside the workspace and is refused there.
    assert_eq!(
        read(&capability, "src/nested/deep.txt").unwrap_err(),
        DENIED
    );
    assert!(read(&capability, "src/lib.rs").is_ok());
    assert!(!fixture.base.join("absent").exists());
}

#[test]
fn hard_linked_leaves_are_refused_including_aliases_of_outside_and_denied_files() {
    let fixture = Fixture::new();
    fs::hard_link(
        fixture.outside.join("sentinel.txt"),
        fixture.path("hard-outside"),
    )
    .unwrap();
    fs::hard_link(
        fixture.path("secret/key.txt"),
        fixture.path("src/hard-secret"),
    )
    .unwrap();
    let capability = fixture.open(&["secret"]);
    for path in ["hard-outside", "src/hard-secret"] {
        let error = read(&capability, path).unwrap_err();
        assert!(
            matches!(
                error,
                WorkspaceReadError::MultiplyLinked | WorkspaceReadError::Denied
            ),
            "{path}: {error:?}"
        );
    }
    let listed = scan(&capability, "").unwrap();
    let hard = listed
        .entries()
        .iter()
        .find(|entry| entry.path == rel("hard-outside"))
        .unwrap();
    assert_eq!(hard.kind, WorkspaceEntryKind::MultiplyLinkedFile);
    assert_eq!(hard.len, None);
}
