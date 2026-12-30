//! Resolve only the ordinary, profile-backed Studio history used by the
//! authenticated workspace. A project name alone never establishes ownership.
use super::access;
use anyhow::{Context, Result, ensure};
use kcoder_config::Settings;
use kcoder_engine::QueryEngine;
use std::path::{Path, PathBuf};

const UNAVAILABLE: &str = "STANDALONE_CHAT_OWNER_UNAVAILABLE";

fn profile_for_roots(
    settings: &Path,
    cwd: &Path,
    history: &Path,
    client_storage: &Path,
) -> Result<PathBuf> {
    let profile = settings.parent().context(UNAVAILABLE)?;
    ensure!(
        profile.is_absolute() && settings == profile.join("settings.json") && cwd.is_absolute(),
        "{UNAVAILABLE}"
    );
    let project = Settings::project_data_dir_at(profile, cwd)?;
    ensure!(
        history.parent() == Some(project.as_path())
            && client_storage == project.join("client-sessions"),
        "{UNAVAILABLE}"
    );
    Ok(profile.to_owned())
}

pub(in crate::app_server) fn standalone_profile(origin: &QueryEngine) -> Result<PathBuf> {
    {
        let settings = origin
            .settings
            .try_read()
            .map_err(|_| anyhow::anyhow!(UNAVAILABLE))?;
        ensure!(
            settings.history_enabled
                && settings.history_directory.is_none()
                && std::env::var_os("KCODER_HISTORY_DIR").is_none(),
            "{UNAVAILABLE}"
        );
    }
    profile_for_roots(
        &origin.settings_persistence_path().context(UNAVAILABLE)?,
        &origin.state.cwd(),
        &origin.state.history_path().context(UNAVAILABLE)?,
        &origin.durable_client_storage_root().context(UNAVAILABLE)?,
    )
}

pub(in crate::app_server) fn standalone_chat_owner(origin: &QueryEngine) -> Result<String> {
    let profile = standalone_profile(origin)?;
    let cwd = origin.state.cwd();
    let id = kcoder_thread_metadata::workspace_lookup::verified_standalone_thread(&profile, &cwd)?;
    let path = Settings::project_data_dir_at(&profile, &cwd)?.join(format!(
        "{}.jsonl",
        kcoder_state::artifact_id_path_component(&id)
    ));
    let metadata = kcoder_state::prepare_live_task_metadata(&path)?;
    ensure!(
        !metadata.has_legacy_channel_source()
            && !metadata.has_native_subagent_outbox()
            && metadata.workflow_definition_id().is_none()
            && access::persisted_workspace(origin, metadata.base_cwd().context(UNAVAILABLE)?)?
                .canonicalize()?
                == cwd.canonicalize()?,
        "{UNAVAILABLE}"
    );
    Ok(id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn checks_use_only_the_configured_flat_project_and_do_not_create_a_store() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let profile = temp.path().join("profile");
        let cwd = temp.path().join("workspace");
        std::fs::create_dir(&cwd)?;
        let settings = profile.join("settings.json");
        let project = Settings::project_data_dir_at(&profile, &cwd)?;
        let client = project.join("client-sessions");
        let history = project.join("thread.jsonl");
        assert_eq!(
            profile_for_roots(&settings, &cwd, &history, &client)?,
            profile
        );
        for other in [
            profile.join("other.jsonl"),
            project.join("nested/thread.jsonl"),
        ] {
            assert!(profile_for_roots(&settings, &cwd, &other, &client).is_err());
        }
        assert!(profile_for_roots(&settings, &cwd, &history, &profile).is_err());
        assert!(profile_for_roots(&profile.join("custom.json"), &cwd, &history, &client).is_err());
        assert!(!profile.exists());
        Ok(())
    }
}
