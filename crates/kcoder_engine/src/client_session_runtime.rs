use super::*;

impl QueryEngine {
    /// Directory where session-specific data (history, tool results) is stored.
    pub(super) fn session_dir(&self) -> PathBuf {
        kcoder_state::session_dir_path(
            &self.session_storage_root,
            &self.state.artifact_session_id(),
        )
    }

    /// Stable filesystem identity used by an app-server process to exclude a
    /// second owner of the same live thread. History-backed sessions use the
    /// transcript itself; history-less client sessions use their external
    /// session artifact tree and never write into the workspace.
    pub fn session_lease_target(&self) -> PathBuf {
        self.state
            .history_path()
            .unwrap_or_else(|| self.session_dir().join("session"))
    }

    /// Observe the State lifecycle and effective lease target without waiting.
    /// This is not an external filesystem or source-authorization check.
    pub fn try_matches_session_lease_target(
        &self,
        lifecycle: &kcoder_state::AppStateLifecycleIdentity,
        expected_target: &std::path::Path,
    ) -> kcoder_state::TryLifecycleAccess<()> {
        lifecycle.try_matches_session_lease_target(
            &self.state,
            &self.session_storage_root,
            expected_target,
        )
    }

    /// External transient artifact directory for an arbitrary client session.
    pub fn session_storage_dir_for(&self, session_id: &str) -> PathBuf {
        kcoder_state::session_dir_path(&self.session_storage_root, session_id)
    }

    /// Stable external storage root used by GUI/app-server features. Client mode keeps this
    /// outside the project so worktree metadata and other desktop state never recreate `.kcoder`.
    pub fn client_storage_root(&self) -> PathBuf {
        self.session_storage_root.clone()
    }

    /// Configured persistent client storage candidate, excluding temporary-owned
    /// fallback/ephemeral roots and Interactive workspace storage. This does not
    /// prove private filesystem durability or advertise a protocol capability;
    /// a caller must independently verify the configured account/storage roots.
    pub fn durable_client_storage_root(&self) -> Option<PathBuf> {
        (matches!(
            self.workspace_persistence_mode,
            WorkspacePersistenceMode::Client
        ) && self.client_storage_owner.is_none())
        .then(|| self.session_storage_root.clone())
    }

    /// Current prompt-boundary index used to key checkpoints: the number of
    /// genuine user requests so far (tool-result containers do not count).
    pub(super) fn checkpoint_turn_index(&self) -> u64 {
        self.state
            .shared_messages_with_revision()
            .0
            .iter()
            .filter(|message| crate::context::compact::is_user_request_message(message))
            .count() as u64
    }

