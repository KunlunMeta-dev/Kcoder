use super::*;

#[test]
fn managed_stdio_account_needs_its_original_receipt_and_only_declared_fields() -> Result<()> {
    use kcoder_config::{CredentialStore, CredentialStoreMode};
    let (temp, context) = super::super::super::lease::test_support::fixture()?;
    let workspace = temp.path().join("workspace");
    let source = temp.path().join("managed-stdio");
    std::fs::create_dir_all(source.join(".claude-plugin"))?;
    std::fs::write(
        source.join(".claude-plugin/plugin.json"),
        json!({
            "name": "managed-stdio", "version": "1.0.0", "mcpServers": {
                "local": {"command":"unused", "env":{"OWNED_FIXTURE":"${OWNED_FIXTURE}"}}
            }
        })
        .to_string(),
    )?;
    let profile = context.profile_path()?;
    let store = kcoder_plugins::PluginStore::open(&profile.join("plugin_store"))?;
    let record = store.install_local(&source, "owned")?;
    let plugin = record.plugin_id.to_string();
    let settings = Settings {
        credential_store: CredentialStoreMode::File,
        ..Default::default()
    };
    let credentials = profile.join("credentials.json");
    let scope = "a".repeat(64);
    let save = |value: &str| {
        CredentialStore::update_plugin_credentials(
            &credentials,
            &scope,
            Some(&record.operation_id),
            &BTreeMap::from([("OWNED_FIXTURE".into(), value.into())]),
            &["OWNED_FIXTURE".into()],
            settings.credential_store,
            &MemoryBackend::default(),
        )
    };
    let observe = || {
        kcoder_plugin_rpc::runtime_snapshot::runtime_plugin_snapshot_with_profile(
            &workspace,
            true,
            &settings,
            &credentials,
        )
    };
    let source_fact = |snapshot: &kcoder_plugins::EffectivePluginSnapshot| -> Result<_> {
        let config = &snapshot
            .mcp_configs
            .first()
            .context("managed stdio server")?
            .config;
        let mut value = fact(&context, &settings, config, Some(&plugin))?;
        value.certify_plugin_root_environment(&context, config, snapshot)?;
        Ok(value)
    };
    save("owned-version-one")?;
    let original = observe()?;
    let initial = source_fact(&original)?;
    let catalog = NativeConnectivitySourceCatalog::initialize(&context, "managed-stdio")?;
    catalog.register(&context, "managed-original", std::slice::from_ref(&initial))?;
    let choice = catalog.current_choices(&context, &[initial])?.remove(0);
    assert!(choice.account_ref.as_ref().is_some());
    assert!(!serde_json::to_string(&choice)?.contains("owned-version-one"));
    catalog.resolve_choice(&context, &choice, &[source_fact(&observe()?)?])?;
    let mut unbound = original.clone();
    unbound.mcp_configs[0].source.managed_stdio_account = None;
    assert!(!source_fact(&unbound)?.account.currently_authorized());
    let mut extra = original.clone();
    extra.mcp_configs[0]
        .config
        .env
        .insert("UNBOUND".into(), "other".into());
    assert!(!source_fact(&extra)?.account.currently_authorized());
    save("owned-version-two")?;
    let rotated = observe()?;
    assert_ne!(
        original.mcp_configs[0].source.managed_stdio_account,
        rotated.mcp_configs[0].source.managed_stdio_account
    );
    assert!(
        catalog
            .resolve_choice(&context, &choice, &[source_fact(&rotated)?])
            .is_err()
    );
    CredentialStore::update_file(&credentials, |store| {
        store.plugin_credentials.scopes.remove(&scope);
        Ok(())
    })?;
    assert!(observe()?.mcp_configs.is_empty());
    Ok(())
}

#[test]
fn unproved_old_plugin_configuration_cannot_reuse_a_retained_native_ref() -> Result<()> {
    let (temp, context) = super::super::super::lease::test_support::fixture()?;
    let source = temp.path().join("owned-plugin-source");
    std::fs::create_dir_all(source.join(".codex-plugin"))?;
    let write = |version: &str, payload: &str| -> Result<()> {
        std::fs::write(
            source.join(".codex-plugin/plugin.json"),
            json!({"name":"lease-source","version":version}).to_string(),
        )?;
        std::fs::write(source.join("payload.txt"), payload)?;
        Ok(())
    };
    write("1.0.0", "original-version")?;
    let store = kcoder_plugins::PluginStore::open(&context.profile_path()?.join("plugin_store"))?;
    let first = store.install_local(&source, "owned-native-lease")?;
    let (_, held_original_lease) = store.snapshot_with_leases()?;
    assert_eq!(held_original_lease.len(), 1);
    let plugin = first.plugin_id.to_string();
    let settings = Settings::default();
    let mut first_config = config("owned-lease-server");
    first_config
        .args
        .push(first.root(store.root()).to_string_lossy().into_owned());
    let old_facts = vec![fact(&context, &settings, &first_config, Some(&plugin))?];
    let catalog = NativeConnectivitySourceCatalog::initialize(&context, "actual-old-lease-opt-in")?;
    catalog.register(&context, "actual-version-one", &old_facts)?;
    let original = catalog
        .inventory(
            &context,
            &old_facts,
            &registry(&first_config.name, Some(&plugin)),
        )?
        .task_sources
        .remove(0);
    let original_choice = choice(&original);
    assert!(
        catalog
            .resolve_choice(&context, &original_choice, &old_facts)
            .is_ok()
    );
    write("2.0.0", "current-version")?;
    let second = store.install_local(&source, "owned-native-lease")?;
    assert_ne!(first.operation_id, second.operation_id);
    assert_eq!(
        std::fs::read_to_string(first.root(store.root()).join("payload.txt"))?,
        "original-version"
    );
    let mut current_config = first_config.clone();
    current_config.args = vec![second.root(store.root()).to_string_lossy().into_owned()];
    let current = vec![fact(&context, &settings, &current_config, Some(&plugin))?];
    catalog.register(&context, "actual-version-two", &current)?;
    let current_choice = choice(
        &catalog
            .inventory(
                &context,
                &current,
                &registry(&current_config.name, Some(&plugin)),
            )?
            .task_sources
            .remove(0),
    );
    assert_ne!(current_choice.source_ref, original_choice.source_ref);
    let original_resolution = catalog.resolve_choice(&context, &original_choice, &old_facts);
    assert!(
        original_resolution.is_err(),
        "A retained file and old configuration cannot replace an actual native Tool/origin/Engine lease witness"
    );
    assert_eq!(held_original_lease.len(), 1);
    Ok(())
}
