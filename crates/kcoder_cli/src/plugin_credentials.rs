//! Execution-profile plugin credential lookup. Never modifies global environment.
use anyhow::{Context, Result, ensure};
use kcoder_config::{CredentialStore, CredentialStoreMode, OsCredentialBackend, PrivateDirectory};
use kcoder_plugins::PluginManager;
use kcoder_types::integrations::core::IntegrationRevisionRef;
use sha2::{Digest, Sha256};
use std::{collections::BTreeMap, path::Path};

pub fn by_scope(
    path: &Path,
    mode: CredentialStoreMode,
) -> Result<BTreeMap<String, BTreeMap<String, String>>> {
    let store = CredentialStore::load_from(path)?;
    let backend = OsCredentialBackend::new();
    store
        .plugin_credentials
        .scopes
        .keys()
        .map(|scope| {
            store
                .plugin_credentials
                .resolve(scope, &backend, mode)
                .map(|values| (scope.clone(), values))
        })
        .collect()
}

pub fn by_operation(
    path: &Path,
    mode: CredentialStoreMode,
    manager: &PluginManager,
) -> Result<BTreeMap<String, BTreeMap<String, String>>> {
    Ok(observe_operations(path, mode, manager)?.values)
}

#[derive(Default)]
pub(crate) struct OperationCredentials {
    pub values: BTreeMap<String, BTreeMap<String, String>>,
    pub accounts: BTreeMap<String, IntegrationRevisionRef>,
}

/// Use the same held document for the resolved values and its opaque revision.
/// No credential material or digest of a credential is part of an account reference.
pub(crate) fn observe_operations(
    path: &Path,
    mode: CredentialStoreMode,
    manager: &PluginManager,
) -> Result<OperationCredentials> {
    let mut result = OperationCredentials::default();
    if !path.try_exists()? {
        return Ok(result);
    }
    let installed = manager.store().installed_plugins()?;
    if installed.is_empty() {
        return Ok(result);
    }
    let profile =
        PrivateDirectory::open_existing(path.parent().context("plugin profile missing")?)?;
    let name = path.file_name().context("plugin store name missing")?;
    let mut file = profile.open_single_link_regular_file(name)?;
    let identity = PrivateDirectory::identity_of_file(&file)?;
    let store: CredentialStore = serde_json::from_reader(std::io::BufReader::new(&mut file))
        .map_err(|_| anyhow::anyhow!("plugin credential store unavailable"))?;
    let backend = OsCredentialBackend::new();
    for (scope, entry) in &store.plugin_credentials.scopes {
        let Some(operation) = &entry.operation_id else {
            continue;
        };
        let Some(record) = installed
            .iter()
            .find(|record| &record.operation_id == operation)
        else {
            continue;
        };
        let declared = manager.required_mcp_environment_names(&record.plugin_id)?;
        let mut values = store.plugin_credentials.resolve(scope, &backend, mode)?;
        values.retain(|name, _| declared.contains(name));
        ensure!(
            !result.values.contains_key(operation),
            "ambiguous plugin credential scope"
        );
        let id = format!("plugin-{:x}", Sha256::digest(scope.as_bytes()));
        let revision = format!(
            "{:x}",
            Sha256::digest(serde_json::to_vec(&(
                "managed-stdio-v1",
                &id,
                operation,
                mode,
                &identity
            ))?)
        );
        result
            .accounts
            .insert(operation.clone(), IntegrationRevisionRef { id, revision });
        result.values.insert(operation.clone(), values);
    }
    if !result.accounts.is_empty() {
        ensure!(
            PrivateDirectory::identity_of_file(&file)? == identity
                && profile.regular_file_identity(name)? == identity,
            "plugin credential store changed"
        );
    }
    Ok(result)
}

pub fn bind_install(path: &Path, scope: &str, operation: &str) -> Result<()> {
    CredentialStore::update_file(path, |store| {
        if let Some(entry) = store.plugin_credentials.scopes.get_mut(scope) {
            entry.operation_id = Some(operation.into());
        }
        store.plugin_credentials.validate()
    })
}
