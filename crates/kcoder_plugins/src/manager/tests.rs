use super::*;
use crate::load_marketplace_manifest;
use tempfile::TempDir;

fn local_icon_fixture(root: &Path, name: &str) {
    std::fs::create_dir_all(root.join(".codex-plugin")).unwrap();
    std::fs::write(
        root.join(".codex-plugin/plugin.json"),
        serde_json::json!({
            "name":name,"version":"1.0.0","interface":{"logo":"./logo.svg"}
        })
        .to_string(),
    )
    .unwrap();
    std::fs::write(
        root.join("logo.svg"),
        r#"<svg xmlns="http://www.w3.org/2000/svg"/>"#,
    )
    .unwrap();
}

#[test]
fn managed_icon_observes_only_its_own_version() {
    let temp = TempDir::new().unwrap();
    let manager = PluginManager::open(&temp.path().join("plugin_store")).unwrap();
    let wanted = temp.path().join("wanted");
    let unrelated = temp.path().join("unrelated");
    local_icon_fixture(&wanted, "wanted");
    local_icon_fixture(&unrelated, "unrelated");
    let wanted = manager.store().install_local(&wanted, "local").unwrap();
    let unrelated = manager.store().install_local(&unrelated, "local").unwrap();
    let aside = temp.path().join("removed-unrelated");
    std::fs::rename(unrelated.root(manager.store().root()), aside).unwrap();
    let icon = manager
        .icon(temp.path(), false, &wanted.plugin_id, false)
        .unwrap()
        .unwrap();
    assert!(icon.starts_with("data:image/svg+xml;base64,"));
    assert!(
        manager
            .icon(temp.path(), false, &unrelated.plugin_id, false)
            .is_err()
    );
}

#[test]
fn browsing_does_not_collect_old_versions_or_prepare_runtime_data() {
    let temp = TempDir::new().unwrap();
    let store = PluginStore::open(&temp.path().join("plugin_store")).unwrap();
    let fixture = temp.path().join("source");
    local_icon_fixture(&fixture, "demo");
    let first = store.install_local(&fixture, "local").unwrap();
    let (_, leases) = store.snapshot_with_leases().unwrap();
    let current = store.install_local(&fixture, "local").unwrap();
    let retired = first.root(store.root());
    drop(leases);
    let manager = PluginManager::from_store(store);
    assert_eq!(manager.list(temp.path(), false).unwrap().plugins.len(), 1);
    assert!(
        manager
            .icon(temp.path(), false, &current.plugin_id, false)
            .unwrap()
            .is_some()
    );
    assert!(
        retired.is_dir(),
        "browsing must not collect the retired version"
    );
    assert_eq!(manager.store().cleanup_unused_versions().unwrap(), 1);
    assert!(!retired.exists());

    let source = std::env::var_os("KCODER_WORKSPACE_ROOT")
        .map(|root| PathBuf::from(root).join("crates/kcoder_plugins"))
        .or_else(|| std::env::var_os("CARGO_MANIFEST_DIR").map(PathBuf::from))
        .expect("owned plugin fixture root")
        .join("tests/fixtures/plugins/agent-v1");
    let agent = manager.store().install_local(&source, "local").unwrap();
    let data = manager.store().data_root(&agent.plugin_id).unwrap();
    assert!(!data.exists());
    let listed = manager.list(temp.path(), false).unwrap();
    assert!(
        listed
            .plugins
            .iter()
            .any(|plugin| plugin.id == agent.plugin_id.to_string())
    );
    assert!(
        !data.exists(),
        "inventory must not prepare plugin runtime data"
    );
}

#[test]
fn separate_cached_managers_observe_target_proxy_and_marketplace_changes() {
    let temp = TempDir::new().unwrap();
    let paths = ConfigPaths::with_config_dir(temp.path(), temp.path().join("profile"));
    let first = PluginManager::open_default_for_cwd_with_settings(
        temp.path(),
        paths.clone(),
        PluginsSettings::default(),
    )
    .unwrap();
    let second = PluginManager::open_default_for_cwd_with_settings(
        temp.path(),
        paths,
        PluginsSettings::default(),
    )
    .unwrap();
    first.set_download_proxy("http://127.0.0.1:7890").unwrap();
    assert_eq!(
        second
            .settings(temp.path())
            .unwrap()
            .installation
            .proxy_url
            .as_deref(),
        Some("http://127.0.0.1:7890")
    );
    let market = temp.path().join("market");
    write_marketplace(&market, "shared-market", "demo", "fixture");
    first.marketplace_add("shared-market", &market).unwrap();
    assert!(
        second
            .marketplace_list(temp.path(), true)
            .unwrap()
            .marketplaces
            .iter()
            .any(|item| item.id == "shared-market")
    );
    first.marketplace_remove("shared-market").unwrap();
    first.set_download_proxy("").unwrap();
    assert!(
        second
            .settings(temp.path())
            .unwrap()
            .installation
            .proxy_url
            .is_none()
    );
    assert!(
        !second
            .marketplace_list(temp.path(), true)
            .unwrap()
            .marketplaces
            .iter()
            .any(|item| item.id == "shared-market")
    );
}

#[test]
fn download_proxy_is_private_target_configuration_and_can_be_cleared() {
    let temp = TempDir::new().unwrap();
    let root = temp.path().join("profile/plugin_store");
    let manager = PluginManager::open(&root).unwrap();
    manager.set_download_proxy("http://127.0.0.1:7890").unwrap();
    assert_eq!(
        PluginManager::open(&root)
            .unwrap()
            .settings(temp.path())
            .unwrap()
            .installation
            .proxy_url
            .as_deref(),
        Some("http://127.0.0.1:7890")
    );
    assert!(
        manager
            .set_download_proxy("http://user:secret@host:7890")
            .is_err()
    );
    manager.set_download_proxy("").unwrap();
    assert!(
        PluginManager::open(&root)
            .unwrap()
            .settings(temp.path())
            .unwrap()
            .installation
            .proxy_url
            .is_none()
    );
}

