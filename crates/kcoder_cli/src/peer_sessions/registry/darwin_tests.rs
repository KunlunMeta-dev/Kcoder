//! Exercise the Darwin staged, no-replace branch on both native Darwin and
//! Linux (where production continues to use anonymous file publication).
use super::*;
use kcoder_config::PrivateDirectory;
use std::{cell::Cell, ffi::OsStr, os::unix::fs::MetadataExt};

fn registry() -> Result<(
    tempfile::TempDir,
    Arc<PeerMessageService>,
    PrivateDirectory,
    Vec<u8>,
)> {
    let root = tempfile::tempdir()?;
    // Darwin's default temporary path can itself start with a symlink.
    let base = root.path().canonicalize()?;
    let workspace = base.join("workspace");
    let profile = base.join("profile");
    std::fs::create_dir(&workspace)?;
    PrivateDirectory::open_or_create(&profile)?.atomic_replace(
        OsStr::new("settings.json"),
        br#"{"cross_session_messages":{"enabled":true,"wake_idle":false}}"#,
    )?;
    let service = PeerMessageService::capture(
        kcoder_config::ConfigPaths::with_config_dir_and_executable_dir(&workspace, profile, None),
        workspace,
        None,
    )?;
    let dir = service.live_registry(true)?.context("owned registry")?;
    let bytes = serde_json::to_vec(&Locator {
        version: 1,
        address: service.address("darwin-worker")?,
    })?;
    Ok((root, service, dir, bytes))
}

#[test]
fn darwin_locator_is_claimed_before_visibility_and_ignored_after_close() -> Result<()> {
    let (_root, service, dir, bytes) = registry()?;
    let name = OsStr::new("darwin-worker.claim.json");
    let checks = Cell::new(0);
    let entry = darwin::publish(&dir, name, &bytes, || {
        checks.set(checks.get() + 1);
        if checks.get() == 1 {
            assert!(
                dir.entry_metadata(name).is_err(),
                "no final name before the claim"
            );
            assert!(live_candidates(&service)?.is_empty());
        }
        Ok(())
    })?;
    assert!(checks.get() >= 2);
    assert_eq!(entry.metadata()?.mode() & 0o777, 0o600);
    assert_eq!(entry.metadata()?.nlink(), 1);
    drop(entry.try_clone()?);
    let reader = dir.open_single_link_regular_file(name)?;
    let blocked = fs2::FileExt::try_lock_shared(&reader)
        .expect_err("publisher must retain the original exclusive claim");
    assert!(
        blocked.kind() == std::io::ErrorKind::WouldBlock
            || blocked.raw_os_error() == fs2::lock_contended_error().raw_os_error()
    );
    assert_eq!(
        live_candidates(&service)?,
        vec![service.address("darwin-worker")?]
    );
    drop(entry);
    assert!(live_candidates(&service)?.is_empty());
    Ok(())
}

#[test]
fn darwin_locator_never_overwrites_or_removes_a_different_file() -> Result<()> {
    let (_root, service, dir, bytes) = registry()?;
    let name = OsStr::new("darwin-worker.cleanup.json");
    let entry = darwin::publish(&dir, name, &bytes, || Ok(()))?;
    assert!(darwin::publish(&dir, name, &bytes, || Ok(())).is_err());
    assert_eq!(live_candidates(&service)?.len(), 1);
    dir.rename_no_replace(name, OsStr::new("moved"))?;
    dir.atomic_replace(name, b"unrelated")?;
    assert!(darwin::remove(&dir, name, &entry).is_err());
    let mut observed = Vec::new();
    dir.open_single_link_regular_file(name)?
        .read_to_end(&mut observed)?;
    assert_eq!(observed, b"unrelated");
    assert!(dir.entry_metadata(OsStr::new("moved")).is_ok());
    Ok(())
}

#[test]
fn darwin_locator_cleans_only_the_claimed_leaf_and_rejects_aliases() -> Result<()> {
    let (root, service, dir, bytes) = registry()?;
    let name = OsStr::new("darwin-worker.owned.json");
    let entry = darwin::publish(&dir, name, &bytes, || Ok(()))?;
    let path = root.path().join("profile/peer-live-v1").join(name);
    let other = root.path().join("alias");
    std::fs::hard_link(&path, &other)?;
    assert!(live_candidates(&service).is_err());
    assert!(darwin::remove(&dir, name, &entry).is_err());
    assert!(path.exists() && other.exists());
    std::fs::remove_file(other)?;
    darwin::remove(&dir, name, &entry)?;
    assert!(dir.entry_metadata(name).is_err());
    assert!(live_candidates(&service)?.is_empty());
    Ok(())
}

#[test]
fn darwin_locator_does_not_outlive_failed_owner_validation() -> Result<()> {
    let (_root, service, dir, bytes) = registry()?;
    let name = OsStr::new("darwin-worker.revoked.json");
    for stop in [1, 2] {
        let checks = Cell::new(0);
        assert!(
            darwin::publish(&dir, name, &bytes, || {
                checks.set(checks.get() + 1);
                ensure!(checks.get() != stop, "owned source revoked");
                Ok(())
            })
            .is_err()
        );
        assert!(dir.entry_metadata(name).is_err());
        assert!(live_candidates(&service)?.is_empty());
    }
    Ok(())
}
