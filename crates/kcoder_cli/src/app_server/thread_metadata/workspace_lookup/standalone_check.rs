//! A fresh, conservative observation of one Studio-created chat per directory.
use super::*;

const UNAVAILABLE: &str = "THREAD_STANDALONE_CHECK_UNAVAILABLE";
const MAX_PROJECT_ENTRIES: usize = 512;

#[derive(Deserialize)]
struct CompletedCreation {
    thread: kcoder_app_protocol::Thread,
}

/// Recheck the current directory, receipt and history. A previous idle
/// observation, a cached summary or a generated name alone never suffices.
pub fn verified_standalone_thread(profile: &Path, cwd: &Path) -> Result<String> {
    let reader = ProfileWorkspaceLookup::capture(profile)?;
    let cancel = CancellationToken::new();
    let projects = reader.projects()?.context(UNAVAILABLE)?;
    let addresses = WorkspaceIdentity::observe_addresses(&reader.profile)?;
    let page = PageRead {
        projects: &projects,
        addresses: &addresses,
        cancel: &cancel,
    };
    let project = kcoder_config::Settings::project_data_dir_at(profile, cwd)?;
    let name = project.file_name().context(UNAVAILABLE)?;
    let mut remaining = MAX_PAGE_BYTES;
    let candidate = reader.checked_project(page, name, &mut remaining)?;
    ensure!(Path::new(&candidate.workspace_path) == cwd, UNAVAILABLE);
    reader.verify_check(page)?;
    Ok(candidate.thread_id)
}

impl ProfileWorkspaceLookup {
    fn verify_check(&self, page: PageRead<'_>) -> Result<()> {
        self.verify(page.cancel)?;
        page.addresses.verify(&self.profile)?;
        ensure!(
            page.projects.directory_identity()?
                == self
                    .projects()?
                    .context(UNAVAILABLE)?
                    .directory_identity()?,
            UNAVAILABLE
        );
        Ok(())
    }

    pub fn check_standalone(
        &self,
        params: StandaloneThreadCheckParams,
        cancel: &CancellationToken,
    ) -> Result<StandaloneThreadCheckResult> {
        params.validate().map_err(anyhow::Error::msg)?;
        self.verify(cancel)?;
        let mut result = StandaloneThreadCheckResult {
            thread_id: params.thread_id,
            checked: vec![],
        };
        let Some(projects) = self.projects()? else {
            return Ok(result);
        };
        let addresses = WorkspaceIdentity::observe_addresses(&self.profile)?;
        let page = PageRead {
            projects: &projects,
            addresses: &addresses,
            cancel,
        };
        let stamp = projects.directory_metadata()?.modified()?;
        let mut matches = HashMap::new();
        let wanted: HashSet<_> = params.anchors.iter().map(String::as_str).collect();
        let mut budget = 65_536usize;
        // Locate anchors in one bounded pass, including ambiguous or damaged
        // copies. Only selected anchors undergo the full per-directory check.
        let inventory = projects.visit_entry_names_bounded(MAX_PROJECTS, |name| {
            ensure!(!cancel.is_cancelled(), UNAVAILABLE);
            if !could_store_standalone(name) {
                return Ok(());
            }
            let project = projects.open_entry_handle(name)?.open_child_directory()?;
            project.visit_entry_names_bounded(MAX_PROJECT_ENTRIES, |leaf| {
                budget = budget.checked_sub(1).context(UNAVAILABLE)?;
                if let Some(id) = leaf.to_str().and_then(|s| s.strip_suffix(".jsonl"))
                    && wanted.contains(id)
                {
                    matches
                        .entry(id.to_owned())
                        .and_modify(|value| *value = None)
                        .or_insert_with(|| Some(name.to_owned()));
                }
                Ok(())
            })
        });
        // A partial inventory cannot rule out duplicate anchors. Supply no
        // exclusions, keeping the caller's ordinary workspace reads mandatory.
        if inventory.is_err() {
            self.verify_check(page)?;
            return Ok(result);
        }
        let mut remaining = MAX_PAGE_BYTES;
        for anchor in params.anchors {
            self.verify(cancel)?;
            let Some(Some(name)) = matches.remove(&anchor) else {
                continue;
            };
            if anchor != result.thread_id
                && let Ok(candidate) = self.checked_project(page, &name, &mut remaining)
                && candidate.thread_id == anchor
            {
                result.checked.push(candidate);
            }
        }
        self.verify_check(page)?;
        ensure!(
            projects.directory_metadata()?.modified()? == stamp,
            UNAVAILABLE
        );
        Ok(result)
    }