#[test]
fn replacing_local_marketplace_with_git_is_atomic() {
    let temp = TempDir::new().unwrap();
    let first = temp.path().join("first");
    write_marketplace(&first, "replace-test", "first", "one");
    let upstream = temp.path().join("upstream");
    write_marketplace(&upstream, "replace-test", "second", "two");
    run_git(&upstream, &["init", "-q"]);
    run_git(&upstream, &["add", "."]);
    run_git(
        &upstream,
        &[
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.com",
            "commit",
            "-qm",
            "second",
        ],
    );
    let manager = PluginManager::open(&temp.path().join("profile/plugin_store")).unwrap();
    manager.marketplace_add("replace-test", &first).unwrap();
    manager
        .marketplace_replace_source(
            &format!("file://{}", upstream.display()),
            "replace-test",
            temp.path(),
            true,
            &crate::PluginCancellationToken::default(),
        )
        .unwrap();
    let result = manager.marketplace_list(temp.path(), true).unwrap();
    let market = result
        .marketplaces
        .iter()
        .find(|market| market.id == "replace-test")
        .unwrap();
    assert_eq!(market.plugins[0].plugin_id.plugin_name(), "second");
    assert!(market.source_url.is_some());
    let snapshots = std::fs::read_dir(manager.store.root().join("marketplaces"))
        .unwrap()
        .count();
    manager
        .marketplace_refresh(temp.path(), true, Some("replace-test"))
        .unwrap();
    assert_eq!(
        std::fs::read_dir(manager.store.root().join("marketplaces"))
            .unwrap()
            .count(),
        snapshots
    );
    assert!(
        manager
            .marketplace_replace_source(
                "/missing-source",
                "replace-test",
                temp.path(),
                true,
                &crate::PluginCancellationToken::default()
            )
            .is_err()
    );
    assert_eq!(
        manager
            .marketplace_list(temp.path(), true)
            .unwrap()
            .marketplaces
            .iter()
            .find(|m| m.id == "replace-test")
            .unwrap()
            .plugins[0]
            .plugin_id
            .plugin_name(),
        "second"
    );
}

#[test]
fn refreshing_git_marketplace_updates_and_retains_previous_on_failure() {
    let temp = TempDir::new().unwrap();
    let source = temp.path().join("upstream");
    let manifest = write_marketplace(&source, "refresh-test", "first", "one");
    run_git(&source, &["init", "-q"]);
    run_git(&source, &["add", "."]);
    run_git(
        &source,
        &[
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.com",
            "commit",
            "-qm",
            "first",
        ],
    );
    let manager = PluginManager::open(&temp.path().join("profile/plugin_store")).unwrap();
    manager
        .marketplace_add_git_with_cancellation(
            &format!("file://{}", source.display()),
            None,
            temp.path(),
            true,
            &crate::PluginCancellationToken::default(),
        )
        .unwrap();
    write_marketplace(&source, "refresh-test", "second", "two");
    run_git(&source, &["add", "."]);
    run_git(
        &source,
        &[
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.com",
            "commit",
            "-qm",
            "second",
        ],
    );
    let refreshed = manager
        .marketplace_refresh(temp.path(), true, Some("refresh-test"))
        .unwrap();
    assert!(refreshed.diagnostics.is_empty());
    assert_eq!(
        refreshed.marketplaces[0].plugins[0].plugin_id.plugin_name(),
        "second"
    );
    std::fs::write(manifest, "invalid JSON").unwrap();
    run_git(&source, &["add", "."]);
    run_git(
        &source,
        &[
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.com",
            "commit",
            "-qm",
            "broken",
        ],
    );
    let failed = manager
        .marketplace_refresh(temp.path(), true, Some("refresh-test"))
        .unwrap();
    assert_eq!(
        failed.marketplaces[0].plugins[0].plugin_id.plugin_name(),
        "second"
    );
    assert_eq!(failed.diagnostics[0].code, "marketplace_refresh_failed");
}