    /// Reuse existing shell and end-of-turn observations. They are not file
    /// receipts, so their only effect is to prevent an incomplete restore.
    pub fn note_workspace_changes<'a>(&self, paths: impl IntoIterator<Item = &'a str>) {
        if let Err(error) = self.check_workspace_changes(paths, true) {
            tracing::warn!(%error, "could not record incomplete rewind coverage");
        }
    }

    /// Older sessions may have only the original review artifact. Checking
    /// those paths must not grant authority or mutate the preview revision.
    pub fn verify_rewind_coverage<'a>(
        &self,
        paths: impl IntoIterator<Item = &'a str>,
    ) -> Result<()> {
        self.check_workspace_changes(paths, false)
    }

    fn check_workspace_changes<'a>(
        &self,
        paths: impl IntoIterator<Item = &'a str>,
        record: bool,
    ) -> Result<()> {
        let prompt = self
            .state
            .latest_message_history_id_matching(crate::context::compact::is_user_request_message);
        self.checkpoints.observe_changes(
            self.checkpoint_turn_index(),
            prompt.as_deref(),
            &self.cwd,
            paths,
            record,
        )
    }

    /// List per-prompt checkpoint turns for `/rewind`.
    pub fn checkpoints_list(&self) -> Vec<checkpoint::CheckpointSummary> {
        self.checkpoints.list()
    }

    /// Genuine user-request turns in order, as (1-based turn index, preview)
    /// pairs, for the `/rewind` picker. Turn indices match
    /// `checkpoint_turn_index`, so selecting an entry rewinds to before that
    /// prompt. Engine-generated user-role scaffolding (skills, memories,
    /// reminders, notifications) keeps its turn number but is not listed.
    pub fn user_request_turn_previews(&self) -> Vec<(u64, String)> {
        let mut count = 0u64;
        let mut turns = Vec::new();
        for message in self.state.shared_messages_with_revision().0.iter() {
            if !crate::context::compact::is_user_request_message(message) {
                continue;
            }
            count += 1;
            if !crate::agent::is_real_user_message(message) {
                continue;
            }
            let preview = message.preview(160);
            let preview = preview
                .lines()
                .next()
                .unwrap_or("")
                .trim()
                .chars()
                .take(120)
                .collect::<String>();
            if preview.is_empty() {
                continue;
            }
            turns.push((count, preview));
        }
        turns
    }

    /// The picker uses exactly the REPL's prompt numbers. Never derive a
    /// checkpoint number from an app-server turn ID or visible row position.
    pub fn rewind_preview(
        &self,
        before: Option<u64>,
        selected: Option<u64>,
    ) -> Result<checkpoint::RewindPreview> {
        anyhow::ensure!(
            before != Some(0) && selected != Some(0) && (before.is_none() || selected.is_none()),
            "invalid rewind selection"
        );
        let (messages, revision) = self.state.shared_messages_with_revision();
        let mut selected_turns = self
            .user_request_turn_previews()
            .into_iter()
            .rev()
            .filter(|(turn, _)| {
                before.is_none_or(|limit| *turn < limit)
                    && selected.is_none_or(|value| *turn == value)
            })
            .take(101)
            .collect::<Vec<_>>();
        let more = selected_turns.len() > 100;
        selected_turns.truncate(100);
        let next_before_turn = selected_turns
            .last()
            .filter(|_| more)
            .map(|(turn, _)| *turn);
        let mut manifest = self.checkpoints.manifest()?;
        manifest.retain_prompts(
            &self
                .state
                .prompt_history_ids(crate::context::compact::is_user_request_message),
        );
        if let Some(turn) = selected.filter(|_| !selected_turns.is_empty()) {
            manifest.verify_coverage(turn)?;
        }
        let checkpoints = manifest.revision()?;
        manifest.omit_rejected_edits(&messages, &self.state.cwd());
        let counts = manifest.counts(selected_turns.iter().map(|(turn, _)| *turn));
        let turns = selected_turns
            .into_iter()
            .zip(counts)
            .map(
                |((turn, preview), (restore_files, delete_files))| checkpoint::RewindTurn {
                    turn,
                    preview,
                    restore_files,
                    delete_files,
                },
            )
            .collect();
        anyhow::ensure!(
            self.state.shared_messages_with_revision().1 == revision,
            "rewind preview is stale"
        );
        Ok(checkpoint::RewindPreview {
            turns,
            next_before_turn,
            revision,
            checkpoints,
        })
    }

    /// Number of genuine user turns currently available to app-server clients.
    /// Synthetic continuation/context messages and tool-result containers are
    /// deliberately excluded so `turn-N` remains stable across a resume.
    pub fn client_turn_count(&self) -> usize {
        client_turn_ids_for_messages(&self.state.messages())
            .into_iter()
            .flatten()
            .last()
            .and_then(|turn_id| turn_id.strip_prefix("turn-")?.parse::<usize>().ok())
            .unwrap_or(0)
    }

    /// Snapshot the conversation through the requested app-server `turn-N`
    /// boundary. A later in-flight turn may already have appended messages;
    /// cutting at the next genuine user request keeps the source untouched and
    /// gives the fork exactly the selected completed history.
    pub fn client_fork_messages_through_turn(&self, turn_id: &str) -> Result<Vec<Message>> {
        let turn = turn_id
            .strip_prefix("turn-")
            .and_then(|value| value.parse::<usize>().ok())
            .filter(|value| *value > 0)
            .with_context(|| format!("invalid app-server turn id: {turn_id}"))?;
        let messages = self.state.messages();
        let real_user_indices = messages
            .iter()
            .enumerate()
            .filter_map(|(index, message)| {
                crate::agent::is_real_user_message(message).then_some(index)
            })
            .collect::<Vec<_>>();
        if turn > real_user_indices.len() {
            anyhow::bail!("fork turn was not found: {turn_id}")
        }
        let end = real_user_indices
            .get(turn)
            .copied()
            .unwrap_or(messages.len());
        Ok(messages[..end].to_vec())
    }

    /// Restore every file to its state before prompt `turn` (cascading all
    /// turns at or after it), truncate the conversation at the same prompt
    /// boundary so the model no longer sees anything from that prompt onward,
    /// and record the outcome in the transcript.
    ///
    /// Returns the file rewind report plus the conversation rewind outcome
    /// (`None` when the prompt boundary no longer exists in the conversation,
    /// for example after compaction).
    pub async fn checkpoints_rewind(
        &self,
        turn: u64,
    ) -> Result<(
        checkpoint::RewindReport,
        Option<kcoder_state::ConversationRewindOutcome>,
    )> {
        self.rewind_selected(turn, None).await
    }

    pub async fn rewind_selected(
        &self,
        turn: u64,
        preview: Option<&checkpoint::RewindPreview>,
    ) -> Result<(
        checkpoint::RewindReport,
        Option<kcoder_state::ConversationRewindOutcome>,
    )> {
        anyhow::ensure!(turn > 0, "invalid rewind prompt number");
        let (messages, revision) = self.state.shared_messages_with_revision();
        if let Some(preview) = preview {
            anyhow::ensure!(
                preview.revision == revision
                    && preview.turns.iter().any(|entry| entry.turn == turn),
                "rewind preview is stale"
            );
        }
        // The conversation cut point is the start of the `turn`-th user
        // request, mirroring the numbering used by checkpoint_turn_index.
        let cut = {
            let mut count = 0u64;
            let mut cut = None;
            for (index, message) in messages.iter().enumerate() {
                if crate::context::compact::is_user_request_message(message) {
                    count += 1;
                    if count == turn {
                        cut = Some(index);
                        break;
                    }
                }
            }
            cut
        };
        // A rewind is meaningful when there are file checkpoints at/after the
        // turn, or when the prompt boundary still exists in the conversation.
        // Turns with file mutations but no surviving conversation boundary
        // (for example after compaction) rewind files only.
        if cut.is_none() {
            anyhow::ensure!(
                preview.is_none() && self.checkpoints_list().iter().any(|s| s.turn >= turn),
                "no checkpoint found for turn {turn}"
            );
        }
        let ids = cut.map(|_| {
            self.state
                .prompt_history_ids(crate::context::compact::is_user_request_message)
        });
        anyhow::ensure!(
            self.state.shared_messages_with_revision().1 == revision,
            "rewind preview is stale"
        );
        let checkpoints = self.checkpoints.clone();
        let workspace = self.state.cwd();
        let expected = preview.map(|p| p.checkpoints);
        let report = tokio::task::spawn_blocking(move || {
            checkpoints.restore(
                turn,
                Some(&workspace),
                expected,
                ids.as_deref(),
                Some(&messages),
            )
        })
        .await??;
        if !report.failed.is_empty() {
            return Ok((report, None));
        }
        let outcome = match cut {
            Some(cut) => Some(
                self.state
                    .truncate_messages_for_rewind_if_current(cut, turn, Some(&revision))
                    .await
                    .map_err(|error| error.context(checkpoint::RewindCommitUnconfirmed))?,
            ),
            None => None,
        };
        let summary = checkpoint::rewind_summary(&report);
        let conversation_note = match outcome {
            Some(outcome) if outcome.removed > 0 => {
                let mut note = format!(
                    " Conversation rewound to the same boundary ({} message(s) removed).",
                    outcome.removed
                );
                if !outcome.boundary_recorded {
                    note.push_str(
                        " No durable transcript anchor was available, so the full conversation may reappear if this session is resumed.",
                    );
                }
                note
            }
            _ => " Conversation boundary was not found (it may already be compacted); only files were restored.".to_string(),
        };
        self.state.add_message(Message::runtime_text(format!(
            "<system-reminder>Rewind to checkpoint turn {turn} completed: {summary}.{conversation_note}</system-reminder>"
        )));
        Ok((report, outcome))
    }

    /// Current session identifier.
    pub fn session_id(&self) -> String {
        self.state.session_id()
    }
}

/// Assign the stable app-server `turn-N` identity to every message that belongs
/// to a genuine user turn. This is also used while reading durable transcripts,
/// so message actions continue to work after a renderer reload.
pub fn client_turn_ids_for_messages(messages: &[Message]) -> Vec<Option<String>> {
    let mut turn = 0usize;
    messages
        .iter()
        .map(|message| {
            if crate::agent::is_real_user_message(message) {
                turn = turn.saturating_add(1);
            }
            (turn > 0).then(|| format!("turn-{turn}"))
        })
        .collect()
}
