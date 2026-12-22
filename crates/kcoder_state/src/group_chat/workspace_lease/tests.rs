use super::*;

#[test]
fn rooms_share_a_workspace_guard_but_cannot_substitute_another_workspace() {
    let root = tempfile::tempdir().unwrap();
    let profile = PrivateDirectory::open_or_create(&root.path().join("profile")).unwrap();
    let first = root.path().join("workspace-one");
    let second = root.path().join("workspace-two");
    std::fs::create_dir(&first).unwrap();
    std::fs::create_dir(&second).unwrap();

    let owner = GroupWorkspaceLease::acquire(&profile, &first)
        .unwrap()
        .unwrap();
    assert!(owner.verify_workspace(&second).is_err());
    assert!(
        GroupWorkspaceLease::acquire(&profile, &first)
            .unwrap()
            .is_some()
    );
    let peer = GroupWorkspaceLease::acquire(&profile, &second)
        .unwrap()
        .unwrap();
    peer.verify_workspace(&second).unwrap();
    drop(owner);
    assert!(
        GroupWorkspaceLease::acquire(&profile, &first)
            .unwrap()
            .is_some()
    );
}

#[test]
fn concurrent_first_rooms_share_the_original_workspace_binding() {
    let root = tempfile::tempdir().unwrap();
    let profile = PrivateDirectory::open_or_create(&root.path().join("profile")).unwrap();
    let workspace = root.path().join("workspace");
    std::fs::create_dir(&workspace).unwrap();
    let start = std::sync::Barrier::new(4);
    std::thread::scope(|scope| {
        let workers: Vec<_> = (0..4)
            .map(|_| {
                scope.spawn(|| {
                    start.wait();
                    GroupWorkspaceLease::acquire(&profile, &workspace)
                        .unwrap()
                        .unwrap()
                })
            })
            .collect();
        let guards: Vec<_> = workers
            .into_iter()
            .map(|worker| worker.join().unwrap())
            .collect();
        for guard in &guards {
            guard.verify_workspace(&workspace).unwrap();
            assert_eq!(guard.binding_identity, guards[0].binding_identity);
        }
    });
}

#[test]
fn a_room_opened_when_the_first_binding_becomes_visible_shares_its_identity() {
    let root = tempfile::tempdir().unwrap();
    let profile_path = root.path().join("profile");
    let profile = PrivateDirectory::open_or_create(&profile_path).unwrap();
    let workspace = root.path().join("workspace");
    std::fs::create_dir(&workspace).unwrap();
    let workspace_identity = PrivateDirectory::open_existing(&workspace)
        .unwrap()
        .directory_identity()
        .unwrap();
    let key = format!("{:x}", Sha256::digest(workspace_identity.as_bytes()));
    let fresh_binding = profile_path
        .join(RUNTIME_DIRECTORY)
        .join(format!("{key}.json"));

    std::thread::scope(|scope| {
        let creator = scope.spawn(|| {
            GroupWorkspaceLease::acquire(&profile, &workspace)
                .unwrap()
                .unwrap()
        });
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
        while !fresh_binding.is_file() {
            assert!(
                std::time::Instant::now() < deadline,
                "the first room did not publish a binding"
            );
            std::thread::yield_now();
        }
        let peer = GroupWorkspaceLease::acquire(&profile, &workspace)
            .unwrap()
            .unwrap();
        let creator = creator.join().unwrap();
        assert_eq!(peer.binding_identity, creator.binding_identity);
        assert_eq!(peer.lease.identity(), creator.lease.identity());
        peer.verify_workspace(&workspace).unwrap();
        creator.verify_workspace(&workspace).unwrap();
    });
}