#[test]
fn explicit_skill_bundle_installs_without_mutating_its_source() {
    let temp = TempDir::new().unwrap();
    let root = temp.path().join("market");
    std::fs::create_dir_all(root.join(".claude-plugin")).unwrap();
    std::fs::create_dir_all(root.join("bundle/one")).unwrap();
    std::fs::write(
        root.join("bundle/one/SKILL.md"),
        "---\nname: one\ndescription: Fixture\n---\nFixture",
    )
    .unwrap();
    std::fs::write(root.join(".claude-plugin/marketplace.json"), r#"{"name":"bundles","plugins":[{"name":"bundle","source":"./bundle","strict":false,"skills":["./one"]},{"name":"unsupported","source":{"source":"unknown"}}]}"#).unwrap();
    let manager = PluginManager::open(&temp.path().join("profile/plugin_store")).unwrap();
    manager.marketplace_add("bundles", &root).unwrap();
    let list = manager.marketplace_list(temp.path(), true).unwrap();
    assert!(!list.diagnostics.is_empty());
    manager
        .install_from_marketplace(temp.path(), true, "bundles", "bundle")
        .unwrap();
    assert!(!root.join("bundle/.claude-plugin/plugin.json").exists());
}

#[test]
#[ignore = "requires explicit public repository network smoke URL"]
fn public_marketplace_network_smoke() {
    let source =
        std::env::var("KCODER_PLUGIN_NETWORK_SMOKE_URL").expect("explicit smoke URL required");
    let temp = TempDir::new().unwrap();
    let manager = PluginManager::open(&temp.path().join("profile/plugin_store")).unwrap();
    let id = manager
        .marketplace_add_git_with_cancellation(
            &source,
            None,
            temp.path(),
            true,
            &crate::PluginCancellationToken::default(),
        )
        .unwrap();
    let list = manager.marketplace_list(temp.path(), true).unwrap();
    let market = list
        .marketplaces
        .iter()
        .find(|market| market.id == id)
        .unwrap();
    assert!(!market.plugins.is_empty());
    let api_manifest = market.path.with_file_name("api_marketplace.json");
    if api_manifest.is_file() {
        let api_market = load_marketplace_manifest(&api_manifest).unwrap();
        assert!(!api_market.plugins.is_empty());
        println!(
            "API marketplace {}: {} entries, {} diagnostics",
            api_market.name,
            api_market.plugins.len(),
            api_market.diagnostics.len()
        );
    }
    if let Ok(names) = std::env::var("KCODER_PLUGIN_NETWORK_SMOKE_INSTALL") {
        for name in names.split(',').filter(|name| !name.is_empty()) {
            manager
                .install_from_marketplace(temp.path(), true, &id, name)
                .unwrap_or_else(|error| panic!("install {name}: {error:#}"));
            let inventory = manager.list(temp.path(), true).unwrap();
            let plugin = inventory
                .plugins
                .iter()
                .find(|plugin| plugin.id == format!("{name}@{id}"))
                .expect("installed plugin must be discoverable");
            println!(
                "Installed {name}: skills={}, MCP={}, hooks={}, compatibility={}",
                plugin.skill_roots.len(),
                plugin.mcp_server_names.len(),
                plugin.hook_matcher_count,
                serde_json::to_string(&plugin.compatibility).unwrap()
            );
            assert_eq!(plugin.diagnostic_count, 0);
            assert!(plugin.enabled && plugin.managed);
            assert!(
                manager
                    .uninstall(&PluginId::new(name, &id).unwrap(), true)
                    .unwrap()
            );
            assert!(
                !manager
                    .list(temp.path(), true)
                    .unwrap()
                    .plugins
                    .iter()
                    .any(|plugin| plugin.id == format!("{name}@{id}"))
            );
            println!("Uninstalled {name}");
        }
    }
    if id == "claude-plugins-official"
        && market
            .plugins
            .iter()
            .any(|entry| entry.plugin_id.plugin_name() == "frontend-design")
    {
        manager
            .install_from_marketplace(temp.path(), true, &id, "frontend-design")
            .unwrap();
        let inventory = manager.list(temp.path(), true).unwrap();
        assert!(
            inventory
                .plugins
                .iter()
                .any(|plugin| plugin.id == format!("frontend-design@{id}")
                    && !plugin.skill_roots.is_empty())
        );
    }
    println!(
        "Imported {} entries; {} diagnostics",
        market.plugins.len(),
        list.diagnostics.len()
    );
    let refreshed = manager
        .marketplace_refresh(temp.path(), true, Some(&id))
        .unwrap();
    assert!(
        refreshed.diagnostics.is_empty(),
        "refresh diagnostics: {:?}",
        refreshed.diagnostics
    );
    assert!(
        refreshed
            .marketplaces
            .iter()
            .any(|market| market.id == id && !market.plugins.is_empty())
    );
    println!("Refreshed {id}");
}

#[test]
fn git_marketplace_import_is_persistent_and_failed_registration_cleans_snapshot() {
    let temp = TempDir::new().unwrap();
    let source = temp.path().join("source");
    let manifest = write_marketplace(&source, "git-catalog", "demo", "payload");
    for args in [
        vec!["init", "-q"],
        vec!["add", "."],
        vec![
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.com",
            "commit",
            "-qm",
            "fixture",
        ],
    ] {
        assert!(
            std::process::Command::new("git")
                .args(args)
                .current_dir(&source)
                .status()
                .unwrap()
                .success()
        );
    }
    let store = temp.path().join("profile/plugin_store");
    let manager = PluginManager::open(&store).unwrap();
    let cancellation = crate::PluginCancellationToken::default();
    let url = format!("file://{}", source.display());
    let id = manager
        .marketplace_add_git_with_cancellation(&url, None, temp.path(), true, &cancellation)
        .unwrap();
    assert_eq!(id, "git-catalog");
    let list = manager.marketplace_list(temp.path(), true).unwrap();
    let imported = list.marketplaces.iter().find(|m| m.id == id).unwrap();
    assert_ne!(imported.path, manifest);
    assert!(imported.path.starts_with(&store));
    assert_eq!(imported.plugins.len(), 1);
    assert!(
        manager
            .marketplace_add_git_with_cancellation(&url, None, temp.path(), true, &cancellation)
            .is_err()
    );
    assert_eq!(
        std::fs::read_dir(store.join("marketplaces"))
            .unwrap()
            .count(),
        1
    );
    let reopened = PluginManager::open(&store).unwrap();
    assert!(
        reopened
            .marketplace_list(temp.path(), true)
            .unwrap()
            .marketplaces
            .iter()
            .any(|m| m.id == id)
    );
}

fn write_marketplace(root: &Path, marketplace: &str, plugin: &str, payload: &str) -> PathBuf {
    let plugin_root = root.join("plugins").join(plugin);
    std::fs::create_dir_all(plugin_root.join(".codex-plugin")).unwrap();
    std::fs::write(
        plugin_root.join(".codex-plugin/plugin.json"),
        serde_json::json!({"name": plugin, "version": "1.0.0"}).to_string(),
    )
    .unwrap();
    std::fs::create_dir_all(plugin_root.join("skills/demo")).unwrap();
    std::fs::write(
        plugin_root.join("skills/demo/SKILL.md"),
        "---\nname: demo\ndescription: Test skill\n---\nTest",
    )
    .unwrap();
    std::fs::write(plugin_root.join("payload"), payload).unwrap();
    let manifest = root.join(".agents/plugins/marketplace.json");
    std::fs::create_dir_all(manifest.parent().unwrap()).unwrap();
    std::fs::write(
        &manifest,
        serde_json::json!({
            "name": marketplace,
            "plugins": [{
                "name": plugin,
                "source": {"source": "local", "path": format!("./plugins/{plugin}")}
            }]
        })
        .to_string(),
    )
    .unwrap();
    manifest
}

#[test]
fn private_catalog_credentials_close_install_guidance_without_unlocking_publisher_policy() {
    let temp = TempDir::new().unwrap();
    let market = temp.path().join("market");
    let catalog = write_marketplace(&market, "private-market", "demo", "payload");
    let plugin = market.join("plugins/demo");
    std::fs::remove_dir_all(plugin.join("skills")).unwrap();
    std::fs::write(
        plugin.join(".codex-plugin/plugin.json"),
        serde_json::json!({
            "name":"demo", "version":"1.0.0", "mcpServers":{"demo": {
                "type":"http", "url":"https://example.invalid/mcp",
                "headers":{"Authorization":"Bearer ${P09_CATALOG_PRIVATE_TOKEN}"}
            }}
        })
        .to_string(),
    )
    .unwrap();
    let manager = PluginManager::open(&temp.path().join("profile/plugin_store")).unwrap();
    manager.marketplace_add("private-market", &market).unwrap();
    let find = |list: MarketplaceListResult| {
        list.marketplaces
            .into_iter()
            .find(|m| m.id == "private-market")
            .unwrap()
            .plugins
            .remove(0)
    };
    let entry = find(manager.marketplace_list(temp.path(), true).unwrap());
    assert_eq!(entry.install_policy, InstallPolicy::NotAvailable);
    assert_eq!(entry.version.as_deref(), Some("1.0.0"));
    assert_eq!(
        PluginManager::required_catalog_mcp_environment_names(&entry).unwrap(),
        vec!["P09_CATALOG_PRIVATE_TOKEN"]
    );
    assert_eq!(
        entry.manifest_fallback.as_ref().unwrap()["installationAvailability"]["missingNames"],
        serde_json::json!(["P09_CATALOG_PRIVATE_TOKEN"])
    );
    let values = BTreeMap::from([(
        "P09_CATALOG_PRIVATE_TOKEN".to_string(),
        "synthetic-catalog-value".to_string(),
    )]);
    let scopes = BTreeMap::from([(
        PluginManager::marketplace_credential_scope(&entry).unwrap(),
        values.clone(),
    )]);
    let configured = find(
        manager
            .marketplace_list_with_credentials(temp.path(), true, &scopes)
            .unwrap(),
    );
    assert_eq!(configured.install_policy, InstallPolicy::Available);
    let installed = manager
        .install_from_marketplace_with_credentials(
            temp.path(),
            true,
            "private-market",
            "demo",
            &crate::PluginCancellationToken::default(),
            &values,
        )
        .unwrap();
    assert!(
        !serde_json::to_string(&installed)
            .unwrap()
            .contains("synthetic-catalog-value")
    );
    let snapshot = manager
        .effective_snapshot_with_credentials(
            temp.path(),
            true,
            &BTreeMap::from([(installed.operation_id.clone(), values.clone())]),
        )
        .unwrap();
    assert_eq!(snapshot.mcp_configs.len(), 1);
    drop(snapshot);
    manager.set_enabled(&installed.plugin_id, false).unwrap();
    assert!(
        manager
            .effective_snapshot_with_credentials(
                temp.path(),
                true,
                &BTreeMap::from([(installed.operation_id.clone(), values.clone())])
            )
            .unwrap()
            .mcp_configs
            .is_empty()
    );
    let mut document: Value = serde_json::from_slice(&std::fs::read(&catalog).unwrap()).unwrap();
    document["plugins"][0]["policy"] = serde_json::json!({"installation":"NOT_AVAILABLE"});
    std::fs::write(&catalog, serde_json::to_vec(&document).unwrap()).unwrap();
    let denied = find(
        manager
            .marketplace_list_with_credentials(temp.path(), true, &scopes)
            .unwrap(),
    );
    assert_eq!(denied.install_policy, InstallPolicy::NotAvailable);
    assert!(
        manager
            .install_from_marketplace_with_credentials(
                temp.path(),
                true,
                "private-market",
                "demo",
                &crate::PluginCancellationToken::default(),
                &values
            )
            .is_err()
    );
    assert!(manager.uninstall(&installed.plugin_id, false).unwrap());
}

#[test]
fn private_mcp_lookup_is_scoped_to_one_installation_and_does_not_leak_to_hooks_or_updates() {
    let temp = TempDir::new().unwrap();
    let manager = PluginManager::open(&temp.path().join("profile/plugin_store")).unwrap();
    let mut records = Vec::new();
    for name in ["first", "second"] {
        let root = temp.path().join(name);
        std::fs::create_dir_all(root.join(".codex-plugin")).unwrap();
        std::fs::write(root.join(".codex-plugin/plugin.json"), serde_json::json!({
            "name":name, "version":"1.0.0", "mcpServers": {"demo": {
                "type":"http", "url":"https://example.invalid/mcp",
                "headers":{"Authorization":"Bearer ${P09_SCOPED_PRIVATE_TOKEN}"}
            }}, "hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"echo ${P09_SCOPED_PRIVATE_TOKEN}"}]}]}
        }).to_string()).unwrap();
        records.push(manager.install_local(&root).unwrap());
    }
    assert_eq!(
        manager
            .required_mcp_environment_names(&records[0].plugin_id)
            .unwrap(),
        vec!["P09_SCOPED_PRIVATE_TOKEN"]
    );
    let credentials = BTreeMap::from([(
        records[0].operation_id.clone(),
        BTreeMap::from([(
            "P09_SCOPED_PRIVATE_TOKEN".to_string(),
            "synthetic-scoped-value".to_string(),
        )]),
    )]);
    let snapshot = manager
        .effective_snapshot_with_credentials(temp.path(), true, &credentials)
        .unwrap();
    assert_eq!(snapshot.mcp_configs.len(), 1);
    assert!(
        snapshot.mcp_configs[0]
            .config
            .name
            .starts_with(&format!("plugin.{}.", records[0].plugin_id))
    );
    assert_eq!(
        snapshot.mcp_configs[0].config.headers["Authorization"],
        "Bearer synthetic-scoped-value"
    );
    assert!(
        !serde_json::to_string(&snapshot.hook_matchers)
            .unwrap()
            .contains("synthetic-scoped-value")
    );
    assert_ne!(
        std::env::var("P09_SCOPED_PRIVATE_TOKEN").ok().as_deref(),
        Some("synthetic-scoped-value")
    );
    drop(snapshot);
    let replacement = manager.install_local(&temp.path().join("first")).unwrap();
    assert_ne!(replacement.operation_id, records[0].operation_id);
    let updated = manager
        .effective_snapshot_with_credentials(temp.path(), true, &credentials)
        .unwrap();
    assert!(
        updated.mcp_configs.is_empty(),
        "old installation credentials must not flow into a replacement"
    );
}

#[test]
fn revalidation_preflights_without_installing_or_running_hooks() {
    let temp = TempDir::new().unwrap();
    let root = temp.path().join("market");
    write_marketplace(&root, "preflight", "demo", "payload");
    let marker = temp.path().join("hook-must-not-run");
    let plugin_root = root.join("plugins/demo");
    std::fs::create_dir_all(plugin_root.join("hooks")).unwrap();
    std::fs::write(plugin_root.join("hooks/hooks.json"), serde_json::json!({
        "hooks": {"SessionStart": [{"hooks": [{"type": "command", "command": format!("touch '{}'", marker.display())}]}]}
    }).to_string()).unwrap();
    let manager = PluginManager::open(&temp.path().join("profile/plugin_store")).unwrap();
    manager.marketplace_add("preflight", &root).unwrap();
    let generation = manager.store().generation().unwrap();
    let entry = manager
        .revalidate_from_marketplace(
            temp.path(),
            true,
            "preflight",
            "demo",
            &crate::PluginCancellationToken::default(),
        )
        .unwrap();
    assert_eq!(entry.install_policy, InstallPolicy::Available);
    assert_eq!(manager.store().generation().unwrap(), generation);
    assert!(manager.store().installed_plugins().unwrap().is_empty());
    assert!(!marker.exists(), "preflight must not execute plugin hooks");
    assert!(manager.store().root().join("availability").exists());
    let cancellation = crate::PluginCancellationToken::default();
    cancellation.cancel();
    assert!(
        manager
            .revalidate_from_marketplace(temp.path(), true, "preflight", "demo", &cancellation)
            .is_err()
    );
    assert_eq!(manager.store().generation().unwrap(), generation);
}

#[test]
fn revalidation_temp_manager_honors_cancellation_with_lock_held() {
    const CHILD_FLAG: &str = "KCODER_PLUGIN_TEMP_LOCK_REGRESSION_CHILD";
    if std::env::var_os(CHILD_FLAG).is_some() {
        let temp = TempDir::new().unwrap();
        let root = temp.path().join("market");
        write_marketplace(&root, "preflight", "demo", "payload");
        let paths = ConfigPaths::with_config_dir(temp.path(), temp.path().join("profile"));
        let manager = PluginManager::open_default_for_cwd_with_settings(
            temp.path(),
            paths,
            PluginsSettings::default(),
        )
        .unwrap();
        manager.marketplace_add("preflight", &root).unwrap();

        let config_root = kcoder_config::PrivateDirectory::open_or_create(
            &kcoder_config::Settings::config_dir().unwrap(),
        )
        .unwrap();
        let temp_root = config_root
            .open_child(std::ffi::OsStr::new("tmp"), true)
            .unwrap();
        let manager_lock = temp_root
            .open_read_write_file(std::ffi::OsStr::new(".manager.lock"), true)
            .unwrap();
        fs2::FileExt::lock_exclusive(&manager_lock).unwrap();

        let cancellation = crate::PluginCancellationToken::default();
        cancellation.cancel();
        let started = std::time::Instant::now();
        let result = manager.revalidate_from_marketplace(
            temp.path(),
            true,
            "preflight",
            "demo",
            &cancellation,
        );
        assert!(result.unwrap_err().to_string().contains("cancelled"));
        assert!(started.elapsed() < std::time::Duration::from_secs(1));
        return;
    }

    let profile = TempDir::new().unwrap();
    let mut child = std::process::Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "manager::tests::revalidation_temp_manager_honors_cancellation_with_lock_held",
            "--nocapture",
        ])
        .env(kcoder_config::CONFIG_DIR_ENV, profile.path())
        .env(CHILD_FLAG, "1")
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .unwrap();
    let started = std::time::Instant::now();
    loop {
        if let Some(status) = child.try_wait().unwrap() {
            let output = child.wait_with_output().unwrap();
            assert!(
                status.success(),
                "isolated preflight regression failed: {}",
                String::from_utf8_lossy(&output.stderr)
            );
            break;
        }
        if started.elapsed() >= std::time::Duration::from_secs(3) {
            let _ = child.kill();
            let output = child.wait_with_output().unwrap();
            panic!(
                "isolated preflight regression timed out: {}",
                String::from_utf8_lossy(&output.stderr)
            );
        }
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
}

