//! A target-owned lifecycle locator, never an execution or delegation permit.
use super::*;
use serde::{Deserialize, Serialize};
use std::{ffi::OsStr, io::Read};

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Revision {
    schema_version: u32,
    owner: IntegrationOwner,
    identity_generation: String,
    target_revision: String,
}

pub(super) fn name(scope: &IntegrationScope) -> Result<String> {
    Ok(format!(
        "native-lifecycle-{:x}.json",
        Sha256::digest(serde_json::to_vec(&(
            IntegrationOwner::from(scope),
            &scope.identity_generation
        ))?)
    ))
}

pub(super) fn read(
    profile: &PrivateDirectory,
    scope: &IntegrationScope,
    filename: &str,
) -> Result<Option<String>> {
    // The captured locator is immutable; file contents and authority remain live reads.
    let file = match profile.open_single_link_regular_file(OsStr::new(filename)) {
        Ok(file) => file,
        Err(error)
            if error.chain().any(|cause| {
                cause
                    .downcast_ref::<std::io::Error>()
                    .is_some_and(|error| error.kind() == std::io::ErrorKind::NotFound)
            }) =>
        {
            return Ok(None);
        }
        Err(error) => return Err(error),
    };
    let mut bytes = Vec::new();
    file.take(4097).read_to_end(&mut bytes)?;
    ensure!(
        bytes.len() <= 4096,
        "INTEGRATION_LIFECYCLE_REVISION_INVALID"
    );
    let record: Revision = serde_json::from_slice(&bytes)?;
    ensure!(
        record.schema_version == 1
            && record.owner == IntegrationOwner::from(scope)
            && record.identity_generation == scope.identity_generation,
        "INTEGRATION_LIFECYCLE_OWNER_CHANGED"
    );
    let mut candidate = scope.clone();
    candidate.target_revision = record.target_revision.clone();
    candidate.validate()?;
    Ok(Some(record.target_revision))
}

impl NativeIntegrationContext {
    fn lifecycle_lock(&self) -> Result<kcoder_config::PrivateFileLock> {
        let name = format!("{}.lock", self.lifecycle_revision_name);
        // A context that has observed this epoch can only read it. Release
        // explicitly even when a concurrently forked child inherited the file.
        let lease = if self.lifecycle_revision_required {
            self.profile.try_shared_lock_guard(OsStr::new(&name))?
        } else {
            self.profile.try_exclusive_lock_guard(OsStr::new(&name))?
        };
        lease.context("INTEGRATION_LIFECYCLE_WRITER_BUSY")
    }

