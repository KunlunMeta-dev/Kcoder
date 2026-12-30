//! Only the foreground text queue opts into these restart fences. The lock
//! proves scheduler ownership, never whether a request reached the provider.
use anyhow::{Result, ensure};
use kcoder_cli_storage::private_files::hex_sha256;
use kcoder_config::{PrivateDirectory, PrivateFileLock};
use kcoder_state::continuous_work::{
    ClaimReceipt, ClaimSettlement, ContinuousWorkStore, HostWorkScope,
};
use std::ffi::OsStr;

pub(crate) struct TextLease {
    _guard: PrivateFileLock,
    prefix: String,
}

impl TextLease {
    pub(crate) fn acquire(
        host: &HostWorkScope,
        work: &str,
        thread: &str,
        create: bool,
    ) -> Result<Option<Self>> {
        host.verify()?;
        let profile = PrivateDirectory::open_existing(host.profile_path())?;
        let id = hex_sha256(&serde_json::to_vec(&(host.scope(), work, thread))?);
        let name = format!(".work-text-{id}.lock");
        let leaf = OsStr::new(&name);
        let lock = if create {
            profile.try_exclusive_lock_guard(leaf)?
        } else {
            profile
                .try_existing_exclusive_lock(leaf)?
                .map(PrivateFileLock::from_locked)
        };
        let Some(guard) = lock else { return Ok(None) };
        let identity = PrivateDirectory::identity_of_file(guard.file())?;
        ensure!(
            PrivateDirectory::same_file_identity(&identity, &profile.regular_file_identity(leaf)?),
            "CONTINUOUS_WORK_TEXT_LEASE_CHANGED"
        );
        host.verify()?;
        let fingerprint = hex_sha256(&serde_json::to_vec(&(id, identity))?);
        Ok(Some(Self {
            _guard: guard,
            prefix: format!("text-v1-{fingerprint}-"),
        }))
    }

    pub(crate) fn claim_id(&self, nonce: &str) -> String {
        format!("{}{nonce}", self.prefix)
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Recovery {
    Unchanged,
    Busy,
    Released,
}

/// Call only from the original resident's idle maintenance path after checking
/// its foreground admission. Never infer death from a PID or an elapsed timeout.
pub(crate) fn release_abandoned(
    host: &HostWorkScope,
    store: &ContinuousWorkStore,
    work: &str,
    thread: &str,
    owner: &ClaimReceipt,
) -> Result<Recovery> {
    if owner.thread_id != thread || !owner.claim_id.starts_with("text-v1-") || owner.released {
        return Ok(Recovery::Unchanged);
    }
    let Some(lease) = TextLease::acquire(host, work, thread, false)? else {
        return Ok(Recovery::Busy);
    };
    if !owner.claim_id.starts_with(&lease.prefix)
        || store.active_claim(host.scope(), work)?.as_ref() != Some(owner)
    {
        return Ok(Recovery::Unchanged);
    }
    // A queued body remains queued. A dispatched body is still a barrier:
    // reconcile_idle marks it unconfirmed, never requeues or applies it.
    store.release_claim(
        host.scope(),
        work,
        &owner.claim_id,
        owner.owner_epoch,
        ClaimSettlement::Abandoned,
    )?;
    Ok(Recovery::Released)
}