#[test]
fn unavailable_catalog_entry_is_rejected_before_install_and_recovers_when_fixed() {
    let temp = TempDir::new().unwrap();
    let root = temp.path().join("market");
    let path = write_marketplace(&root, "availability", "demo", "payload");
    std::fs::remove_dir_all(root.join("plugins/demo/skills")).unwrap();
    let manager = PluginManager::open(&temp.path().join("profile/plugin_store")).unwrap();
    manager.marketplace_add("availability", &path).unwrap();
    let listed = manager.marketplace_list(temp.path(), true).unwrap();
    let entry = &listed
        .marketplaces
        .iter()
        .find(|m| m.id == "availability")
        .unwrap()
        .plugins[0];
    assert_eq!(entry.install_policy, InstallPolicy::NotAvailable);
    assert!(
        crate::marketplace_availability::reason(entry)
            .unwrap()
            .contains("usable")
    );
    assert!(
        manager
            .install_from_marketplace(temp.path(), true, "availability", "demo")
            .unwrap_err()
            .to_string()
            .contains("not available")
    );
    let id = PluginId::new("demo", "availability").unwrap();
    assert!(manager.store.read(&id).unwrap().is_none());
    write_marketplace(&root, "availability", "demo", "payload");
    assert!(
        manager
            .install_from_marketplace(temp.path(), true, "availability", "demo")
            .is_ok()
    );
}

