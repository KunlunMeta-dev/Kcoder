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
