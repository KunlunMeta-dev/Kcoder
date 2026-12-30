//! Only a successfully staged credential may enter the paired settings transaction.
use anyhow::{Result, ensure};
use kcoder_config::{
    CredentialBackend, CredentialStore, CredentialStoreMode, OsCredentialBackend,
    marker_for_provider, provider_from_marker,
};

pub(super) fn resolve(mode: CredentialStoreMode, value: Option<String>) -> Option<String> {
    let value = value?;
    let key = match provider_from_marker(&value) {
        None => Some(value),
        Some(_) if mode == CredentialStoreMode::File => None,
        Some(account) => OsCredentialBackend::new().get(account).ok().flatten(),
    }?;
    super::valid_submitted_key(&key).then_some(key)
}

// Only retire entries staged by this editor and not shared by another provider.
pub(super) fn owned_account(store: &CredentialStore, id: &str) -> Option<String> {
    let owner = kcoder_config::provider_from_marker(store.credentials.get(id)?)?;
    let suffix = owner.strip_prefix("studio.")?;
    if uuid::Uuid::parse_str(suffix).ok()?.to_string() != suffix
        || store
            .credentials
            .iter()
            .any(|(other, value)| other != id && provider_from_marker(value) == Some(owner))
    {
        return None;
    }
    Some(owner.to_owned())
}

pub(super) fn stage(
    backend: &dyn CredentialBackend,
    mode: CredentialStoreMode,
    store: &mut CredentialStore,
    id: &str,
    key: &str,
) -> Result<Option<String>> {
    ensure!(
        super::valid_submitted_key(key),
        "Enter an API key instead of a credential reference"
    );
    let existing_reference = store
        .credentials
        .get(id)
        .and_then(|v| provider_from_marker(v))
        .is_some();
    let protected = match mode {
        CredentialStoreMode::File => false,
        CredentialStoreMode::Keyring => true,
        CredentialStoreMode::Auto => existing_reference || backend.available(),
    };
    if !protected {
        store.set_api_key(id, key.to_owned())?;
        return Ok(None);
    }
    // Do not overwrite a previous account before the settings journal commits.
    let account = format!("studio.{}", uuid::Uuid::new_v4());
    // Do not expose a new marker to the transaction until the exact staged
    // value has been observed. A lost backend receipt is never retried here.
    let mut candidate = store.clone();
    candidate.set_api_key(id, marker_for_provider(&account))?;
    let set_result = backend.set(&account, key);
    let confirmed = backend
        .get(&account)
        .ok()
        .flatten()
        .is_some_and(|actual| actual == key);
    if !confirmed {
        let state = if set_result.is_err() {
            "provider_credential_unavailable"
        } else {
            "provider_credential_unconfirmed"
        };
        anyhow::bail!(
            "[{state}] Could not confirm the new system credential. Check the target credential store before saving again."
        );
    }
    *store = candidate;
    Ok(Some(account))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;
    #[derive(Default)]
    struct Memory(bool, Mutex<Option<(String, String)>>);
    impl CredentialBackend for Memory {
        fn describe(&self) -> String {
            "fixture".into()
        }
        fn available(&self) -> bool {
            self.0
        }
        fn set(&self, k: &str, v: &str) -> Result<()> {
            ensure!(self.0, "private {v}");
            *self.1.lock().unwrap() = Some((k.into(), v.into()));
            Ok(())
        }
        fn get(&self, name: &str) -> Result<Option<String>> {
            Ok(self
                .1
                .lock()
                .unwrap()
                .as_ref()
                .filter(|(k, _)| k == name)
                .map(|(_, v)| v.clone()))
        }
        fn delete(&self, _: &str) -> Result<()> {
            unreachable!()
        }
    }

    #[test]
    fn unconfirmed_staging_reconciles_once_and_never_publishes_an_unverified_marker() {
        struct LostReceipt(bool, Mutex<usize>);
        impl CredentialBackend for LostReceipt {
            fn describe(&self) -> String {
                "fixture".into()
            }
            fn available(&self) -> bool {
                true
            }
            fn set(&self, _: &str, _: &str) -> Result<()> {
                *self.1.lock().unwrap() += 1;
                if self.0 {
                    anyhow::bail!("private write reply")
                }
                Ok(())
            }
            fn get(&self, _: &str) -> Result<Option<String>> {
                Ok(Some(if self.0 { "new-key" } else { "wrong-value" }.into()))
            }
            fn delete(&self, _: &str) -> Result<()> {
                panic!("uncertain write must not be deleted")
            }
        }
        for matched in [false, true] {
            let backend = LostReceipt(matched, Mutex::default());
            let mut store = CredentialStore::default();
            let previous = marker_for_provider("old");
            store.set_api_key("profile", previous.clone()).unwrap();
            let result = stage(
                &backend,
                CredentialStoreMode::Keyring,
                &mut store,
                "profile",
                "new-key",
            );
            assert_eq!(result.is_ok(), matched);
            assert_eq!(*backend.1.lock().unwrap(), 1);
            if !matched {
                assert_eq!(store.credentials["profile"], previous);
                let text = format!("{:#}", result.unwrap_err());
                assert!(text.contains("provider_credential_unconfirmed"));
                assert!(!text.contains("new-key") && !text.contains("wrong-value"));
            }
        }
    }

    #[test]
    fn auto_prefers_keyring_and_only_the_reference_is_persisted() {
        let backend = Memory(true, Mutex::default());
        let mut store = CredentialStore::default();
        let account = stage(
            &backend,
            CredentialStoreMode::Auto,
            &mut store,
            "example",
            "synthetic",
        )
        .unwrap()
        .unwrap();
        assert_eq!(store.credentials["example"], marker_for_provider(&account));
        assert_eq!(owned_account(&store, "example"), Some(account.clone()));
        store
            .set_api_key("another", marker_for_provider(&account))
            .unwrap();
        assert_eq!(owned_account(&store, "example"), None);
        assert_eq!(
            *backend.1.lock().unwrap(),
            Some((account, "synthetic".into()))
        );
        assert!(!serde_json::to_string(&store).unwrap().contains("synthetic"));
        assert!(
            resolve(
                CredentialStoreMode::File,
                Some(store.credentials["example"].clone())
            )
            .is_none()
        );
    }

    #[test]
    fn missing_keyring_never_downgrades_a_reference_or_explicit_keyring_mode() {
        for mode in [CredentialStoreMode::Auto, CredentialStoreMode::Keyring] {
            let mut store = CredentialStore::default();
            if mode == CredentialStoreMode::Auto {
                store
                    .set_api_key("example", marker_for_provider("previous"))
                    .unwrap();
            }
            let e =
                stage(&Memory::default(), mode, &mut store, "example", "synthetic").unwrap_err();
            assert!(!format!("{e:#}").contains("synthetic"));
        }
    }

    #[test]
    fn file_mode_does_not_write_to_keyring() {
        let mut store = CredentialStore::default();
        let backend = Memory(true, Mutex::default());
        assert_eq!(
            stage(
                &backend,
                CredentialStoreMode::File,
                &mut store,
                "example",
                "synthetic"
            )
            .unwrap(),
            None
        );
        assert!(backend.1.lock().unwrap().is_none());
        assert_eq!(store.credentials["example"], "synthetic");
    }
}
