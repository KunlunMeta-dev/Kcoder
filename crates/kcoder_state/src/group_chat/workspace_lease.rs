//! Shared workspace identity guard; each running room holds its own exclusive session lease.

use super::binding::is_occupied;
use anyhow::{Context, Result, ensure};
use kcoder_config::{
    PortableLeaseIdentity, PrivateDirectory, PrivateLeaseMode, VerifiedPrivateLease,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    ffi::{OsStr, OsString},
    fs::File,
    io::{ErrorKind, Read},
    path::{Path, PathBuf},
};

const RUNTIME_DIRECTORY: &str = "group-runtime";
const MAX_BINDING_BYTES: u64 = 4096;

#[derive(Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Binding {
    workspace: String,
    lock: PortableLeaseIdentity,
}

/// Held with the room lease through the final blocked workspace operation.
pub struct GroupWorkspaceLease {
    profile: PrivateDirectory,
    directory: PrivateDirectory,
    directory_identity: String,
    workspace: PathBuf,
    workspace_identity: String,
    lease_name: OsString,
    lease: VerifiedPrivateLease,
    binding_name: OsString,
    binding_file: File,
    binding_identity: PortableLeaseIdentity,
}

impl GroupWorkspaceLease {
    /// The caller supplies the authenticated Native profile handle, never a
    /// client path or scope label. Workspace aliases share the inode key.
    pub fn acquire(profile: &PrivateDirectory, workspace: &Path) -> Result<Option<Self>> {
        profile.verify_private_directory()?;
        let workspace = dunce::canonicalize(workspace)?;
        let workspace_identity =
            PrivateDirectory::open_existing(&workspace)?.directory_identity()?;
        let name = OsStr::new(RUNTIME_DIRECTORY);
        let directory = match profile.open_entry_handle(name) {
            Ok(entry) => entry.open_child_directory()?,
            Err(error) if missing(&error) => match profile.create_private_child(name) {
                Ok(directory) => directory,
                Err(error) if is_occupied(&error) => {
                    profile.open_entry_handle(name)?.open_child_directory()?
                }
                Err(error) => return Err(error),
            },
            Err(error) => return Err(error),
        };
        directory.verify_private_directory()?;
        let directory_identity = directory.directory_identity()?;
        let key = format!("{:x}", Sha256::digest(workspace_identity.as_bytes()));
        let lease_name: OsString = format!("{key}.lease").into();
        let binding_name: OsString = format!("{key}.json").into();
        let lock = match directory.portable_regular_identity(&lease_name) {
            Ok(identity) => identity,
            Err(error) if missing(&error) => {
                // An already published identity cannot be silently replaced.
                ensure!(
                    matches!(directory.open_single_link_regular_file(&binding_name), Err(error) if missing(&error)),
                    "workspace group lease is missing"
                );
                match directory.open_read_write_file(&lease_name, true) {
                    Ok(_) => {}
                    Err(error) if is_occupied(&error) => {}
                    Err(error) => return Err(error),
                }
                directory.portable_regular_identity(&lease_name)?
            }
            Err(error) => return Err(error),
        };
        let Some(lease) =
            directory.try_existing_portable_lock(&lease_name, &lock, PrivateLeaseMode::Shared)?
        else {
            return Ok(None);
        };
        let expected = Binding {
            workspace: workspace_identity.clone(),
            lock,
        };
        let mut binding_file = match directory.open_single_link_regular_file(&binding_name) {
            Ok(file) => file,
            Err(error) if missing(&error) => {
                let bytes = serde_json::to_vec(&expected)?;
                let publication = directory.atomic_publish_from_reader(
                    &binding_name,
                    &mut bytes.as_slice(),
                    false,
                    || {
                        verify_namespace(profile, &directory_identity)?;
                        ensure!(
                            directory.portable_regular_identity(&lease_name)? == expected.lock,
                            "workspace group lease changed"
                        );
                        Ok(())
                    },
                );
                // Concurrent first opens may publish the same identity. Always
                // verify the winning binding from its pinned handle below.
                if let Err(error) = publication
                    && !is_occupied(&error)
                {
                    return Err(error);
                }
                directory.open_single_link_regular_file(&binding_name)?
            }
            Err(error) => return Err(error),
        };
        let mut bytes = Vec::new();
        (&mut binding_file)
            .take(MAX_BINDING_BYTES + 1)
            .read_to_end(&mut bytes)?;
        ensure!(
            bytes.len() as u64 <= MAX_BINDING_BYTES,
            "workspace group binding too large"
        );
        ensure!(
            serde_json::from_slice::<Binding>(&bytes)? == expected,
            "workspace group lease identity changed"
        );
        let binding_identity = directory.portable_regular_handle_identity(&binding_file)?;
        let owned = Self {
            profile: profile.duplicate_handle()?,
            directory,
            directory_identity,
            workspace,
            workspace_identity,
            lease_name,
            lease,
            binding_name,
            binding_file,
            binding_identity,
        };
        owned.verify_workspace(&owned.workspace)?;
        Ok(Some(owned))
    }

    pub(super) fn verify_workspace(&self, workspace: &Path) -> Result<()> {
        verify_namespace(&self.profile, &self.directory_identity)?;
        let current = PrivateDirectory::open_existing(&self.workspace)?;
        ensure!(
            workspace == self.workspace
                && current.directory_identity()? == self.workspace_identity
                && self.directory.portable_regular_identity(&self.lease_name)?
                    == *self.lease.identity()
                && self
                    .directory
                    .portable_regular_identity(&self.binding_name)?
                    == self.binding_identity
                && self
                    .directory
                    .portable_regular_handle_identity(&self.binding_file)?
                    == self.binding_identity,
            "workspace group ownership changed"
        );
        Ok(())
    }
}

fn verify_namespace(profile: &PrivateDirectory, identity: &str) -> Result<()> {
    profile.verify_private_directory()?;
    let directory = profile
        .open_entry_handle(OsStr::new(RUNTIME_DIRECTORY))?
        .open_child_directory()
        .context("workspace group namespace unavailable")?;
    directory.verify_private_directory()?;
    ensure!(
        directory.directory_identity()? == identity,
        "workspace group namespace changed"
    );
    Ok(())
}

fn missing(error: &anyhow::Error) -> bool {
    error.chain().any(|cause| {
        cause
            .downcast_ref::<std::io::Error>()
            .is_some_and(|error| error.kind() == ErrorKind::NotFound)
    })
}

#[cfg(test)]
mod tests;
