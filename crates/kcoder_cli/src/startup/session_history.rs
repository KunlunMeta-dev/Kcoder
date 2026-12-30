//! The CLI's original session history selection and mode gates.
use anyhow::{Result, bail};
use kcoder_config::Settings;
use kcoder_state::AppState;
use std::path::PathBuf;

pub fn history_dir_for_session(settings: &Settings, cwd: &std::path::Path) -> Result<PathBuf> {
    if settings.history_directory.is_some() || std::env::var_os("KCODER_HISTORY_DIR").is_some() {
        settings.history_dir()
    } else {
        Settings::project_data_dir(cwd)
    }
}

pub fn history_dirs_for_read(settings: &Settings, cwd: &std::path::Path) -> Result<Vec<PathBuf>> {
    if settings.history_directory.is_some() || std::env::var_os("KCODER_HISTORY_DIR").is_some() {
        return settings.history_dir().map(|dir| vec![dir]);
    }
    Settings::project_data_dirs_for_read(cwd)
}

pub fn apply_cli_orchestrate_mode(state: &AppState, requested: bool, resumed: bool) -> Result<()> {
    if !requested {
        return Ok(());
    }
    if resumed && state.session_mode().is_default() {
        bail!(
            "cannot combine --orchestrate with a resumed default session; start a new session or resume an existing Orchestrate session without the flag"
        );
    }
    if state.session_mode().is_orchestrate() {
        return Ok(());
    }
    state.enter_orchestrate_before_first_message()?;
    Ok(())
}

pub fn resolve_resume_history_path(
    settings: &Settings,
    cwd: &std::path::Path,
    resume: &str,
) -> Result<PathBuf> {
    let history_dirs = history_dirs_for_read(settings, cwd)?;
    let profile = Settings::config_dir()?;
    let current = std::fs::canonicalize(cwd)?;
    if resume != "latest"
        && let Some(path) = exact_history_path(&history_dirs, resume, &profile, &current)?
    {
        return Ok(path);
    }
    // Legacy buckets and explicit history roots can contain several projects.
    // Check membership before taking the newest entry or resolving a prefix.
    let mut candidates = Vec::new();
    for dir in &history_dirs {
        candidates.extend(kcoder_state::recent_session_candidates(dir)?);
    }
    candidates.sort_by(|a, b| b.2.cmp(&a.2).then_with(|| b.1.cmp(&a.1)));
    let mut matches = Vec::new();
    for (id, path, _) in candidates {
        if resume != "latest" && !id.starts_with(resume) {
            continue;
        }
        if !belongs_to_workspace(&path, &profile, &current)
            || !kcoder_state::load_history(&path).is_ok_and(|entries| !entries.is_empty())
        {
            continue;
        }
        if resume == "latest" {
            return Ok(path);
        }
        matches.push(path);
    }
    match matches.len() {
        1 => Ok(matches.remove(0)),
        0 if resume == "latest" => bail!(
            "no sessions found with a verified workspace matching {}. Open /resume to choose a session or start a new one.",
            cwd.display()
        ),
        0 => bail!("no session matching '{resume}' in {}", cwd.display()),
        n => bail!("session prefix '{resume}' is ambiguous ({n} matches)"),
    }
}

fn belongs_to_workspace(
    path: &std::path::Path,
    profile: &std::path::Path,
    current: &std::path::Path,
) -> bool {
    let Ok(Some(base)) = kcoder_state::history_persisted_base_cwd(path) else {
        return false;
    };
    if !base.is_absolute() {
        return false;
    }
    if std::fs::canonicalize(&base).is_ok_and(|path| path == current) {
        return true;
    }
    kcoder_state::resolve_session_workspace(profile, &base)
        .is_ok_and(|resolved| std::fs::canonicalize(resolved).is_ok_and(|path| path == current))
}

fn exact_history_path(
    history_dirs: &[PathBuf],
    session: &str,
    profile: &std::path::Path,
    current: &std::path::Path,
) -> Result<Option<PathBuf>> {
    let filename = format!(
        "{}.jsonl",
        kcoder_state::artifact_id_path_component(session)
    );
    let mut found = false;
    for dir in history_dirs {
        let path = dir.join(&filename);
        if path.is_file() {
            found = true;
            if belongs_to_workspace(&path, profile, current) {
                return Ok(Some(path));
            }
        }
    }
    if found {
        bail!(
            "The requested KCoder session does not have a verified workspace matching this directory"
        )
    }
    Ok(None)
}

pub fn resolve_exact_resume_history_path(
    settings: &Settings,
    cwd: &std::path::Path,
    thread: &str,
) -> Result<PathBuf> {
    exact_history_path(
        &history_dirs_for_read(settings, cwd)?,
        thread,
        &Settings::config_dir()?,
        &std::fs::canonicalize(cwd)?,
    )?
    .ok_or_else(|| anyhow::anyhow!("The requested KCoder session is unavailable in this workspace"))
}

/// Recheck the prepared state so a sidecar change between discovery and
/// restoration cannot install another project's working directory or messages.
pub fn resume_in_workspace(
    state: &AppState,
    profile: &std::path::Path,
    path: &std::path::Path,
) -> Result<usize> {
    let mut prepared = kcoder_state::prepare_session_resume(path)?;
    prepared.resolve_workspace_addresses(profile)?;
    let current = std::fs::canonicalize(state.base_cwd())?;
    anyhow::ensure!(
        prepared
            .persisted_base_cwd()
            .is_some_and(|base| base.is_absolute()
                && std::fs::canonicalize(base).is_ok_and(|path| path == current)),
        "Cannot verify the original workspace of this session. Choose a session from the current directory."
    );
    state.apply_prepared_session_resume(prepared)
}

pub fn initial_history_path(settings: &Settings, state: &AppState) -> Option<PathBuf> {
    if !settings.history_enabled {
        return None;
    }
    let directory = history_dir_for_session(settings, &state.cwd()).ok()?;
    Some(directory.join(format!(
        "{}.jsonl",
        kcoder_state::artifact_id_path_component(&state.session_id())
    )))
}

pub fn configure_history_path(settings: &Settings, state: &AppState) {
    if let Some(history_path) = initial_history_path(settings, state) {
        state.with_history_path(history_path);
    }
}
