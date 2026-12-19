//! Process-wide service instances.
//!
//! Every in-process caller (app-server RPC, the agent tool's host access) must share one
//! [`KnowledgeHubService`] per profile and credential mode. The in-process refresh gate lives
//! in that instance; two instances would refresh the same session concurrently, and Kunlun KB
//! revokes the whole session when an already-rotated refresh token is presented.
use crate::service::{KnowledgeHubService, ServiceOptions};
use kcoder_config::CredentialStoreMode;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};

type ServiceKey = (PathBuf, &'static str);

/// The shared service for `profile` (the KCoder profile directory) and credential mode.
pub fn shared_service(profile: &Path, mode: CredentialStoreMode) -> Arc<KnowledgeHubService> {
    static SERVICES: OnceLock<Mutex<HashMap<ServiceKey, Arc<KnowledgeHubService>>>> =
        OnceLock::new();
    let services = SERVICES.get_or_init(Default::default);
    let mut services = services
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    services
        .entry((profile.to_path_buf(), mode.as_str()))
        .or_insert_with(|| {
            Arc::new(KnowledgeHubService::new(ServiceOptions::for_profile(
                profile, mode,
            )))
        })
        .clone()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn one_instance_per_profile_and_mode() {
        let root = tempfile::tempdir().unwrap();
        let first = shared_service(root.path(), CredentialStoreMode::File);
        let again = shared_service(root.path(), CredentialStoreMode::File);
        assert!(Arc::ptr_eq(&first, &again));
        let other = tempfile::tempdir().unwrap();
        assert!(!Arc::ptr_eq(
            &first,
            &shared_service(other.path(), CredentialStoreMode::File)
        ));
    }
}