#[test]
fn reopening_an_original_workspace_binding_preserves_its_files_without_writes() {
    let root = tempfile::tempdir().unwrap();
    let profile_path = root.path().join("profile");
    let profile = PrivateDirectory::open_or_create(&profile_path).unwrap();
    let workspace = root.path().join("workspace");
    std::fs::create_dir(&workspace).unwrap();
    let original = GroupWorkspaceLease::acquire(&profile, &workspace)
        .unwrap()
        .unwrap();
    let entries = || {
        let directory = profile_path.join(RUNTIME_DIRECTORY);
        let mut entries: Vec<_> = std::fs::read_dir(&directory)
            .unwrap()
            .map(|entry| {
                let entry = entry.unwrap();
                (
                    entry.file_name(),
                    kcoder_config::NativeEntryFacts::of_path_no_follow(&entry.path()).unwrap(),
                )
            })
            .collect();
        entries.sort_by(|a, b| a.0.cmp(&b.0));
        entries
    };
    let before = entries();
    assert_eq!(before.len(), 2);
    for _ in 0..8 {
        let peer = GroupWorkspaceLease::acquire(&profile, &workspace)
            .unwrap()
            .unwrap();
        assert_eq!(peer.binding_identity, original.binding_identity);
        peer.verify_workspace(&workspace).unwrap();
    }
    assert_eq!(entries(), before);
}

#[cfg(unix)]
#[test]
fn external_workspace_binding_links_are_rejected_without_rewriting_the_original() {
    let root = tempfile::tempdir().unwrap();
    let profile_path = root.path().join("profile");
    let profile = PrivateDirectory::open_or_create(&profile_path).unwrap();
    let workspace = root.path().join("workspace");
    std::fs::create_dir(&workspace).unwrap();
    let owner = GroupWorkspaceLease::acquire(&profile, &workspace)
        .unwrap()
        .unwrap();
    let binding = profile_path
        .join(RUNTIME_DIRECTORY)
        .join(&owner.binding_name);
    let original = std::fs::read(&binding).unwrap();
    let alias = root.path().join("external-hard-link");
    std::fs::hard_link(&binding, &alias).unwrap();
    assert!(owner.verify_workspace(&workspace).is_err());
    let error = GroupWorkspaceLease::acquire(&profile, &workspace)
        .err()
        .unwrap();
    assert_eq!(error.to_string(), "file has multiple links");
    assert_eq!(std::fs::read(&binding).unwrap(), original);
    assert_eq!(std::fs::read(&alias).unwrap(), original);

    std::fs::remove_file(&alias).unwrap();
    let preserved = binding.with_extension("preserved");
    std::fs::rename(&binding, &preserved).unwrap();
    std::os::unix::fs::symlink(&preserved, &binding).unwrap();
    assert!(owner.verify_workspace(&workspace).is_err());
    assert!(GroupWorkspaceLease::acquire(&profile, &workspace).is_err());
    assert!(std::fs::symlink_metadata(&binding).unwrap().is_symlink());
    assert_eq!(std::fs::read(&preserved).unwrap(), original);
}

#[test]
fn replacing_a_bound_workspace_lock_cannot_create_a_second_owner() {
    let root = tempfile::tempdir().unwrap();
    let profile_path = root.path().join("profile");
    let profile = PrivateDirectory::open_or_create(&profile_path).unwrap();
    let workspace = root.path().join("workspace");
    std::fs::create_dir(&workspace).unwrap();
    let owner = GroupWorkspaceLease::acquire(&profile, &workspace)
        .unwrap()
        .unwrap();
    let lock = profile_path.join(RUNTIME_DIRECTORY).join(&owner.lease_name);
    std::fs::rename(&lock, lock.with_extension("preserved")).unwrap();
    let directory = PrivateDirectory::open_existing(lock.parent().unwrap()).unwrap();
    directory
        .open_read_write_file(&owner.lease_name, true)
        .unwrap();
    assert!(owner.verify_workspace(&workspace).is_err());
    assert!(GroupWorkspaceLease::acquire(&profile, &workspace).is_err());
    assert!(lock.with_extension("preserved").is_file());
}
