use anyhow::{Context, Result};
use serde_json::Value;
use std::path::Path;

#[path = "knowledge_requests/read_compat.rs"]
mod read_compat;

pub(super) fn authorize_evidence_write(path: &Path, cwd: &Path, requires_read: bool) -> Result<()> {
    let profile = path
        .parent()
        .context("knowledge profile storage unavailable")?;
    if let Some(observed) = super::integrations::core::ObservedReadScope::capture(profile, cwd)? {
        if requires_read {
            super::integrations::knowledge::authorize_observed_wiki_read(&observed)?;
        }
        super::integrations::knowledge::authorize_observed_wiki_write(&observed)?;
    }
    Ok(())
}

pub(super) fn request_owned(path: &Path, cwd: &Path, method: &str, params: Value) -> Result<Value> {
    use kcoder_app_protocol::knowledge_method as methods;
    if matches!(method, methods::CREATE | methods::IMPORT_TEXT) {
        authorize_evidence_write(path, cwd, method == methods::IMPORT_TEXT)?;
    }
    if read_compat::supports(method) {
        let profile = path
            .parent()
            .context("knowledge profile storage unavailable")?;
        if let Some(observed) =
            crate::app_server::integrations::core::ObservedReadScope::capture(profile, cwd)?
        {
            return read_compat::request(path, method, params, &observed);
        }
    }
    kcoder_knowledge_rpc::knowledge_requests::request(path, method, params)
}