    /// The authenticated Native handshake pins the existing lifecycle epoch.
    /// Model revisions remain independently checked by task admission.
    pub fn pin_lifecycle_revision(&mut self) -> Result<()> {
        self.verify()?;
        let filename = &self.lifecycle_revision_name;
        let _lock = self.lifecycle_lock()?;
        let current = read(&self.profile, &self.scope, filename)?;
        if self.lifecycle_revision_required {
            ensure!(
                current.as_ref() == Some(&self.scope.target_revision),
                "INTEGRATION_LIFECYCLE_REVISION_CHANGED"
            );
            return Ok(());
        }
        if let Some(revision) = current {
            self.scope.target_revision = revision;
            self.lifecycle_revision_required = true;
            return Ok(());
        }
        let record = Revision {
            schema_version: 1,
            owner: IntegrationOwner::from(&self.scope),
            identity_generation: self.scope.identity_generation.clone(),
            target_revision: self.scope.target_revision.clone(),
        };
        self.profile
            .atomic_replace(OsStr::new(filename), &serde_json::to_vec(&record)?)?;
        self.lifecycle_revision_required = true;
        self.verify()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn inherited_lifecycle_file_does_not_block_the_next_pin() -> Result<()> {
        let root = tempfile::tempdir()?;
        let profile = root.path().join("profile");
        let workspace = root.path().join("workspace");
        PrivateDirectory::open_or_create(&profile)?;
        PrivateDirectory::open_or_create(&workspace)?;
        let mut native = NativeIntegrationContext::capture(&profile, &workspace, "ui", "model")?;
        let writer = native.lifecycle_lock()?;
        // A child between fork and exec retains the same open file description.
        let inherited = writer.try_clone()?;
        assert_eq!(
            native.pin_lifecycle_revision().unwrap_err().to_string(),
            "INTEGRATION_LIFECYCLE_WRITER_BUSY"
        );
        drop(writer);
        native.pin_lifecycle_revision()?;
        let reader = native.lifecycle_lock()?;
        let inherited_reader = reader.try_clone()?;
        drop(reader);
        let lock_name = format!("{}.lock", native.lifecycle_revision_name);
        assert!(
            native
                .profile
                .try_exclusive_lock_guard(OsStr::new(&lock_name))?
                .is_some()
        );
        assert!(inherited.metadata().is_ok() && inherited_reader.metadata().is_ok());
        Ok(())
    }

    #[test]
    fn pinned_lifecycle_shares_readers_but_never_bypasses_a_writer() -> Result<()> {
        let root = tempfile::tempdir()?;
        let profile = root.path().join("profile");
        let workspace = root.path().join("workspace");
        PrivateDirectory::open_or_create(&profile)?;
        PrivateDirectory::open_or_create(&workspace)?;
        let mut native = NativeIntegrationContext::capture(&profile, &workspace, "ui", "model")?;
        let lock_name = format!("{}.lock", native.lifecycle_revision_name);
        let reader = native
            .profile
            .try_shared_lock_guard(OsStr::new(&lock_name))?
            .unwrap();
        assert_eq!(
            native.pin_lifecycle_revision().unwrap_err().to_string(),
            "INTEGRATION_LIFECYCLE_WRITER_BUSY"
        );
        assert!(!profile.join(&native.lifecycle_revision_name).exists());
        drop(reader);
        native.pin_lifecycle_revision()?;
        let record = profile.join(&native.lifecycle_revision_name);
        let original = std::fs::read(&record)?;
        let identity = native
            .profile
            .regular_file_identity(OsStr::new(&native.lifecycle_revision_name))?;
        let reader = native
            .profile
            .try_shared_lock_guard(OsStr::new(&lock_name))?
            .unwrap();
        native.pin_lifecycle_revision()?;
        let mut reopened = NativeIntegrationContext::capture_existing(
            &profile,
            &workspace,
            "reopen",
            "other-model",
        )?;
        reopened.pin_lifecycle_revision()?;
        assert_eq!(reopened.scope(), native.scope());
        assert_eq!(std::fs::read(&record)?, original);
        assert_eq!(
            native
                .profile
                .regular_file_identity(OsStr::new(&native.lifecycle_revision_name))?,
            identity
        );
        drop(reader);
        let _writer = native
            .profile
            .try_exclusive_lock_guard(OsStr::new(&lock_name))?
            .unwrap();
        assert_eq!(
            reopened.pin_lifecycle_revision().unwrap_err().to_string(),
            "INTEGRATION_LIFECYCLE_WRITER_BUSY"
        );
        Ok(())
    }

    #[test]
    fn removing_an_observed_lifecycle_locator_cannot_downgrade_a_live_context() -> Result<()> {
        let root = tempfile::tempdir()?;
        let profile = root.path().join("profile");
        let workspace = root.path().join("workspace");
        PrivateDirectory::open_or_create(&profile)?;
        PrivateDirectory::open_or_create(&workspace)?;
        let legacy = Arc::new(NativeIntegrationContext::capture(
            &profile, &workspace, "ui", "model",
        )?);
        let retained_legacy = legacy.retain_for_checked_operation()?;
        assert!(!Arc::ptr_eq(&legacy, &retained_legacy));
        let mut native = NativeIntegrationContext::capture(&profile, &workspace, "ui", "model")?;
        native.pin_lifecycle_revision()?;
        let reopened = Arc::new(NativeIntegrationContext::capture_existing(
            &profile,
            &workspace,
            "reopen",
            "other-model",
        )?);
        let retained = reopened.retain_for_checked_operation()?;
        assert!(Arc::ptr_eq(&reopened, &retained));
        std::fs::remove_file(profile.join(name(native.scope())?))?;
        assert!(native.verify().is_err());
        assert!(reopened.verify().is_err());
        assert!(retained.verify().is_err());
        assert!(
            native
                .refresh_configuration_revision("new-model".into())
                .is_err()
        );
        Ok(())
    }

    #[test]
    fn lifecycle_survives_model_revision_and_reopen_without_bypassing_identity() -> Result<()> {
        let root = tempfile::tempdir()?;
        let profile = root.path().join("profile");
        let workspace = root.path().join("workspace");
        PrivateDirectory::open_or_create(&profile)?;
        PrivateDirectory::open_or_create(&workspace)?;
        let mut native =
            NativeIntegrationContext::capture(&profile, &workspace, "ui", "model-one")?;
        native.pin_lifecycle_revision()?;
        let original = native.scope().clone();
        let original_name = native.lifecycle_revision_name.clone();
        native.refresh_configuration_revision("model-two".into())?;
        assert_eq!(native.scope(), &original);
        assert_eq!(native.lifecycle_revision_name, original_name);
        assert_eq!(native.lifecycle_revision_name, name(native.scope())?);
        let reopened = NativeIntegrationContext::capture_existing(
            &profile,
            &workspace,
            "reopen",
            "model-three",
        )?;
        reopened.validate_scope(&original)?;
        let mut forged = original.clone();
        forged.target_revision = "caller-selected-revision".into();
        assert!(reopened.validate_scope(&forged).is_err());
        let revision = native.identity.snapshot(&native.profile)?.revision;
        native.identity.disable(
            &native.profile,
            "original-revoke",
            revision,
            1_793_612_000_000,
        )?;
        assert!(native.verify().is_err());
        assert!(reopened.verify().is_err());
        Ok(())
    }
}
