//! Token storage on the existing credential store modes.
//!
//! - `keyring`: the operating-system store (service `kcoder`), account
//!   `knowledge_hub/<tokenRef>`, separate from Provider API key names.
//! - `file`: `<state>/knowledge-hub/tokens/<tokenRef>.json` in an owner-only directory
//!   (not encrypted). `auto` prefers the keyring and falls back to this file.
//!
//! Connection records hold only `tokenRef` and the chosen storage. Refreshes serialize across
//! processes with `<tokenRef>.lock` next to the file entry.
use crate::adapter::TokenPair;
use crate::error::{SourceResult, source_error, storage_error};
use crate::store::{is_not_found, open_private_dir, read_bounded_file};
use anyhow::{Context, Result};
use kcoder_config::{CredentialBackend, CredentialStoreMode, PrivateDirectory};
use kcoder_types::knowledge_hub::{KnowledgeHubErrorCode as Code, KnowledgeHubTokenStorage};
use std::ffi::OsStr;
use std::fs::File;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;
use zeroize::Zeroizing;

/// Credential principal that namespaces Knowledge Hub entries in the OS store.
pub const KNOWLEDGE_HUB_CREDENTIAL_PRINCIPAL: &str = "knowledge_hub";
const MAX_TOKEN_FILE_BYTES: u64 = 64 * 1024;

#[derive(Clone)]
pub struct TokenVault {
    directory: PathBuf,
    mode: CredentialStoreMode,
    keyring: Arc<dyn CredentialBackend>,
}

pub(crate) fn new_token_ref() -> String {
    format!("khtok-{}", uuid::Uuid::new_v4().simple())
}

fn valid_token_ref(token_ref: &str) -> bool {
    token_ref.len() == 38
        && token_ref.starts_with("khtok-")
        && token_ref[6..].bytes().all(|byte| byte.is_ascii_hexdigit())
}

impl TokenVault {
    /// `directory` is `<state>/knowledge-hub/tokens`.
    pub fn new(
        directory: impl Into<PathBuf>,
        mode: CredentialStoreMode,
        keyring: Arc<dyn CredentialBackend>,
    ) -> Self {
        Self {
            directory: directory.into(),
            mode,
            keyring,
        }
    }

    pub fn mode(&self) -> CredentialStoreMode {
        self.mode
    }

    /// Storage for a new token entry under the configured mode. `keyring` never falls back.
    pub fn choose_storage(&self) -> SourceResult<KnowledgeHubTokenStorage> {
        match self.mode {
            CredentialStoreMode::File => Ok(KnowledgeHubTokenStorage::File),
            CredentialStoreMode::Auto if self.keyring.available() => {
                Ok(KnowledgeHubTokenStorage::Keyring)
            }
            CredentialStoreMode::Auto => Ok(KnowledgeHubTokenStorage::File),
            CredentialStoreMode::Keyring if self.keyring.available() => {
                Ok(KnowledgeHubTokenStorage::Keyring)
            }
            CredentialStoreMode::Keyring => Err(source_error(
                Code::ServerError,
                "the operating-system credential store is unavailable on this run target",
            )
            .with_reason("keyringUnavailable")),
        }
    }

    fn account(token_ref: &str) -> String {
        format!("{KNOWLEDGE_HUB_CREDENTIAL_PRINCIPAL}/{token_ref}")
    }

    fn file_name(token_ref: &str) -> String {
        format!("{token_ref}.json")
    }

    fn open_directory(&self) -> Result<PrivateDirectory> {
        open_private_dir(&self.directory)
    }

    pub fn load(
        &self,
        token_ref: &str,
        storage: KnowledgeHubTokenStorage,
    ) -> SourceResult<Option<TokenPair>> {
        self.load_inner(token_ref, storage)
            .map_err(|error| storage_error("token read", error))
    }

    fn load_inner(
        &self,
        token_ref: &str,
        storage: KnowledgeHubTokenStorage,
    ) -> Result<Option<TokenPair>> {
        anyhow::ensure!(valid_token_ref(token_ref), "invalid token reference");
        let bytes = match storage {
            KnowledgeHubTokenStorage::Keyring => {
                anyhow::ensure!(
                    self.mode != CredentialStoreMode::File,
                    "keyring entries are disabled by the file credential store mode"
                );
                self.keyring
                    .get(&Self::account(token_ref))?
                    .map(|secret| Zeroizing::new(secret.into_bytes()))
            }
            KnowledgeHubTokenStorage::File => read_bounded_file(
                &self.open_directory()?,
                &Self::file_name(token_ref),
                MAX_TOKEN_FILE_BYTES,
            )?
            .map(Zeroizing::new),
        };
        let Some(bytes) = bytes else {
            return Ok(None);
        };
        serde_json::from_slice(&bytes)
            .map(Some)
            .context("stored knowledge hub tokens are not valid")
    }

