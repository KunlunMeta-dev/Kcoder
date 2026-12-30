use super::*;
use crate::app_server::session_messages::{
    router_authority::NativePeerRouterAuthority, service::PeerMessageService,
};
use kcoder_app_protocol::RetentionParentLaunchV1;
use kcoder_config::ConfigPaths;
use std::path::Path;

fn capture(profile: &Path) -> Result<NativePeerRouterAuthority> {
    NativePeerRouterAuthority::capture(
        &RetentionParentLaunchV1::LocalOs,
        profile,
        profile,
        profile,
        true,
    )?
    .context("missing startup authority")
}

#[test]
fn first_capture_waits_for_owner_publication_without_replacing_the_namespace() -> Result<()> {
    let (root, _parent, store) = owned();
    let profile = root.path().join("profile");
    let header = profile.join("peer-router-v1").join(HEADER);
    let staged = header.with_extension("publishing");
    let before = read(&store.directory, DATA, MAX_DATA_BYTES)?;
    let original = store.identity("workspace-a")?;
    drop(store);
    // Reproduce create_in after publishing the ledger, before the final
    // atomic rename of its owner record. No second capture is allowed.
    std::fs::rename(&header, &staged)?;
    let authority = std::thread::scope(|scope| {
        scope.spawn(move || {
            std::thread::sleep(Duration::from_millis(130));
            std::fs::rename(staged, header).unwrap();
        });
        capture(&profile)
    })?;
    let current = authority.store()?;
    assert_eq!(current.identity("workspace-a")?, original);
    assert_eq!(read(&current.directory, DATA, MAX_DATA_BYTES)?, before);
    Ok(())
}

#[test]
fn first_capture_waits_for_original_writer_but_ordinary_reads_keep_short_budget() -> Result<()> {
    let (root, _parent, store) = owned();
    let profile = root.path().join("profile");
    let (source, intent) = request(&store);
    let operation = store.prepare("startup-original", source, &intent)?;
    let before = read(&store.directory, DATA, MAX_DATA_BYTES)?;
    let held = store
        .directory
        .try_existing_portable_lock(
            OsStr::new(LOCK),
            &store.header.lock_identity,
            PrivateLeaseMode::Exclusive,
        )?
        .context("writer lock")?;
    assert_eq!(LOCK_WAIT, Duration::from_millis(50));
    let error = store.read_operation("startup-original").unwrap_err();
    assert!(error.to_string().contains("peer_router_busy"));
    assert_eq!(read(&store.directory, DATA, MAX_DATA_BYTES)?, before);
    let authority = std::thread::scope(|scope| {
        scope.spawn(move || {
            std::thread::sleep(Duration::from_millis(180));
            drop(held);
        });
        capture(&profile)
    })?;
    let current = authority.store()?;
    assert_eq!(current.read_operation("startup-original")?, Some(operation));
    assert_eq!(read(&current.directory, DATA, MAX_DATA_BYTES)?, before);
    Ok(())
}

#[test]
fn existing_workspace_mailbox_starts_while_another_router_reader_is_live() -> Result<()> {
    let (root, _parent, store) = owned();
    let profile = root.path().join("profile");
    let paths = ConfigPaths::with_config_dir_and_executable_dir(&profile, profile.clone(), None);
    let first = PeerMessageService::capture(paths.clone(), profile.clone(), None)?;
    let original = first.mailbox()?.namespace_identity()?;
    drop(first);
    let before = read(&store.directory, DATA, MAX_DATA_BYTES)?;
    // Hold the shared lease until the second opener has finished. Waiting
    // longer for an unnecessary exclusive lease cannot make this pass.
    let held = store
        .directory
        .try_existing_portable_lock(
            OsStr::new(LOCK),
            &store.header.lock_identity,
            PrivateLeaseMode::Shared,
        )?
        .context("reader lock")?;
    let second = PeerMessageService::capture(paths, profile, None)?;
    assert_eq!(second.mailbox()?.namespace_identity()?, original);
    assert_eq!(read(&store.directory, DATA, MAX_DATA_BYTES)?, before);
    drop(held);
    Ok(())
}

#[test]
fn failed_capture_keeps_invalid_owner_and_original_ledger_untouched() -> Result<()> {
    let (root, _parent, store) = owned();
    let profile = root.path().join("profile");
    let (source, intent) = request(&store);
    store.prepare("startup-original", source, &intent)?;
    let before = read(&store.directory, DATA, MAX_DATA_BYTES)?;
    let invalid = b"{";
    store
        .directory
        .atomic_replace(OsStr::new(HEADER), invalid)?;
    assert!(capture(&profile).is_err());
    assert_eq!(read(&store.directory, HEADER, 8192)?, invalid);
    assert_eq!(read(&store.directory, DATA, MAX_DATA_BYTES)?, before);
    Ok(())
}