#[test]
fn manager_lists_managed_plugin_with_store_generation() {
    let temp = TempDir::new().unwrap();
    let source = temp.path().join("source");
    std::fs::create_dir_all(source.join(".codex-plugin")).unwrap();
    std::fs::write(
        source.join(".codex-plugin/plugin.json"),
        r#"{"name":"managed-demo","version":"1.0.0"}"#,
    )
    .unwrap();
    let manager = PluginManager::open(&temp.path().join("store")).unwrap();
    manager.install_local(&source).unwrap();

    let list = manager.list(temp.path(), true).unwrap();

    assert_eq!(list.generation, 1);
    assert_eq!(list.plugins.len(), 1);
    assert_eq!(list.plugins[0].id, "managed-demo@local");
    assert!(list.plugins[0].managed);
}

#[test]
fn enable_policy_is_written_to_settings_and_removed_on_uninstall() {
    let temp = TempDir::new().unwrap();
    let source = temp.path().join("source");
    std::fs::create_dir_all(source.join(".codex-plugin")).unwrap();
    std::fs::write(
        source.join(".codex-plugin/plugin.json"),
        r#"{"name":"managed-demo","version":"1.0.0"}"#,
    )
    .unwrap();
    let manager = PluginManager::open(&temp.path().join("plugin_store")).unwrap();
    let record = manager.install_local(&source).unwrap();

    assert!(manager.set_enabled(&record.plugin_id, false).unwrap());
    let list = manager.list(temp.path(), true).unwrap();
    assert_eq!(list.generation, 2);
    assert!(!list.plugins[0].enabled);
    assert!(
        manager
            .effective_snapshot(temp.path(), true)
            .unwrap()
            .plugin_ids
            .is_empty()
    );
    let settings = std::fs::read_to_string(temp.path().join("settings.json")).unwrap();
    let document: Value = serde_json::from_str(&settings).unwrap();
    assert_eq!(
        document["plugins"]["installed"]["managed-demo@local"]["enabled"],
        false
    );

    assert!(manager.uninstall(&record.plugin_id, false).unwrap());
    let settings = std::fs::read_to_string(temp.path().join("settings.json")).unwrap();
    let document: Value = serde_json::from_str(&settings).unwrap();
    assert!(
        document["plugins"]["installed"]
            .get("managed-demo@local")
            .is_none()
    );
}