    /// Persist atomically. Returns only after the entry is durable in its store.
    pub fn store(
        &self,
        token_ref: &str,
        storage: KnowledgeHubTokenStorage,
        tokens: &TokenPair,
    ) -> SourceResult<()> {
        self.store_inner(token_ref, storage, tokens)
            .map_err(|error| storage_error("token write", error))
    }

    fn store_inner(
        &self,
        token_ref: &str,
        storage: KnowledgeHubTokenStorage,
        tokens: &TokenPair,
    ) -> Result<()> {
        anyhow::ensure!(valid_token_ref(token_ref), "invalid token reference");
        let bytes = Zeroizing::new(serde_json::to_vec(tokens)?);
        match storage {
            KnowledgeHubTokenStorage::Keyring => {
                let text = Zeroizing::new(String::from_utf8(bytes.to_vec())?);
                self.keyring.set(&Self::account(token_ref), &text)
            }
            KnowledgeHubTokenStorage::File => self
                .open_directory()?
                .atomic_replace(OsStr::new(&Self::file_name(token_ref)), &bytes),
        }
    }

    pub fn delete(&self, token_ref: &str, storage: KnowledgeHubTokenStorage) -> SourceResult<()> {
        self.delete_inner(token_ref, storage)
            .map_err(|error| storage_error("token delete", error))
    }

    fn delete_inner(&self, token_ref: &str, storage: KnowledgeHubTokenStorage) -> Result<()> {
        anyhow::ensure!(valid_token_ref(token_ref), "invalid token reference");
        match storage {
            KnowledgeHubTokenStorage::Keyring => self.keyring.delete(&Self::account(token_ref)),
            KnowledgeHubTokenStorage::File => {
                // The empty `.lock` leaf stays: removing it could let two processes lock
                // different inodes under the same name.
                let directory = self.open_directory()?;
                match directory.remove_regular_file(OsStr::new(&Self::file_name(token_ref))) {
                    Err(error) if !is_not_found(&error) => Err(error),
                    _ => Ok(()),
                }
            }
        }
    }

    /// Cross-process lock for one token entry. Blocking; call from a blocking context.
    /// `None` means another process held it for the whole wait.
    pub fn lock(&self, token_ref: &str, wait: Duration) -> SourceResult<Option<File>> {
        (|| -> Result<Option<File>> {
            anyhow::ensure!(valid_token_ref(token_ref), "invalid token reference");
            self.open_directory()?
                .exclusive_lock_within(OsStr::new(&format!("{token_ref}.lock")), wait)
        })()
        .map_err(|error| storage_error("token lock", error))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct NoKeyring;
    impl CredentialBackend for NoKeyring {
        fn describe(&self) -> String {
            "none".into()
        }
        fn available(&self) -> bool {
            false
        }
        fn get(&self, _: &str) -> Result<Option<String>> {
            anyhow::bail!("unavailable")
        }
        fn set(&self, _: &str, _: &str) -> Result<()> {
            anyhow::bail!("unavailable")
        }
        fn delete(&self, _: &str) -> Result<()> {
            anyhow::bail!("unavailable")
        }
    }

    fn pair() -> TokenPair {
        TokenPair {
            access_token: Zeroizing::new("access-a".into()),
            refresh_token: Zeroizing::new("refresh-a".into()),
            access_expires_at_ms: 1,
            refresh_expires_at_ms: 2,
            session_id: "s".into(),
        }
    }

    #[test]
    fn file_tokens_round_trip_in_an_owner_only_directory() {
        let temp = tempfile::tempdir().unwrap();
        let vault = TokenVault::new(
            temp.path().join("tokens"),
            CredentialStoreMode::Auto,
            Arc::new(NoKeyring),
        );
        let storage = vault.choose_storage().unwrap();
        assert_eq!(storage, KnowledgeHubTokenStorage::File);
        let token_ref = new_token_ref();
        vault.store(&token_ref, storage, &pair()).unwrap();
        assert_eq!(vault.load(&token_ref, storage).unwrap(), Some(pair()));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(temp.path().join("tokens"))
                .unwrap()
                .permissions()
                .mode();
            assert_eq!(mode & 0o777, 0o700);
        }
        vault.delete(&token_ref, storage).unwrap();
        assert_eq!(vault.load(&token_ref, storage).unwrap(), None);
        assert!(format!("{:?}", pair()).find("access-a").is_none());
    }

    #[test]
    fn keyring_mode_never_falls_back_to_a_file() {
        let temp = tempfile::tempdir().unwrap();
        let vault = TokenVault::new(
            temp.path(),
            CredentialStoreMode::Keyring,
            Arc::new(NoKeyring),
        );
        let error = vault.choose_storage().unwrap_err();
        assert!(error.has_reason("keyringUnavailable"));
        assert!(
            vault
                .load("../escape", KnowledgeHubTokenStorage::File)
                .is_err()
        );
    }
}
