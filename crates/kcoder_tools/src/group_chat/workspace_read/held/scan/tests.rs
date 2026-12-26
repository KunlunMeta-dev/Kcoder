//! Unit-only mutation hook between the final re-probe pass and the publication
//! reconcile, a window the public observer cannot reach by design. The hook exists only
//! under `cfg(test)`; production scans have no such call.
use crate::group_chat::workspace_read::{
    ReadControl, ScanLimits, WorkspaceReadCapability, WorkspaceReadError, WorkspaceRelativePath,
};
use std::cell::RefCell;
use std::fs;
use std::path::Path;

thread_local! {
    static AFTER_FINAL_PASS: RefCell<Option<Box<dyn FnOnce()>>> = const { RefCell::new(None) };
}

/// Called by `scan` after every listed directory was re-verified.
pub(super) fn after_final_pass() {
    if let Some(hook) = AFTER_FINAL_PASS.with(|slot| slot.borrow_mut().take()) {
        hook();
    }
}

fn scan_with_hook(
    capability: &WorkspaceReadCapability,
    hook: impl FnOnce() + 'static,
) -> Result<usize, WorkspaceReadError> {
    AFTER_FINAL_PASS.with(|slot| *slot.borrow_mut() = Some(Box::new(hook)));
    let result = capability.scan(
        &WorkspaceRelativePath::root(),
        ScanLimits::new(100, 8).unwrap(),
        &mut ReadControl::new(),
    );
    assert!(
        AFTER_FINAL_PASS.with(|slot| slot.borrow().is_none()),
        "hook not reached"
    );
    result.map(|scan| scan.entries().len())
}

fn fixture() -> (
    tempfile::TempDir,
    std::path::PathBuf,
    WorkspaceReadCapability,
) {
    let base = tempfile::tempdir().unwrap();
    let root = fs::canonicalize(base.path()).unwrap().join("ws");
    fs::create_dir_all(root.join("src")).unwrap();
    fs::write(root.join("src/lib.rs"), b"lib").unwrap();
    let capability = WorkspaceReadCapability::open(&root, &[Path::new("late").into()]).unwrap();
    (base, root, capability)
}

#[test]
fn a_published_directory_becoming_the_deny_target_after_the_final_pass_is_refused() {
    let (_base, root, capability) = fixture();
    assert_eq!(scan_with_hook(&capability, || {}), Ok(2));
    let source = root.join("src");
    let target = root.join("late");
    let error = scan_with_hook(&capability, move || fs::rename(source, target).unwrap());
    assert_eq!(error, Err(WorkspaceReadError::Denied));
}

#[test]
fn a_deny_rule_turning_unsafe_after_the_final_pass_fails_closed() {
    let (base, root, capability) = fixture();
    let outside = base.path().join("outside");
    fs::create_dir(&outside).unwrap();
    let link = root.join("late");
    let error = scan_with_hook(&capability, move || {
        std::os::unix::fs::symlink(outside, link).unwrap()
    });
    assert_eq!(error, Err(WorkspaceReadError::DenyRuleUnverifiable));
}

#[test]
fn a_root_replaced_after_the_final_pass_is_refused() {
    let (base, root, capability) = fixture();
    let moved = base.path().join("moved");
    let error = scan_with_hook(&capability, move || {
        fs::rename(&root, moved).unwrap();
        fs::create_dir(&root).unwrap();
    });
    assert_eq!(error, Err(WorkspaceReadError::RootChanged));
}