#[test]
fn two_local_marketplaces_install_same_named_plugin_without_collision() {
    let temp = TempDir::new().unwrap();
    let first_manifest =
        write_marketplace(&temp.path().join("first"), "first-market", "demo", "one");
    let second_manifest =
        write_marketplace(&temp.path().join("second"), "second-market", "demo", "two");
    let manager = PluginManager::open(&temp.path().join("plugin_store")).unwrap();
    manager
        .marketplace_add("first-market", &first_manifest)
        .unwrap();
    manager
        .marketplace_add("second-market", &second_manifest)
        .unwrap();

    let first = manager
        .install_from_marketplace(temp.path(), true, "first-market", "demo")
        .unwrap();
    let second = manager
        .install_from_marketplace(temp.path(), true, "second-market", "demo")
        .unwrap();

    assert_eq!(first.plugin_id.to_string(), "demo@first-market");
    assert_eq!(second.plugin_id.to_string(), "demo@second-market");
    assert_ne!(first.cache_relative_path, second.cache_relative_path);
    assert_eq!(
        std::fs::read_to_string(first.root(manager.store().root()).join("payload")).unwrap(),
        "one"
    );
    assert_eq!(
        std::fs::read_to_string(second.root(manager.store().root()).join("payload")).unwrap(),
        "two"
    );
    assert!(manager.uninstall(&first.plugin_id, false).unwrap());
    assert!(manager.store().read(&second.plugin_id).unwrap().is_some());
}

#[test]
fn managed_marketplace_under_untrusted_home_can_register_list_and_install() {
    let home = TempDir::new().unwrap();
    let manager = PluginManager::open(&home.path().join("config/plugin_store")).unwrap();
    let mut trust_store = FolderTrustStore::load(&home.path().join("config"));
    trust_store.revoke(home.path()).unwrap();
    assert_eq!(trust_store.check(home.path()), FolderTrust::Unknown);
    let source = home.path().join("download");
    write_marketplace(&source, "managed-market", "demo", "one");
    manager
        .store
        .with_marketplace_snapshot(
            &source,
            crate::InstallLimits::default(),
            std::time::Instant::now() + Duration::from_secs(30),
            &crate::PluginCancellationToken::default(),
            |snapshot| {
                manager.marketplace_add_with_trust("managed-market", snapshot, home.path(), false)
            },
        )
        .unwrap();
    // Reload too: registration must not be the only place exempting snapshots.
    let manager = PluginManager::open(manager.store.root()).unwrap();
    let listed = manager.marketplace_list(home.path(), false).unwrap();
    assert!(
        listed
            .marketplaces
            .iter()
            .any(|market| market.id == "managed-market")
    );
    assert!(listed.diagnostics.is_empty());
    let installed = manager
        .install_from_marketplace(home.path(), false, "managed-market", "demo")
        .unwrap();
    assert_eq!(installed.plugin_id.to_string(), "demo@managed-market");
    assert_eq!(
        FolderTrustStore::load(&home.path().join("config")).check(home.path()),
        FolderTrust::Unknown
    );
    // Ordinary local sources under that home are still project-scoped.
    assert!(
        manager
            .marketplace_add_with_trust("managed-market", &source, home.path(), false)
            .is_err()
    );
}

#[cfg(unix)]
#[test]
fn managed_marketplace_symlink_cannot_bypass_project_trust() {
    let home = TempDir::new().unwrap();
    let manager = PluginManager::open(&home.path().join("config/plugin_store")).unwrap();
    let source = home.path().join("project");
    write_marketplace(&source, "project-market", "demo", "one");
    let cache = manager.store.root().join("marketplaces");
    std::fs::create_dir_all(&cache).unwrap();
    let link = cache.join("redirect");
    std::os::unix::fs::symlink(&source, &link).unwrap();
    assert!(!manager.marketplace_is_trusted(&link, home.path(), false));
    assert!(
        manager
            .marketplace_add_with_trust("project-market", &link, home.path(), false)
            .is_err()
    );
}

