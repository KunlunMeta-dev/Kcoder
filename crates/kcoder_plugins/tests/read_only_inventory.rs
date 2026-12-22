use base64::{Engine, engine::general_purpose::STANDARD};
use kcoder_config::PluginsSettings;
use kcoder_plugins::{PluginManager, PluginStore};
use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
    time::SystemTime,
};

type StoreFiles = BTreeMap<PathBuf, (SystemTime, Option<Vec<u8>>)>;
fn files_in(root: &Path) -> StoreFiles {
    fn visit(root: &Path, parent: &Path, files: &mut StoreFiles) {
        for entry in fs::read_dir(parent).unwrap() {
            let path = entry.unwrap().path();
            let metadata = fs::symlink_metadata(&path).unwrap();
            let value = (
                metadata.modified().unwrap(),
                metadata.is_file().then(|| fs::read(&path).unwrap()),
            );
            files.insert(path.strip_prefix(root).unwrap().to_path_buf(), value);
            if metadata.is_dir() {
                visit(root, &path, files);
            }
        }
    }
    let mut result = BTreeMap::new();
    visit(root, root, &mut result);
    result
}

#[test]
fn browsing_uninitialized_legacy_inventory_does_not_write_repeatedly() {
    let temp = tempfile::tempdir().unwrap();
    let profile = temp.path().join("profile");
    let workspace = temp.path().join("workspace");
    fs::create_dir(&profile).unwrap();
    fs::create_dir(&workspace).unwrap();
    let root = profile.join("plugin_store");
    let fixture = std::env::var_os("KCODER_WORKSPACE_ROOT")
        .map(|root| PathBuf::from(root).join("crates/kcoder_plugins"))
        .or_else(|| std::env::var_os("CARGO_MANIFEST_DIR").map(PathBuf::from))
        .expect("owned plugin fixture root")
        .join("tests/fixtures/plugins/agent-v1");
    let store = PluginStore::open(&root).unwrap();
    let plugin = store.install_local(&fixture, "local").unwrap();
    let data = store.data_root(&plugin.plugin_id).unwrap();

    // Old installed records could predate creation of their version lock.
    let lock = root
        .join("locks")
        .join(format!("version-{}.lock", plugin.operation_id));
    fs::remove_file(&lock).unwrap();
    drop(store);
    let manager =
        PluginManager::open_for_profile(&workspace, &profile, PluginsSettings::default()).unwrap();
    assert!(lock.is_file(), "legacy recovery prepares one version lock");
    assert!(!data.exists());

    let before = files_in(&root);
    let expected_icon = format!(
        "data:image/svg+xml;base64,{}",
        STANDARD.encode(fs::read(fixture.join("assets/logo.svg")).unwrap())
    );
    for _ in 0..3 {
        let inventory = manager.list(&workspace, false).unwrap();
        assert_eq!(inventory.plugins.len(), 1);
        assert_eq!(inventory.plugins[0].id, plugin.plugin_id.to_string());
        assert!(!data.exists());
        assert_eq!(
            manager
                .icon(&workspace, false, &plugin.plugin_id, false)
                .unwrap(),
            Some(expected_icon.clone())
        );
    }
    assert_eq!(files_in(&root), before);

    // Removal after initialization is corruption, not permission to repair a read.
    fs::remove_file(&lock).unwrap();
    assert!(manager.list(&workspace, false).is_err());
    assert!(!lock.exists());
    let state_lock = root.join("locks/state.lock");
    fs::remove_file(&state_lock).unwrap();
    assert!(manager.list(&workspace, false).is_err());
    assert!(!state_lock.exists());
}

#[test]
fn managed_project_icon_is_rechecked_after_trust_revocation() {
    use kcoder_config::{FolderTrustStore, PrivateDirectory};
    use kcoder_plugins::{
        InstallLimits, PluginCancellationToken, PluginProjectBinding, migration::package_revision,
    };

    let temp = tempfile::tempdir().unwrap();
    let profile = temp.path().join("profile");
    let workspace = temp.path().join("workspace");
    let source = temp.path().join("source");
    for directory in [&profile, &workspace, &source] {
        PrivateDirectory::open_or_create(directory).unwrap();
    }
    fs::create_dir(source.join(".codex-plugin")).unwrap();
    fs::write(
        source.join(".codex-plugin/plugin.json"),
        r#"{"name":"project-icon","version":"1.0.0","interface":{"logo":"./logo.svg"}}"#,
    )
    .unwrap();
    fs::write(
        source.join("logo.svg"),
        br#"<svg xmlns="http://www.w3.org/2000/svg"/>"#,
    )
    .unwrap();
    FolderTrustStore::load(&profile).trust(&workspace).unwrap();
    let binding = PluginProjectBinding::capture(&profile, &workspace).unwrap();
    let manager =
        PluginManager::open_for_profile(&workspace, &profile, PluginsSettings::default()).unwrap();
    let cancel = PluginCancellationToken::default();
    let revision = package_revision(&source, InstallLimits::default(), &cancel)
        .unwrap()
        .sha256;
    let id: kcoder_plugins::PluginId = "project-icon@migrated-project".parse().unwrap();
    manager
        .store()
        .install_migration_snapshot_for_project(
            &source,
            id.clone(),
            &uuid::Uuid::new_v4().simple().to_string(),
            &revision,
            &binding,
            &cancel,
        )
        .unwrap();
    let uri = manager.icon(&workspace, true, &id, false).unwrap().unwrap();
    assert!(uri.starts_with("data:image/svg+xml;base64,"));

    FolderTrustStore::load(&profile).revoke(&workspace).unwrap();
    assert!(
        manager
            .icon(&workspace, true, &id, false)
            .unwrap()
            .is_none(),
        "the old project-trusted hint cannot override the live trust store"
    );
    assert!(manager.list(&workspace, true).unwrap().plugins.is_empty());
    FolderTrustStore::load(&profile).trust(&workspace).unwrap();
    assert_eq!(
        manager.icon(&workspace, true, &id, false).unwrap(),
        Some(uri)
    );
    manager.store().uninstall(&id, false).unwrap();
    assert!(
        manager
            .icon(&workspace, true, &id, false)
            .unwrap()
            .is_none()
    );
}