    fn checked_project(
        &self,
        page: PageRead<'_>,
        name: &OsStr,
        remaining: &mut u64,
    ) -> Result<StandaloneThreadCheckEntry> {
        self.verify(page.cancel)?;
        ensure!(
            std::env::var_os("KCODER_HISTORY_DIR").is_none(),
            UNAVAILABLE
        );
        let project = page.projects.open_child(name, false)?;
        let stamp = project.native_facts()?;
        let (client, creations) =
            open_project_creations(page.projects, name)?.context(UNAVAILABLE)?;
        let buckets = creations.entry_names_bounded(2)?;
        let [bucket] = buckets.as_slice() else {
            anyhow::bail!(UNAVAILABLE)
        };
        ensure!(bucket.to_str().is_some_and(valid_sha), UNAVAILABLE);
        let receipts = creations.open_child(bucket, false)?;
        let receipt_stamp = receipts.native_facts()?;
        let mut leaves = receipts.entry_names_bounded(3)?;
        leaves.retain(|name| name != "creation.lock");
        let [file] = leaves.as_slice() else {
            anyhow::bail!(UNAVAILABLE)
        };
        let (bytes, _) = read_metadata(&receipts, file, remaining)?;
        let receipt = parse_creation_receipt(&bytes, bucket, file)?;
        let CompletedCreation { thread } = serde_json::from_slice(&bytes)?;
        ensure!(
            thread.session_mode.unwrap_or_default()
                == kcoder_app_protocol::ThreadSessionMode::Default
                && thread.channel_task_source.is_none()
                && thread.parent.is_none()
                && thread.metadata.parent.is_none()
                && thread.archived_at.is_none()
                && thread.metadata.archived_at.is_none()
                && thread.settings_template.is_none(),
            UNAVAILABLE
        );
        let cwd = PathBuf::from(&receipt.workspace);
        ensure!(
            standalone_suffix(&cwd).is_some()
                && receipt.initial_creation_sha256.is_some()
                && dunce::canonicalize(&cwd)? == cwd,
            UNAVAILABLE
        );
        let directory = PrivateDirectory::open_existing(&cwd)?;
        let owner = directory.directory_identity()?;
        let selected = kcoder_config::Settings::project_data_dir_at(&self.path, &cwd)?;
        ensure!(selected.file_name() == Some(name), UNAVAILABLE);
        let compat = kcoder_config::Settings::project_data_dirs_for_read_observed(
            &self.path,
            page.addresses,
            &cwd,
        )?;
        for path in super::super::super::history_scan_roots(&selected, &selected, &compat) {
            if path != selected {
                match page
                    .projects
                    .open_entry_handle(path.file_name().context(UNAVAILABLE)?)
                {
                    Err(error) if missing(&error) => (),
                    _ => anyhow::bail!(UNAVAILABLE),
                }
            }
        }
        let row = self
            .standalone_candidate_in(page, name, &client, receipt, remaining, None)?
            .context(UNAVAILABLE)?;
        ensure!(
            Path::new(&row.workspace_path) == cwd && row.archived_at.is_none(),
            UNAVAILABLE
        );
        let history = format!("{}.jsonl", row.thread_id);
        let mut seen = false;
        project.visit_entry_names_bounded(MAX_PROJECT_ENTRIES, |leaf| {
            let value = leaf.to_str().context(UNAVAILABLE)?;
            if value.to_ascii_lowercase().ends_with(".jsonl") {
                ensure!(!seen && value == history, UNAVAILABLE);
                seen = true;
            }
            Ok(())
        })?;
        ensure!(seen, UNAVAILABLE);
        let state = project.open_child(OsStr::new(&row.thread_id), false)?;
        let (bytes, _) = read_metadata(&state, OsStr::new("state.json"), remaining)?;
        let path = selected.join(&history);
        let metadata = PreparedSessionMetadata::from_sidecar_bytes(
            &path,
            &path.with_extension("state.json"),
            &bytes,
        )?;
        ensure!(
            metadata.session_mode() == kcoder_state::SessionMode::Default
                && !metadata.has_native_subagent_outbox()
                && !metadata.has_legacy_channel_source()
                && metadata.base_cwd() == Some(cwd.as_path()),
            UNAVAILABLE
        );
        // This loader refuses pending transactions and never loads credentials,
        // repairs state, runs Hooks or initializes missing settings.
        let loaded = kcoder_config::SettingsLoader::new(&cwd)
            .with_config_dir(&self.path)
            .load_read_only_configuration()?;
        ensure!(
            loaded.settings.history_enabled
                && loaded.settings.history_directory.is_none()
                && original_profile_root(&loaded.paths)? == self.path
                && PrivateDirectory::open_existing(&cwd)?.directory_identity()? == owner
                && page.projects.open_child(name, false)?.native_facts()? == stamp
                && receipts.native_facts()? == receipt_stamp,
            UNAVAILABLE
        );
        Ok(StandaloneThreadCheckEntry {
            thread_id: row.thread_id,
            workspace_path: row.workspace_path,
        })
    }
}