#[test]
fn automatic_project_marketplace_requires_folder_trust() {
    let temp = TempDir::new().unwrap();
    write_marketplace(temp.path(), "project-market", "demo", "one");
    let manager = PluginManager::open(&temp.path().join("config/plugin_store")).unwrap();
    let mut trust_store = FolderTrustStore::load(&temp.path().join("config"));
    trust_store.revoke(temp.path()).unwrap();
    assert_eq!(trust_store.check(temp.path()), FolderTrust::Unknown);

    let untrusted = manager.marketplace_list(temp.path(), false).unwrap();
    assert!(
        !untrusted
            .marketplaces
            .iter()
            .any(|marketplace| marketplace.id == "project-market")
    );
    let trusted = manager.marketplace_list(temp.path(), true).unwrap();
    let project = trusted
        .marketplaces
        .iter()
        .find(|marketplace| marketplace.id == "project-market")
        .unwrap();
    assert!(!project.configured);
    assert!(
        manager
            .marketplace_add_with_trust("project-market", temp.path(), temp.path(), false,)
            .is_err()
    );
    trust_store.trust(temp.path()).unwrap();
    manager
        .marketplace_add_with_trust("project-market", temp.path(), temp.path(), false)
        .unwrap();
    let trusted_source = manager.marketplace_list(temp.path(), false).unwrap();
    assert!(
        trusted_source
            .marketplaces
            .iter()
            .any(|marketplace| marketplace.id == "project-market")
    );
    trust_store.revoke(temp.path()).unwrap();
    let revoked = manager.marketplace_list(temp.path(), false).unwrap();
    assert!(
        !revoked
            .marketplaces
            .iter()
            .any(|marketplace| marketplace.id == "project-market")
    );
    assert!(
        revoked
            .diagnostics
            .iter()
            .any(|diagnostic| { diagnostic.code == "project_marketplace_untrusted" })
    );
}

#[test]
fn git_marketplace_plugin_installs_from_exact_local_fixture_revision() {
    if std::process::Command::new("git")
        .arg("--version")
        .status()
        .is_err()
    {
        return;
    }
    let temp = TempDir::new().unwrap();
    let repository = temp.path().join("repository");
    std::fs::create_dir(&repository).unwrap();
    run_git(&repository, &["init"]);
    std::fs::create_dir_all(repository.join(".codex-plugin")).unwrap();
    std::fs::write(
        repository.join(".codex-plugin/plugin.json"),
        r#"{"name":"git-demo","version":"1.0.0"}"#,
    )
    .unwrap();
    run_git(&repository, &["add", "."]);
    run_git(
        &repository,
        &[
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=fixture@example.invalid",
            "commit",
            "-m",
            "fixture",
        ],
    );
    let sha = String::from_utf8(
        std::process::Command::new("git")
            .args(["rev-parse", "HEAD"])
            .current_dir(&repository)
            .output()
            .unwrap()
            .stdout,
    )
    .unwrap();
    let marketplace_root = temp.path().join("marketplace");
    let manifest = marketplace_root.join(".agents/plugins/marketplace.json");
    std::fs::create_dir_all(manifest.parent().unwrap()).unwrap();
    std::fs::write(
        &manifest,
        serde_json::json!({
            "name": "git-market",
            "plugins": [{
                "name": "git-demo",
                "source": {
                    "source": "url",
                    "url": repository,
                    "sha": sha.trim()
                }
            }]
        })
        .to_string(),
    )
    .unwrap();
    let manager = PluginManager::open(&temp.path().join("config/plugin_store")).unwrap();
    manager.marketplace_add("git-market", &manifest).unwrap();

    let installed = manager
        .install_from_marketplace(temp.path(), true, "git-market", "git-demo")
        .unwrap();

    assert_eq!(installed.plugin_id.to_string(), "git-demo@git-market");
    assert!(matches!(
        &installed.source,
        InstalledPluginSource::Git {
            resolved_sha,
            ..
        } if resolved_sha == sha.trim()
    ));
    assert!(!installed.root(manager.store().root()).join(".git").exists());
}

#[test]
#[ignore = "requires npm; run with --include-ignored"]
fn npm_marketplace_plugin_installs_from_local_registry_with_integrity() {
    let temp = TempDir::new().unwrap();
    let tarball = crate::materialize::tests::npm_fixture_tarball();
    let integrity = crate::materialize::tests::sha512_integrity(&tarball);
    let registry = crate::materialize::tests::TestRegistry::start(tarball, integrity.clone());
    let manifest = temp
        .path()
        .join("marketplace/.agents/plugins/marketplace.json");
    std::fs::create_dir_all(manifest.parent().unwrap()).unwrap();
    std::fs::write(
        &manifest,
        serde_json::json!({
            "name": "npm-market",
            "plugins": [{
                "name": "fixture-plugin",
                "source": {
                    "source": "npm",
                    "package": "fixture-plugin",
                    "version": "1.0.0",
                    "registry": registry.registry_url,
                    "integrity": integrity
                }
            }]
        })
        .to_string(),
    )
    .unwrap();
    let manager = PluginManager::open(&temp.path().join("config/plugin_store")).unwrap();
    manager.marketplace_add("npm-market", &manifest).unwrap();

    let installed = manager
        .install_from_marketplace(temp.path(), true, "npm-market", "fixture-plugin")
        .unwrap();

    assert_eq!(installed.plugin_id.to_string(), "fixture-plugin@npm-market");
    assert!(matches!(
        &installed.source,
        InstalledPluginSource::Npm {
            package,
            integrity: stored,
        } if package == "fixture-plugin" && stored == &integrity
    ));
}

#[test]
fn explicit_computer_use_enable_records_choice_even_when_default_is_on() {
    let temp = TempDir::new().unwrap();
    let manager = PluginManager::open(&temp.path().join("config/plugin_store")).unwrap();
    let installed = manager
        .install_from_marketplace(
            temp.path(),
            false,
            "kcoder-bundled",
            "kcoder-windows-computer-use",
        )
        .unwrap();
    let servers = [serde_json::from_value(serde_json::json!({
        "name":"existing", "command":"windows-mcp.exe"
    }))
    .unwrap()];
    assert!(crate::computer_use_requires_explicit_enable(
        &manager.settings(temp.path()).unwrap(),
        &servers
    ));
    assert!(manager.set_enabled(&installed.plugin_id, true).unwrap());
    assert!(!crate::computer_use_requires_explicit_enable(
        &manager.settings(temp.path()).unwrap(),
        &servers
    ));
    assert!(!manager.set_enabled(&installed.plugin_id, true).unwrap());
}

#[test]
fn computer_use_observer_sees_external_disable_without_restarting() {
    let temp = TempDir::new().unwrap();
    let config = temp.path().join("config");
    let store_root = config.join("plugin_store");
    let manager = PluginManager::open(&store_root).unwrap();
    let installed = manager
        .install_from_marketplace(
            temp.path(),
            false,
            "kcoder-bundled",
            "kcoder-windows-computer-use",
        )
        .unwrap();
    let observer = PluginManager::open_for_profile(
        temp.path(),
        &config,
        manager.settings(temp.path()).unwrap(),
    )
    .unwrap();
    let other = PluginManager::open_for_profile(
        temp.path(),
        &temp.path().join("other-profile"),
        PluginsSettings::default(),
    )
    .unwrap();
    let preflight_enabled = || {
        crate::computer_use_enabled_in_existing_store(
            &observer.settings(temp.path()).unwrap(),
            &store_root,
        )
        .unwrap()
    };
    assert!(observer.computer_use_enabled(temp.path()).unwrap());
    let staging = store_root.join("staging");
    std::fs::remove_dir(&staging).unwrap();
    assert!(preflight_enabled());
    assert!(!staging.exists());
    std::fs::create_dir(&staging).unwrap();
    assert!(!other.computer_use_enabled(temp.path()).unwrap());
    let before = observer
        .computer_use_policy_generation(temp.path())
        .unwrap()
        .unwrap();
    manager.set_enabled(&installed.plugin_id, false).unwrap();
    assert!(!preflight_enabled());
    assert_eq!(
        observer
            .computer_use_policy_generation(temp.path())
            .unwrap(),
        None
    );
    manager.set_enabled(&installed.plugin_id, true).unwrap();
    assert!(preflight_enabled());
    let after = observer
        .computer_use_policy_generation(temp.path())
        .unwrap()
        .unwrap();
    assert!(after > before);
    assert!(!other.computer_use_enabled(temp.path()).unwrap());
    manager.uninstall(&installed.plugin_id, false).unwrap();
    assert!(!preflight_enabled());
    assert_eq!(
        observer
            .computer_use_policy_generation(temp.path())
            .unwrap(),
        None
    );
}

#[test]
fn computer_use_uninstall_keeps_opt_out_even_without_prior_policy() {
    let temp = TempDir::new().unwrap();
    let store_root = temp.path().join("config/plugin_store");
    let manager = PluginManager::open(&store_root).unwrap();
    let record = manager
        .install_from_marketplace(
            temp.path(),
            false,
            "kcoder-bundled",
            "kcoder-windows-computer-use",
        )
        .unwrap();
    assert!(
        crate::computer_use_enabled_in_store(
            &manager.settings(temp.path()).unwrap(),
            &manager.store
        )
        .unwrap()
    );
    manager.uninstall(&record.plugin_id, false).unwrap();
    let settings = manager.settings(temp.path()).unwrap();
    assert!(!crate::computer_use_policy_allows(&settings));
    let reopened = PluginManager::open(&store_root).unwrap();
    assert!(!crate::computer_use_policy_allows(
        &reopened.settings(temp.path()).unwrap()
    ));
    assert!(reopened.store.read(&record.plugin_id).unwrap().is_none());
}

#[test]
fn bundled_marketplace_installs_offline_through_normal_store_transaction() {
    let temp = TempDir::new().unwrap();
    let store_root = temp.path().join("config/plugin_store");
    let manager = PluginManager::open(&store_root).unwrap();
    let list = manager.marketplace_list(temp.path(), false).unwrap();
    assert!(
        list.marketplaces
            .iter()
            .any(|marketplace| { marketplace.id == crate::bundled::BUNDLED_MARKETPLACE_ID })
    );

    let installed = manager
        .install_from_marketplace(
            temp.path(),
            false,
            crate::bundled::BUNDLED_MARKETPLACE_ID,
            "kcoder-workflow-basics",
        )
        .unwrap();

    assert_eq!(
        installed.plugin_id.to_string(),
        "kcoder-workflow-basics@kcoder-bundled"
    );
    assert_eq!(
        installed.version,
        crate::bundled::marketplace().plugins[0].version
    );
    assert!(matches!(
        &installed.source,
        InstalledPluginSource::Bundled { digest, .. } if digest == &crate::bundled::bundle_digest()
    ));
    let snapshot = manager.effective_snapshot(temp.path(), false).unwrap();
    assert_eq!(snapshot.generation, 1);
    assert_eq!(snapshot.skill_roots.len(), 1);
    drop(snapshot);
    assert!(manager.uninstall(&installed.plugin_id, false).unwrap());
    drop(manager);
    let reopened = PluginManager::open(&store_root).unwrap();
    reopened.marketplace_list(temp.path(), false).unwrap();
    assert!(
        reopened
            .store()
            .read(&installed.plugin_id)
            .unwrap()
            .is_none()
    );
    assert!(
        reopened
            .effective_snapshot(temp.path(), false)
            .unwrap()
            .skill_roots
            .is_empty()
    );
}

fn run_git(cwd: &Path, args: &[&str]) {
    let status = std::process::Command::new("git")
        .args(args)
        .current_dir(cwd)
        .status()
        .unwrap();
    assert!(status.success());
}
